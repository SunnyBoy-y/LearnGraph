"""Authoritative persisted actions for native card message parts."""
from __future__ import annotations

import hashlib
import json

from sqlalchemy import select, update

from app.core.errors import AppError
from app.domain.models import ChatSession, DocumentJob, Message, MessagePartRecord, MessageVersion, utc_now
from app.services.authorization import AuthorizationService
from app.repositories.audit import AuditRepository
from app.services import chat_goals
from app.services.card_protocol import CardAction, validated_result


def lookup(db, workspace_id: str, part_id: str):
    record = db.execute(select(MessagePartRecord, Message, MessageVersion, ChatSession).join(
        MessageVersion, MessageVersion.id == MessagePartRecord.message_version_id,
    ).join(Message, Message.id == MessageVersion.message_id).join(ChatSession, ChatSession.id == Message.session_id).where(
        MessagePartRecord.id == part_id, MessagePartRecord.workspace_id == workspace_id,
        MessageVersion.workspace_id == workspace_id, Message.workspace_id == workspace_id, ChatSession.workspace_id == workspace_id,
        MessagePartRecord.part_type == "widget", MessagePartRecord.status == "completed", Message.role == "assistant",
    )).one_or_none()
    if record is None or record[0].data.get("widget") not in {"card.form", "card.review", "card.progress"}:
        raise AppError(404, "card_not_found", "当前工作区没有此卡片。")
    return record


def _active(record) -> bool:
    _, message, version, session = record
    return (session.status == "active" and message.status == "completed"
            and version.status == "completed" and version.version == message.version)


def _action_source_query(context, record):
    _, message, version, _ = record
    return select(Message.id).select_from(Message).join(
        MessageVersion, MessageVersion.message_id == Message.id,
    ).join(ChatSession, ChatSession.id == Message.session_id).where(
        Message.id == message.id, Message.workspace_id == context.workspace_id,
        Message.session_id == message.session_id, Message.role == "assistant", Message.status == "completed",
        MessageVersion.id == version.id, MessageVersion.workspace_id == context.workspace_id,
        MessageVersion.version == version.version, MessageVersion.status == "completed",
        Message.version == MessageVersion.version, ChatSession.workspace_id == context.workspace_id,
        ChatSession.status == "active",
    )


def _lock_action_source(db, context, record) -> None:
    # Enter the existing writer ordering before locking the source message row.
    # Taking a SELECT lock first would invert that order against a retry writer.
    message = record[1]
    changed = db.execute(update(Message).where(
        Message.id == message.id, Message.workspace_id == context.workspace_id,
        _action_source_query(context, record).correlate(None).exists(),
    ).values(updated_at=Message.updated_at).execution_options(synchronize_session=False))
    if changed.rowcount != 1:
        db.rollback()
        raise AppError(409, "card_not_pending", "原消息版本或会话状态已变化，请刷新后重试。")


def view(db, context, record) -> dict:
    part, message, _, _ = record
    data = part.data
    resource = data.get("resource", {})
    if data["widget"] == "card.progress":
        if job_id := resource.get("document_job_id"):
            job = db.scalar(select(DocumentJob).where(DocumentJob.id == job_id, DocumentJob.workspace_id == context.workspace_id))
            if not job or not AuthorizationService(db, context.principal).can_access_resource(context.workspace, "file", job.file_id, "read"):
                return {"status": "unavailable"}
            return {"status": job.status, "used": job.progress, "total": 100, "unit": "percent", "stage": job.stage}
        goal = chat_goals.get_goal(db, context, message.session_id)
        if goal is None or goal.id != resource.get("goal_id"):
            return {"status": "unavailable"}
        return {"status": goal.status, "used": goal.rounds_used, "total": goal.max_rounds, "summary": goal.summary}
    receipt = data.get("receipt")
    active = _active(record)
    status = "pending" if active else "unavailable"
    if active and resource.get("goal_job_id") and not receipt:
        goal = chat_goals._goal(db, context.workspace_id, message.session_id)
        if not goal or goal.id != resource.get("goal_id") or goal.job_id != resource["goal_job_id"] or goal.actor_id != context.principal.user_id:
            status = "unavailable"
        elif goal.status in {"running", "pausing"}:
            status = "waiting"
        elif goal.status != "blocked" or goal.last_message_id != message.id or chat_goals.pending_card(db, goal, message.id) != part.id:
            status = "unavailable"
    return {"status": "recorded" if receipt else status, "revision": 2 if receipt else 1,
            **({"result": receipt["result"], "resumed": receipt["resumed"]} if receipt else {})}


def act(db, context, record, payload: CardAction, *, queue_enabled: bool) -> dict:
    part, message, _, _ = record
    data = part.data
    if data["widget"] not in {"card.form", "card.review"}:
        raise AppError(422, "invalid_card_action", "此卡片不可提交。")
    digest = hashlib.sha256(json.dumps(payload.model_dump(mode="json"), sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    receipt = data.get("receipt")
    if receipt:
        if receipt["digest"] == digest and receipt["actor_id"] == context.principal.user_id:
            return view(db, context, record)
        raise AppError(409, "card_already_handled", "卡片已处理，请查看最新结果。")
    if payload.revision != 1 or view(db, context, record)["status"] != "pending":
        raise AppError(409, "card_not_pending", "卡片当前不可操作，请刷新后重试。")
    definition = data["resource"]
    result = validated_result(definition, payload)
    resumed = bool(definition.get("goal_job_id"))
    if resumed and not queue_enabled:
        raise AppError(503, "chat_goal_worker_disabled", "长程任务需要启用后台任务队列。")
    _lock_action_source(db, context, record)
    recorded_at = utc_now()
    receipt = {"digest": digest, "actor_id": context.principal.user_id, "result": result, "resumed": resumed,
               "recorded_at": recorded_at.isoformat()}
    change = db.execute(update(MessagePartRecord).where(
        MessagePartRecord.id == part.id, MessagePartRecord.workspace_id == context.workspace_id,
        MessagePartRecord.updated_at == part.updated_at,
        MessagePartRecord.message_version_id == record[2].id,
        MessagePartRecord.part_type == "widget", MessagePartRecord.status == "completed",
        _action_source_query(context, record).exists(),
    ).values(data={**data, "receipt": receipt}, updated_at=recorded_at).execution_options(synchronize_session=False))
    if change.rowcount != 1:
        db.rollback()
        raise AppError(409, "card_changed", "卡片状态已更新，请刷新。")
    if resumed:
        chat_goals.resume_from_card(db, context, message.session_id, message.id, definition, result,
            part_id=part.id, message_version_id=record[2].id, receipt_digest=digest,
            recorded_at=receipt["recorded_at"])
    AuditRepository(db, context.workspace_id).record(
        actor_id=context.principal.user_id, action=f"native_card.{payload.action}",
        resource_type="message_part", resource_id=part.id,
        details={"session_id": message.session_id, "revision": 2, "goal_resumed": resumed},
    )
    db.commit()
    return {"status": "recorded", "revision": 2, "result": result, "resumed": resumed}
