"""Durable provenance for native goal-card decisions, never tool grants."""
from __future__ import annotations

import hashlib
import json

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

from app.core.errors import AppError
from app.domain.models import Message, MessagePartRecord, MessageVersion
from app.services.chat_goal_timing import normalized_time

CARD_REFS = "card_receipts"
_REF_FIELDS = ("part_id", "message_id", "message_version_id", "goal_id", "actor_id", "source_job_id",
               "resume_job_id", "receipt_digest", "definition_digest", "result_digest")


def card_digest(value) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                    separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def merge_card_references(previous: dict, checkpoint: dict) -> dict:
    old, new = previous.get(CARD_REFS, []), checkpoint.get(CARD_REFS, [])
    if not isinstance(old, list) or not isinstance(new, list):
        raise AppError(409, "chat_goal_card_source_unavailable", "卡片回执引用格式无效。")
    unique = {}
    for ref in [*old, *new]:
        if not isinstance(ref, dict) or any(not isinstance(ref.get(key), str) or not ref[key] for key in _REF_FIELDS):
            raise AppError(409, "chat_goal_card_source_unavailable", "无法核对卡片回执引用。")
        if "recorded_at" in ref and (not isinstance(ref["recorded_at"], str) or normalized_time(ref["recorded_at"]) is None):
            raise AppError(409, "chat_goal_card_source_unavailable", "卡片回执记录时间无效。")
        key = ref["part_id"]
        if key in unique and unique[key] != ref:
            raise AppError(409, "chat_goal_card_source_unavailable", "原卡片回执引用已变化。")
        unique[key] = ref
    return {**checkpoint, **({CARD_REFS: list(unique.values())} if unique else {})}


def goal_card_results(db, goal) -> list[dict]:
    actor_id = getattr(goal, "actor_id", None)
    if not actor_id:
        raise AppError(503, "chat_goal_card_source_unavailable", "无法核对卡片回执发起人。")
    refs = merge_card_references({}, dict(getattr(goal, "checkpoint", None) or {})).get(CARD_REFS, [])
    if any(ref["goal_id"] != goal.id or ref["actor_id"] != actor_id for ref in refs):
        raise AppError(409, "chat_goal_card_source_unavailable", "卡片引用不属于当前目标或发起人。")
    expected = {ref["part_id"]: ref for ref in refs}
    try:
        rows = db.execute(select(MessagePartRecord.id.label("part_id"), MessagePartRecord.data,
            Message.id.label("message_id"), Message.version.label("current_version"),
            MessageVersion.id.label("message_version_id"), MessageVersion.version.label("source_version"))
            .select_from(MessagePartRecord).join(MessageVersion, MessageVersion.id == MessagePartRecord.message_version_id)
            .join(Message, Message.id == MessageVersion.message_id).where(
                MessagePartRecord.workspace_id == goal.workspace_id, MessageVersion.workspace_id == goal.workspace_id,
                Message.workspace_id == goal.workspace_id, Message.session_id == goal.session_id,
                Message.role == "assistant", Message.created_at >= goal.created_at,
                MessagePartRecord.part_type == "widget", MessagePartRecord.status == "completed",
                MessagePartRecord.data["resource"]["goal_id"].as_string() == goal.id,
                MessagePartRecord.data["widget"].as_string().in_(("card.form", "card.review")),
            ).order_by(MessagePartRecord.updated_at, MessagePartRecord.id)).mappings().all()
    except SQLAlchemyError as exc:
        raise AppError(503, "chat_goal_card_source_unavailable", "暂时无法读取原始卡片回执。") from exc
    decisions, found = [], set()
    for row in rows:
        data = row["data"] if isinstance(row["data"], dict) else {}
        resource, receipt = data.get("resource"), data.get("receipt")
        if (not isinstance(resource, dict) or not isinstance(receipt, dict)
                or receipt.get("actor_id") != actor_id or receipt.get("resumed") is not True):
            continue
        result = receipt.get("result")
        if not isinstance(result, dict) or not isinstance(resource.get("goal_job_id"), str):
            raise AppError(409, "chat_goal_card_source_unavailable", "原始卡片回执不完整。")
        ref = expected.get(row["part_id"])
        recorded_at = None
        if ref is not None:
            if (ref["message_id"] != row["message_id"] or ref["message_version_id"] != row["message_version_id"]
                    or ref["source_job_id"] != resource["goal_job_id"] or ref["receipt_digest"] != receipt.get("digest")
                    or ref["definition_digest"] != card_digest(resource) or ref["result_digest"] != card_digest(result)):
                raise AppError(409, "chat_goal_card_source_unavailable", "原卡片定义、版本或决策回执已变化。")
            found.add(row["part_id"])
            if "recorded_at" in ref:
                if receipt.get("recorded_at") != ref["recorded_at"]:
                    raise AppError(409, "chat_goal_card_source_unavailable", "原卡片回执记录时间已变化。")
                recorded_at = normalized_time(ref["recorded_at"])
        decisions.append({"part_id": row["part_id"], "message_id": row["message_id"],
            "message_version_id": row["message_version_id"], "source_version": row["source_version"],
            "current_version": row["current_version"], "source_job_id": resource["goal_job_id"],
            "title": resource.get("title", ""), "definition": {
                key: resource[key] for key in ("kind", "title", "description", "fields") if key in resource},
            "result": result, "provenance": "anchored_receipt" if ref else "legacy_receipt", "reference": ref,
            "recorded_at": recorded_at, "recorded_at_source": "anchored_server_receipt" if recorded_at else "unavailable"})
    if found != set(expected):
        raise AppError(409, "chat_goal_card_source_unavailable", "已记录的原卡片回执缺失或不再属于当前目标。")
    return decisions


def validate_card_dispatch(job, decisions: list[dict]) -> None:
    payload = job.payload or {}
    if "card_result" not in payload and "card_source" not in payload:
        return
    result, source = payload.get("card_result"), payload.get("card_source")
    if source is not None:
        matches = [decision for decision in decisions if decision["reference"] == source]
        if (not isinstance(source, dict) or len(matches) != 1 or source.get("resume_job_id") != job.id
                or result != {"title": matches[0]["title"], **matches[0]["result"]}):
            raise AppError(409, "chat_goal_card_source_unavailable", "卡片调度引用或结果不属于本次恢复。")
        return
    matches = [decision for decision in decisions if result == {"title": decision["title"], **decision["result"]}]
    if not isinstance(result, dict) or len(matches) != 1:
        raise AppError(409, "chat_goal_card_source_unavailable", "调度中的卡片结果与原始回执不一致或来源不明确。")
    ref = matches[0]["reference"]
    if ref is not None:
        raise AppError(409, "chat_goal_card_source_unavailable", "卡片调度缺少原始来源引用。")
