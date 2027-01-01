from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from sqlalchemy import select

from app.core.errors import AppError
from app.domain.models import (
    ChatSession,
    Message,
)

if TYPE_CHECKING:
    from app.services.agent_runtime import AgentToolRuntime


def create_voice_practice(
    runtime: AgentToolRuntime,
    arguments: dict[str, Any],
    *,
    chat_session_id: str,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    """Persist voice practice questions through the normal Exercise model."""

    from app.domain.models import Exercise

    node_id = str(arguments.get("node_id") or "").strip()
    title = str(arguments.get("title") or "语音练习").strip()[:200]
    questions = arguments.get("questions")
    if not node_id or not isinstance(questions, list) or not questions:
        raise AppError(422, "invalid_tool_arguments", "node_id, title and questions are required")
    workspace, _principal, authz = runtime.extensions._runtime_context()
    if not authz.can_access_bindings(workspace, "write", node_id=node_id):
        raise AppError(404, "graph_node_not_found", "Graph node was not found")
    db = runtime.extensions.db
    batch_id = str(uuid4())
    created: list[Exercise] = []
    for raw in questions[:5]:
        if not isinstance(raw, dict):
            raise AppError(422, "invalid_tool_arguments", "Each question must be an object")
        question_type = str(raw.get("question_type") or "").strip()
        prompt = str(raw.get("prompt") or "").strip()
        if (
            question_type
            not in {"single_choice", "multiple_choice", "true_false", "fill_blank", "short_answer"}
            or not prompt
        ):
            raise AppError(422, "invalid_tool_arguments", "Question type and prompt are invalid")
        options = [str(item).strip() for item in (raw.get("options") or []) if str(item).strip()]
        answer_key = raw.get("answer_key")
        if isinstance(answer_key, list):
            answer_values = [str(item).strip() for item in answer_key if str(item).strip()]
            if not answer_values:
                raise AppError(422, "invalid_tool_arguments", "answer_key must not be empty")
            answer_key_value = json.dumps(answer_values, ensure_ascii=False)
        else:
            answer_key_value = str(answer_key or "").strip()
            if not answer_key_value:
                raise AppError(422, "invalid_tool_arguments", "answer_key must not be empty")
        if question_type in {"single_choice", "multiple_choice"} and not options:
            raise AppError(422, "invalid_tool_arguments", "Choice questions need options")
        created.append(
            Exercise(
                workspace_id=runtime.workspace_id,
                node_id=node_id,
                question_type=question_type,
                prompt=prompt[:2_000],
                options=options[:8],
                answer_key=answer_key_value,
                explanation=str(raw.get("explanation") or "")[:2_000],
                difficulty=str(raw.get("difficulty") or "medium"),
                generation_batch_id=batch_id,
                source_refs=[
                    {
                        "type": "voice_agent",
                        "chat_session_id": chat_session_id,
                    }
                ],
                rubric_json={
                    "points": [
                        str(item)[:300] for item in (raw.get("rubric_points") or []) if str(item).strip()
                    ][:12]
                },
                metadata_json={
                    "origin": "voice_agent",
                    "title": title,
                    "chat_session_id": chat_session_id,
                },
            )
        )
    db.add_all(created)
    runtime.audit.record(
        actor_id=runtime.actor_id,
        action="voice.practice_created",
        resource_type="exercise_batch",
        resource_id=batch_id,
        details={"node_id": node_id, "count": len(created), "chat_session_id": chat_session_id},
    )
    db.commit()
    for exercise in created:
        db.refresh(exercise)
    result = {
        "practice_batch_id": batch_id,
        "title": title,
        "node_id": node_id,
        "exercise_ids": [item.id for item in created],
        "questions": [
            {
                "exercise_id": item.id,
                "prompt": item.prompt,
                "question_type": item.question_type,
                "options": item.options,
            }
            for item in created
        ],
        "next_step": "请让用户按题目顺序用语音回答，并使用 voice_submit_exercise_answer 提交。",
    }
    return runtime._success(result, {"practice_batch_id": batch_id, "exercise_count": len(created)}, [])


def propose_graph(
    runtime: AgentToolRuntime,
    tool_name: str,
    arguments: dict[str, Any],
    *,
    chat_session_id: str,
    assistant_message_id: str | None,
    source_message_id: str | None,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    """Persist an inert graph change set from the current Agent turn.

    ``lg_graph_create`` targets a fresh graph for the session Goal (create
    mode); ``lg_graph_propose_change`` updates the existing graph linked to
    the Goal (update mode). Writes stay reviewable, the created graph gets
    its real IDs at confirmation, and a learning Session only ever binds a
    published Graph.
    """

    if not assistant_message_id or not source_message_id:
        raise AppError(
            409,
            "graph_proposal_message_context_missing",
            "A graph proposal requires the current persisted user and assistant messages",
        )

    from app.domain.models import Goal, Graph, GraphChangeSet
    from app.domain.schemas.graphs import (
        GraphChangeSetView,
        ModelConversationGraphProposal,
    )
    from app.services.graph_changes import GraphChangeSetService

    db = runtime.extensions.db
    session = db.scalar(
        select(ChatSession).where(
            ChatSession.workspace_id == runtime.workspace_id,
            ChatSession.id == chat_session_id,
        )
    )
    if session is None:
        raise AppError(404, "session_not_found", "Session was not found")
    if session.goal_id is None:
        raise AppError(
            409,
            "goal_required_for_graph",
            "Bind a confirmed Goal to this session before proposing a graph",
        )
    goal = db.scalar(
        select(Goal).where(
            Goal.workspace_id == runtime.workspace_id,
            Goal.id == session.goal_id,
        )
    )
    if goal is None:
        raise AppError(404, "goal_not_found", "The session Goal was not found")
    is_create = tool_name == "lg_graph_create"
    graph = None
    mode = "create" if is_create else "update"
    base_revision = 0
    if is_create:
        if goal.status not in {"confirmed", "candidate_ready", "approved"}:
            raise AppError(
                409,
                "goal_not_confirmed_for_graph",
                "Confirm the Goal before creating a graph proposal",
            )
        existing_graph = db.scalar(
            select(Graph).where(
                Graph.workspace_id == runtime.workspace_id,
                Graph.goal_id == goal.id,
            )
        )
        if existing_graph is not None:
            raise AppError(
                409,
                "graph_already_exists",
                "This Goal already has a graph; use lg_graph_propose_change to update it instead of creating another",
                {"graph_id": existing_graph.id, "graph_status": existing_graph.status},
            )
    else:
        if goal.status not in {"confirmed", "candidate_ready", "approved"}:
            raise AppError(
                409,
                "goal_not_confirmed_for_graph",
                "Confirm the Goal before proposing a graph update",
            )
        requested_graph_id = arguments.get("graph_id")
        if isinstance(requested_graph_id, str) and requested_graph_id:
            graph = db.scalar(
                select(Graph).where(
                    Graph.workspace_id == runtime.workspace_id,
                    Graph.id == requested_graph_id,
                )
            )
            if graph is None:
                raise AppError(
                    404,
                    "graph_not_found",
                    "The requested Graph was not found",
                )
            if graph.goal_id != goal.id:
                raise AppError(
                    409,
                    "graph_goal_mismatch",
                    "The requested Graph does not belong to the session Goal",
                )
        elif session.graph_id:
            graph = db.scalar(
                select(Graph).where(
                    Graph.workspace_id == runtime.workspace_id,
                    Graph.id == session.graph_id,
                    Graph.goal_id == goal.id,
                )
            )
            if graph is None:
                raise AppError(
                    404,
                    "graph_not_found",
                    "The Graph bound to this session was not found",
                )
        else:
            graph = db.scalar(
                select(Graph)
                .where(
                    Graph.workspace_id == runtime.workspace_id,
                    Graph.goal_id == goal.id,
                    Graph.status == "published",
                )
                .order_by(Graph.created_at.desc())
            )
            if graph is None:
                graph = db.scalar(
                    select(Graph)
                    .where(
                        Graph.workspace_id == runtime.workspace_id,
                        Graph.goal_id == goal.id,
                    )
                    .order_by(Graph.created_at.desc())
                )
        if graph is None:
            raise AppError(
                409,
                "graph_update_target_required",
                "No graph is linked to this session Goal yet; use lg_graph_create to create one",
            )
        base_revision = graph.revision

    source_user_message = db.scalar(
        select(Message).where(
            Message.workspace_id == runtime.workspace_id,
            Message.id == source_message_id,
            Message.session_id == session.id,
            Message.role == "user",
        )
    )
    source_assistant_message = db.scalar(
        select(Message).where(
            Message.workspace_id == runtime.workspace_id,
            Message.id == assistant_message_id,
            Message.session_id == session.id,
            Message.role == "assistant",
        )
    )
    if source_user_message is None or source_assistant_message is None:
        raise AppError(
            409,
            "graph_proposal_message_context_invalid",
            "Graph proposal messages do not belong to the current session",
        )

    try:
        fields = {key: value for key, value in arguments.items() if key not in {"draft_id", "graph_id", "draft_version", "replace_refs"}}
        fields["edges"] = [dict(edge) for edge in fields.get("edges", [])]
        replacements = {i: edge.pop("replace_in_draft") for i, edge in enumerate(fields["edges"]) if "replace_in_draft" in edge}
        if (replacements or arguments.get("replace_refs")) and not (arguments.get("draft_id") and arguments.get("draft_version")):
            raise ValueError("Corrections require draft_id and draft_version")
        proposal = ModelConversationGraphProposal.model_validate(fields)
    except Exception as exc:
        raise AppError(
            422,
            "invalid_tool_arguments",
            "Graph proposal arguments are invalid",
            {"validation_error": str(exc)},
        ) from exc

    service = GraphChangeSetService(db, runtime.workspace_id, runtime.actor_id)
    draft_id = arguments.get("draft_id")
    if draft_id:
        draft = db.scalar(
            select(GraphChangeSet)
            .where(
                GraphChangeSet.workspace_id == runtime.workspace_id,
                GraphChangeSet.session_id == session.id,
                GraphChangeSet.goal_id == goal.id,
                GraphChangeSet.id == draft_id,
            )
            .with_for_update()
        )
        if draft is None or draft.mode != mode or draft.graph_id != (graph.id if graph else None):
            raise AppError(404, "graph_draft_not_found", "This graph draft is not available in the session")
        service.append_batch(draft, proposal, graph, replace_refs=set(arguments.get("replace_refs", [])),
                             replace_relations=replacements, expected_version=arguments.get("draft_version"))
        db.commit()
        return runtime._success(
            {
                "draft_id": draft.id,
                "proposal_id": draft.id,
                "status": draft.status,
                "review_required": True,
                "draft_version": draft.proposal["review"]["version"],
                "node_count": draft.proposal["review"]["active"]["nodes"],
                "material_count": draft.proposal["review"]["active"]["materials"],
            },
            {
                "graph_change_set_id": draft.id,
                "review_required": True,
                "artifact": {
                    "type": "component",
                    "status": "completed",
                    "data": service.component_data(draft),
                },
            },
        )
    service.ensure_can_propose(session.id)
    item = service.create_proposal(
        session=session,
        goal=goal,
        graph=graph,
        source_user_message=source_user_message,
        source_assistant_message=source_assistant_message,
        mode=mode,
        base_revision=base_revision,
        proposal=proposal,
        provider_trace={
            "origin": "agent_tool",
            "tool_name": tool_name,
            "source_assistant_message_id": assistant_message_id,
        },
    )

    db.commit()
    db.refresh(item)
    view = GraphChangeSetView.model_validate(item).model_dump(mode="json")
    component = service.component_data(item)
    return runtime._success(
        {
            "proposal_id": item.id,
            "draft_id": item.id,
            "draft_version": item.proposal["review"]["version"],
            "mode": mode,
            "goal_id": goal.id,
            "graph_id": graph.id if graph else None,
            "base_revision": base_revision,
            "status": item.status,
            "review_required": True,
            "graph_id_assigned_on_confirm": is_create,
            "proposal": view["proposal"],
        },
        {
            "graph_change_set_id": item.id,
            "review_required": True,
            "artifact": {
                "type": "component",
                "status": "completed",
                "data": component,
            },
        },
        [],
    )
