from __future__ import annotations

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


def execute(
    runtime: AgentToolRuntime,
    name: str,
    arguments: dict[str, Any],
    *,
    chat_session_id: str,
    assistant_message_id: str | None,
    source_message_id: str | None,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    """Goal tools: read / create / confirm the session-bound Goal.

    ``lg_goal_create`` binds a reviewable Goal draft to the session so the
    Goal/Graph orchestration loop can act on it. ``lg_goal_confirm`` moves
    it to ``confirmed`` (required before ``lg_graph_create``). Both write
    through the workspace-scoped session row and keep an audit trail.
    """

    if name == "lg_goal_read":
        return _read(runtime, arguments, chat_session_id=chat_session_id)
    if name == "lg_goal_create":
        return _create(
            runtime,
            arguments,
            chat_session_id=chat_session_id,
            assistant_message_id=assistant_message_id,
            source_message_id=source_message_id,
        )
    if name == "lg_goal_confirm":
        return _confirm(
            runtime,
            arguments,
            chat_session_id=chat_session_id,
        )
    if name == "lg_goal_ask":
        return _ask(
            runtime,
            arguments,
            chat_session_id=chat_session_id,
        )
    if name == "lg_goal_ask_batch":
        return _ask_batch(
            runtime,
            arguments,
            chat_session_id=chat_session_id,
        )
    if name == "lg_goal_edit_draft":
        return _edit_draft(
            runtime,
            arguments,
            chat_session_id=chat_session_id,
        )
    raise AppError(400, "unknown_goal_tool", f"Unknown goal tool: {name}")


def load_session_goal(
    runtime: AgentToolRuntime,
    chat_session_id: str,
    *,
    goal_id: str | None = None,
):

    from app.domain.models import Goal, Graph

    db = runtime.extensions.db
    session = db.scalar(
        select(ChatSession).where(
            ChatSession.workspace_id == runtime.workspace_id,
            ChatSession.id == chat_session_id,
        )
    )
    if session is None:
        raise AppError(404, "session_not_found", "Session was not found")
    resolved_goal_id = goal_id or session.goal_id
    if not resolved_goal_id:
        return session, None, None
    goal = db.scalar(
        select(Goal).where(
            Goal.workspace_id == runtime.workspace_id,
            Goal.id == resolved_goal_id,
        )
    )
    if goal is None:
        raise AppError(404, "goal_not_found", "The session Goal was not found")
    graph = None
    if session.graph_id:
        graph = db.scalar(
            select(Graph).where(
                Graph.workspace_id == runtime.workspace_id,
                Graph.id == session.graph_id,
                Graph.goal_id == goal.id,
            )
        )
    if graph is None:
        # The candidate graph created through a confirmed proposal is not
        # bound to the Session (a learning Session can only bind a
        # published Graph), so fall back to the Goal's latest graph so
        # Goal/Graph tools can still address it by its real graph_id.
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
    return session, goal, graph


def _summary(
    runtime: AgentToolRuntime,
    goal,
    graph=None,
    *,
    session_id: str,
    session_bound_graph_id: str | None = None,
) -> dict[str, Any]:
    return {
        "goal_id": goal.id,
        "title": goal.title,
        "status": goal.status,
        "intent": goal.intent,
        "time_limit": goal.time_limit,
        "desired_outcome": goal.desired_outcome,
        "raw_prompt": (goal.raw_prompt or "")[:2_000],
        "target_weight": goal.target_weight,
        "assumptions": goal.assumptions or [],
        "session_id": session_id,
        "graph_id": graph.id if graph else None,
        "graph_status": getattr(graph, "status", None),
        # A learning Session can only bind a published Graph: a
        # candidate graph is addressable via graph_id but is not
        # yet session-bound until the graph is published.
        "graph_bound_to_session": bool(graph) and graph.id == session_bound_graph_id,
    }


def _read(
    runtime: AgentToolRuntime,
    arguments: dict[str, Any],
    *,
    chat_session_id: str,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    goal_id = arguments.get("goal_id") if isinstance(arguments.get("goal_id"), str) else None
    session, goal, graph = load_session_goal(runtime, chat_session_id, goal_id=goal_id)
    if goal is None:
        return runtime._success(
            {
                "session_id": session.id,
                "goal_bound": False,
                "message": "This session has no confirmed Goal yet. Use lg_goal_create to bind one.",
            },
            {"goal_bound": False},
            [],
        )
    summary = _summary(runtime, goal, graph, session_id=session.id, session_bound_graph_id=session.graph_id)
    return runtime._success(
        summary,
        {
            "goal_id": goal.id,
            "goal_status": goal.status,
            "graph_bound": graph is not None,
            "graph_bound_to_session": summary["graph_bound_to_session"],
        },
        [],
    )


def _create(
    runtime: AgentToolRuntime,
    arguments: dict[str, Any],
    *,
    chat_session_id: str,
    assistant_message_id: str | None,
    source_message_id: str | None,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:

    from app.domain.models import Goal

    db = runtime.extensions.db
    session, existing_goal, graph = load_session_goal(runtime, chat_session_id)
    if existing_goal is not None:
        summary = _summary(
            runtime,
            existing_goal,
            graph,
            session_id=session.id,
            session_bound_graph_id=session.graph_id,
        )
        return runtime._success(
            {**summary, "already_bound": True},
            {"goal_id": existing_goal.id, "already_bound": True, "goal_status": existing_goal.status},
            [],
        )

    if not assistant_message_id or not source_message_id:
        raise AppError(
            409,
            "goal_create_message_context_missing",
            "Creating a Goal requires the current persisted user and assistant messages",
        )
    source_user_message = db.scalar(
        select(Message).where(
            Message.workspace_id == runtime.workspace_id,
            Message.id == source_message_id,
            Message.session_id == session.id,
            Message.role == "user",
        )
    )
    if source_user_message is None:
        raise AppError(
            409,
            "goal_create_message_context_invalid",
            "The source user message does not belong to the current session",
        )

    title = str(arguments.get("title") or "").strip()
    if not title:
        raise AppError(422, "invalid_tool_arguments", "title is required")
    auto_confirm = bool(arguments.get("auto_confirm", False))
    raw_prompt = str(arguments.get("raw_prompt") or "").strip() or (source_user_message.content or "").strip()
    goal = Goal(
        workspace_id=runtime.workspace_id,
        title=title[:240],
        raw_prompt=raw_prompt[:10_000],
        status="confirmed" if auto_confirm else "clarifying",
        intent=str(arguments.get("intent") or "")[:240],
        time_limit=str(arguments.get("time_limit") or "")[:120],
        desired_outcome=str(arguments.get("desired_outcome") or "")[:4_000],
        constraints=(arguments.get("constraints") if isinstance(arguments.get("constraints"), dict) else {}),
        assumptions=(arguments.get("assumptions") if isinstance(arguments.get("assumptions"), list) else []),
    )
    db.add(goal)
    db.flush()
    session.goal_id = goal.id
    runtime.audit.record(
        actor_id=runtime.actor_id,
        action="goal.create",
        resource_type="goal",
        resource_id=goal.id,
        details={"source": "agent_tool", "tool": "lg_goal_create"},
    )
    db.commit()
    db.refresh(goal)
    summary = _summary(runtime, goal, None, session_id=session.id)
    return runtime._success(
        {**summary, "already_bound": False},
        {
            "goal_id": goal.id,
            "goal_status": goal.status,
            "bound_session_id": session.id,
            "review_required": goal.status != "confirmed",
        },
        [],
    )


def _confirm(
    runtime: AgentToolRuntime,
    arguments: dict[str, Any],
    *,
    chat_session_id: str,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:

    db = runtime.extensions.db
    session, goal, graph = load_session_goal(runtime, chat_session_id)
    if goal is None:
        raise AppError(
            409,
            "goal_not_found",
            "This session has no Goal bound yet; use lg_goal_create first",
        )
    if goal.status == "approved":
        raise AppError(
            409,
            "goal_already_published",
            "Published goals cannot be silently rewritten",
        )
    changed = False
    updates = {
        "title": (str, 240),
        "intent": (str, 240),
        "time_limit": (str, 120),
        "desired_outcome": (str, 4_000),
    }
    for field, (kind, limit) in updates.items():
        if field in arguments and arguments[field] is not None:
            value = str(arguments[field]).strip()
            if value:
                setattr(goal, field, value[:limit])
                changed = True
    if isinstance(arguments.get("target_weight"), int) and 1 <= arguments["target_weight"] <= 100:
        goal.target_weight = arguments["target_weight"]
        changed = True
    for nested_field in ("availability", "preferences", "constraints"):
        value = arguments.get(nested_field)
        if isinstance(value, dict):
            if nested_field in ("availability", "preferences"):
                from app.domain.schemas.goals import (
                    AVAILABILITY_FIELDS,
                    PREFERENCES_FIELDS,
                    sanitize_goal_nested_dict,
                )

                value = sanitize_goal_nested_dict(
                    value,
                    allowed_fields=(
                        AVAILABILITY_FIELDS if nested_field == "availability" else PREFERENCES_FIELDS
                    ),
                )
            setattr(goal, nested_field, value)
            changed = True
    if isinstance(arguments.get("assumptions"), list):
        goal.assumptions = arguments["assumptions"]
        changed = True
    if goal.status != "confirmed":
        goal.status = "confirmed"
        changed = True
    if not changed:
        # Still surface a stable result for the model.
        summary = _summary(
            runtime, goal, graph, session_id=session.id, session_bound_graph_id=session.graph_id
        )
        return runtime._success(
            {**summary, "already_confirmed": True},
            {"goal_id": goal.id, "goal_status": goal.status},
            [],
        )
    runtime.audit.record(
        actor_id=runtime.actor_id,
        action="goal.confirm",
        resource_type="goal",
        resource_id=goal.id,
        details={"source": "agent_tool", "tool": "lg_goal_confirm"},
    )
    db.commit()
    db.refresh(goal)
    summary = _summary(runtime, goal, graph, session_id=session.id, session_bound_graph_id=session.graph_id)
    return runtime._success(
        {**summary, "already_confirmed": False},
        {
            "goal_id": goal.id,
            "goal_status": goal.status,
            "graph_propose_available": True,
        },
        [],
    )


def _ask(
    runtime: AgentToolRuntime,
    arguments: dict[str, Any],
    *,
    chat_session_id: str,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    """Ask the user with an interactive card (never plain text).

    Emits a channel-A trusted component question card (single_choice /
    multiple_choice / fill_blank / short_answer_table). The user's answer
    arrives as the next user message and the Agent continues from it — the
    answer is never fabricated here. The card is delivered through the same
    artifact pipeline as canvas_emit_trusted_component so the UI renders it
    inline and two-way interaction stays within the conversation.
    """
    from app.services.canvas_cards import build_trusted_component_part

    db = runtime.extensions.db
    question = str(arguments.get("question") or "").strip()
    if not question:
        raise AppError(422, "invalid_tool_arguments", "question is required")
    if len(question) > 500:
        raise AppError(422, "invalid_tool_arguments", "question is too long")
    input_type = str(arguments.get("input_type") or "single_choice").strip()
    if input_type not in {
        "single_choice",
        "multiple_choice",
        "fill_blank",
        "short_answer_table",
        "date",
    }:
        raise AppError(422, "invalid_tool_arguments", "input_type is not supported")
    options_raw = arguments.get("options")
    options: list[dict[str, Any]] = []
    if options_raw is not None:
        if not isinstance(options_raw, list) or len(options_raw) > 8:
            raise AppError(
                422,
                "invalid_tool_arguments",
                "options must be an array of at most 8 items",
            )
        for item in options_raw:
            if not isinstance(item, dict):
                raise AppError(422, "invalid_tool_arguments", "options items must be objects")
            option_id = str(item.get("id") or "").strip()
            label = str(item.get("label") or "").strip()
            if not option_id or not label:
                raise AppError(422, "invalid_tool_arguments", "options items need id and label")
            entry: dict[str, Any] = {"id": option_id[:80], "label": label[:500]}
            description = item.get("description")
            if isinstance(description, str) and description.strip():
                entry["description"] = description.strip()[:2_000]
            options.append(entry)
    if input_type in {"single_choice", "multiple_choice"} and not options:
        raise AppError(422, "invalid_tool_arguments", "choice questions need options")
    allow_custom = arguments.get("allow_custom", True)
    allow_skip = arguments.get("allow_skip", True)
    component_id = (
        str(arguments["component_id"]).strip()[:160]
        if isinstance(arguments.get("component_id"), str) and arguments["component_id"].strip()
        else None
    )
    if input_type in {"single_choice", "multiple_choice"}:
        props: dict[str, Any] = {
            "title": question,
            "options": options,
            "allow_custom": bool(allow_custom),
            "allow_skip": bool(allow_skip),
        }
    else:
        props = {
            "title": question,
            "description": "直接在下方填写，回答会用于确认目标与图谱边界。",
            "multiline": input_type == "short_answer_table",
            "placeholder": "请输入你的回答…",
        }
    if input_type == "date":
        # Date questions render a calendar card that also shows the user's
        # learning schedule, so the chosen slot fits their plan.
        part = build_trusted_component_part(
            component_type="question_batch",
            props={
                "title": question,
                "description": ("从日历中选择日期（日历中已标注你的学习日程），或直接在下方手动输入。"),
                "questions": [
                    {
                        "key": "date",
                        "prompt": question,
                        "input_type": "date",
                        "allow_custom": True,
                        "allow_skip": bool(allow_skip),
                        "required": False,
                    }
                ],
                "submit_label": "确认日期",
            },
            component_id=component_id or f"question_batch_{uuid4().hex[:10]}",
            allowed_events=["submit"],
            schema_version="1.0",
        )
    else:
        part = build_trusted_component_part(
            component_type=input_type,
            props=props,
            component_id=component_id,
            allowed_events=["submit"],
            schema_version="1.0",
        )
    component_data = part.get("data") or {}
    runtime.audit.record(
        actor_id=runtime.actor_id,
        action="goal.ask_card",
        resource_type="chat_session",
        resource_id=chat_session_id,
        details={
            "component_id": component_data.get("component_id"),
            "input_type": input_type,
            "question": question[:200],
        },
    )
    db.commit()
    return runtime._success(
        {
            "asked": True,
            "component_id": component_data.get("component_id"),
            "component_type": input_type,
            "question": question,
            "waiting_for_answer": True,
            "note": (
                "问题卡片已发出。等待用户回答后继续：下一轮用户消息就是答案，"
                "据此创建/确认 Goal 或生成图谱。不要编造用户答案。"
            ),
        },
        {
            "tool": "lg_goal_ask",
            "component_id": component_data.get("component_id"),
            "artifact": part,
        },
        [],
    )


def _ask_batch(
    runtime: AgentToolRuntime,
    arguments: dict[str, Any],
    *,
    chat_session_id: str,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    """Ask 2-8 related Goal questions in one aggregated card.

    The card renders each sub-question as its own control and submits all
    answers together; the answers arrive as the next user message. This is
    the preferred way to batch clarification and cuts round trips.
    """
    from app.services.canvas_cards import build_trusted_component_part

    db = runtime.extensions.db
    title = str(arguments.get("title") or "").strip() or "目标澄清（聚合问答）"
    if len(title) > 500:
        raise AppError(422, "invalid_tool_arguments", "title is too long")
    raw_questions = arguments.get("questions")
    if not isinstance(raw_questions, list) or not 2 <= len(raw_questions) <= 8:
        raise AppError(
            422,
            "invalid_tool_arguments",
            "questions must be an array of 2 to 8 items",
        )
    questions: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    for item in raw_questions:
        if not isinstance(item, dict):
            raise AppError(422, "invalid_tool_arguments", "questions items must be objects")
        key = str(item.get("key") or "").strip()
        prompt = str(item.get("prompt") or "").strip()
        if not key or not prompt:
            raise AppError(422, "invalid_tool_arguments", "every question needs key and prompt")
        if key in seen_keys:
            raise AppError(422, "invalid_tool_arguments", "question keys must be unique")
        seen_keys.add(key)
        input_type = str(item.get("input_type") or "single_choice").strip()
        if input_type not in {
            "single_choice",
            "multiple_choice",
            "fill_blank",
            "short_answer_table",
            "date",
        }:
            raise AppError(422, "invalid_tool_arguments", "input_type is not supported")
        options: list[dict[str, Any]] = []
        options_raw = item.get("options")
        if options_raw is not None:
            if not isinstance(options_raw, list) or len(options_raw) > 8:
                raise AppError(
                    422,
                    "invalid_tool_arguments",
                    "options must be an array of at most 8 items",
                )
            for option in options_raw:
                if not isinstance(option, dict):
                    raise AppError(
                        422,
                        "invalid_tool_arguments",
                        "options items must be objects",
                    )
                option_id = str(option.get("id") or "").strip()
                label = str(option.get("label") or "").strip()
                if not option_id or not label:
                    raise AppError(
                        422,
                        "invalid_tool_arguments",
                        "options items need id and label",
                    )
                entry: dict[str, Any] = {
                    "id": option_id[:80],
                    "label": label[:500],
                }
                description = option.get("description")
                if isinstance(description, str) and description.strip():
                    entry["description"] = description.strip()[:2_000]
                options.append(entry)
        if input_type in {"single_choice", "multiple_choice"} and not options:
            raise AppError(
                422,
                "invalid_tool_arguments",
                f"question {key}: choice questions need options",
            )
        questions.append(
            {
                "key": key[:80],
                "prompt": prompt[:500],
                "input_type": input_type,
                "options": options,
                "allow_custom": bool(item.get("allow_custom", True)),
                "allow_skip": bool(item.get("allow_skip", True)),
                "required": bool(item.get("required", False)),
            }
        )
    component_id = (
        str(arguments["component_id"]).strip()[:160]
        if isinstance(arguments.get("component_id"), str) and arguments["component_id"].strip()
        else None
    )
    part = build_trusted_component_part(
        component_type="question_batch",
        props={
            "title": title,
            "description": ("一张卡片内包含多个问题，全部作答后一次提交；可跳过的问题会记下透明假设。"),
            "questions": questions,
            "submit_label": "一次提交全部答案",
        },
        component_id=component_id or f"question_batch_{uuid4().hex[:10]}",
        allowed_events=["submit"],
        schema_version="1.0",
    )
    component_data = part.get("data") or {}
    runtime.audit.record(
        actor_id=runtime.actor_id,
        action="goal.ask_batch_card",
        resource_type="chat_session",
        resource_id=chat_session_id,
        details={
            "component_id": component_data.get("component_id"),
            "question_count": len(questions),
            "keys": [q["key"] for q in questions],
        },
    )
    db.commit()
    return runtime._success(
        {
            "asked": True,
            "component_id": component_data.get("component_id"),
            "component_type": "question_batch",
            "question_count": len(questions),
            "questions": [
                {"key": q["key"], "prompt": q["prompt"], "input_type": q["input_type"]} for q in questions
            ],
            "waiting_for_answer": True,
            "note": (
                "聚合问答卡片已发出。用户一次提交全部答案后，下一条用户消息就是答案，"
                "据此继续创建/确认 Goal 或生成图谱。不要编造用户答案。"
            ),
        },
        {
            "tool": "lg_goal_ask_batch",
            "component_id": component_data.get("component_id"),
            "artifact": part,
        },
        [],
    )


def _edit_draft(
    runtime: AgentToolRuntime,
    arguments: dict[str, Any],
    *,
    chat_session_id: str,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    """Open a two-way editable Goal-draft card (sub-page style).

    The card is pre-filled with the current Goal fields; the user edits and
    submits, and the edited values arrive as the next user message. The
    Agent then applies them through lg_goal_confirm. Requires a session-
    bound Goal (created with lg_goal_create).
    """
    from app.services.canvas_cards import build_trusted_component_part

    db = runtime.extensions.db
    goal_id = (
        str(arguments["goal_id"]).strip()
        if isinstance(arguments.get("goal_id"), str) and arguments["goal_id"].strip()
        else None
    )
    session, goal, graph = load_session_goal(runtime, chat_session_id, goal_id=goal_id)
    if goal is None:
        raise AppError(
            409,
            "goal_not_found",
            "This session has no Goal bound yet; use lg_goal_create first",
        )
    focus = str(arguments.get("focus") or "all").strip()
    if focus not in {"title", "time", "outcome", "all"}:
        focus = "all"
    props = {
        "title": "编辑目标草稿（双向同步）",
        "description": "修改后点击提交，智能体会按你改动的字段继续确认目标。",
        "goal_id": goal.id,
        "goal_status": goal.status,
        "focus": focus,
        "draft": {
            "title": goal.title,
            "intent": goal.intent or "",
            "time_limit": goal.time_limit or "",
            "desired_outcome": goal.desired_outcome or "",
        },
        "submit_label": "提交草稿修改",
    }
    part = build_trusted_component_part(
        component_type="goal_draft_editor",
        props=props,
        component_id=f"goal_draft_editor_{goal.id[:8]}",
        allowed_events=["submit"],
        schema_version="1.0",
    )
    component_data = part.get("data") or {}
    runtime.audit.record(
        actor_id=runtime.actor_id,
        action="goal.edit_draft_card",
        resource_type="goal",
        resource_id=goal.id,
        details={
            "component_id": component_data.get("component_id"),
            "focus": focus,
            "chat_session_id": chat_session_id,
        },
    )
    db.commit()
    return runtime._success(
        {
            "opened": True,
            "goal_id": goal.id,
            "goal_status": goal.status,
            "component_id": component_data.get("component_id"),
            "note": ("目标草稿编辑卡片已发出。用户提交后，用 lg_goal_confirm 按提交的字段确认目标。"),
        },
        {
            "tool": "lg_goal_edit_draft",
            "goal_id": goal.id,
            "artifact": part,
        },
        [],
    )
