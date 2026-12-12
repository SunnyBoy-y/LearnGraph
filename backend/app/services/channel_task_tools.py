"""Request-bound tools for the main private-channel assistant; never registered on Web/other runtimes."""

from __future__ import annotations

from sqlalchemy import select
from app.core.errors import AppError
from app.domain.models import MessageSubmission
from app.services.channel_task_runner import (
    ACTION,
    CANCEL,
    PARTIAL,
    REVISE,
    _authorized,
    route_channel_request,
)


def tool_definition():
    return {
        "type": "function",
        "function": {
            "name": "lg_channel_task",
            "description": "For this verified channel turn only: delegate a substantial read-only request for bounded background work, inspect this conversation's tasks, or honor an explicit adjust/cancel/request for partial results. Respond inline for short questions. No tool-chosen recipients, files, identities, external actions or invented goals. Use the returned reply for acknowledgement and do not duplicate final results.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["create", "view", "adjust", "cancel", "partial"],
                    }
                },
                "required": ["action"],
                "additionalProperties": False,
            },
        },
    }


def bind_channel_task_tool(service, db, row, binding, *, text, file_ids):
    runtime = getattr(service, "agent_tool_runtime", None)
    if runtime is None:
        return
    from app.services.im_channels import digest

    accepted_session = binding.session_id
    if not accepted_session:
        return

    def command(action, *, chat_session_id, assistant_message_id):
        from app.services import channel_tasks as core
        from app.services import im_channel_task_adapter as adapter

        if (
            chat_session_id != accepted_session
            or not assistant_message_id
            or not db.scalar(
                select(MessageSubmission.id).where(
                    MessageSubmission.workspace_id == row.workspace_id,
                    MessageSubmission.session_id == chat_session_id,
                    MessageSubmission.assistant_message_id == assistant_message_id,
                    MessageSubmission.idempotency_key_hash == digest("im:" + row.id),
                )
            )
        ):
            raise AppError(
                403, "channel_task_turn_required", "只能操作当前已核验的渠道消息。"
            )
        route = adapter.row_route(db, row, binding)
        if route["receive_id_type"] == "chat_id":
            raise AppError(
                403, "channel_task_turn_required", "群聊必须使用隔离的渠道处理流程。"
            )
        conv = adapter.conversation_for_route(db, binding, route)
        scope = adapter.make_scope(db, row, binding, conv, route)
        _authorized(db, scope)
        if action == "view":
            return {
                "tasks": [
                    {"id": t.id, "status": t.status, "version": t.version}
                    for t in core.list_tasks(db, scope, limit=12)
                ]
            }
        if action not in {"create", "adjust", "cancel", "partial"}:
            raise AppError(422, "channel_task_action", "不支持的任务操作。")
        # The model may choose to delegate, but never supplies a new scope, goal, or storage IDs.
        goal = (text or "").strip()
        if action == "create":
            if (
                not goal
                or len(goal) < 8
                or (not file_ids and len(goal) < 60 and not ACTION.search(goal))
            ):
                raise AppError(422, "channel_task_not_needed", "这条消息适合直接回复。")
            if any(test.search(goal) for test in (CANCEL, PARTIAL, REVISE)):
                raise AppError(
                    422,
                    "channel_task_action",
                    "请先确认用户要新建任务还是修改现有任务。",
                )
        else:
            cue = {"adjust": REVISE, "cancel": CANCEL, "partial": PARTIAL}[action]
            if not cue.search(goal):
                raise AppError(
                    403,
                    "channel_task_explicit_control",
                    "只有用户明确要求才会修改任务或发送阶段结果。",
                )
        reply = route_channel_request(
            db,
            origin=scope,
            event_id=row.message_id,
            text=goal,
            attachments=file_ids,
            delegate=(action == "create"),
        )
        if not reply:
            raise AppError(422, "channel_task_not_needed", "这条消息适合直接回复。")
        return {"task_id": reply.task_id, "status": reply.status, "reply": reply.text}

    runtime._channel_task_command = command
