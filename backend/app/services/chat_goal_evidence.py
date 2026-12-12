"""Version-bound visible evidence for goal verification and recovery."""
from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

from app.core.errors import AppError
from app.domain.models import Message, MessagePartRecord, MessageVersion


def visible_tool_results(data: dict, *, excluded_names=()) -> list[dict]:
    assistant = data.get("provider_assistant") or data.get("deepseek_assistant") or {}
    calls = assistant.get("tool_calls") if isinstance(assistant, dict) else []
    calls = calls if isinstance(calls, list) else []
    declared = {call["id"]: call["function"]["name"] for call in calls
                if isinstance(call, dict) and isinstance(call.get("id"), str)
                and isinstance(call.get("function"), dict) and isinstance(call["function"].get("name"), str)}
    results = data.get("tool_results")
    return [{"tool_call_id": item["tool_call_id"], "tool_name": declared[item["tool_call_id"]],
             "content": item.get("content")} for item in (results if isinstance(results, list) else [])
            if isinstance(item, dict) and isinstance(item.get("tool_call_id"), str)
            and item["tool_call_id"] in declared and declared[item["tool_call_id"]] not in excluded_names]


def verification_evidence(db, *, workspace_id: str, message_id: str, session_id: str, version: int) -> dict:
    try:
        source = db.execute(select(MessageVersion.id, Message.content).select_from(Message).join(
            MessageVersion, MessageVersion.message_id == Message.id).where(
                Message.id == message_id, Message.workspace_id == workspace_id, Message.session_id == session_id,
                Message.role == "assistant", Message.status == "completed", Message.version == version,
                MessageVersion.workspace_id == workspace_id, MessageVersion.version == version,
                MessageVersion.status == "completed",
            )).first()
        if source is None:
            raise AppError(409, "chat_goal_evidence_unavailable", "原回复版本或归属已变化，不能继续验收。")
        parts = db.scalars(select(MessagePartRecord).where(
            MessagePartRecord.workspace_id == workspace_id, MessagePartRecord.message_version_id == source[0],
            MessagePartRecord.part_type.in_(("agent_step", "tool_call", "source", "citation", "file")),
        ).order_by(MessagePartRecord.ordinal, MessagePartRecord.id)).all()
    except SQLAlchemyError as exc:
        raise AppError(503, "chat_goal_evidence_unavailable", "暂时无法读取原始验收记录，未启动验收模型。") from exc
    records = []
    for part in parts:
        data = part.data if isinstance(part.data, dict) else {}
        if part.part_type == "agent_step":
            data = {"tool_results": visible_tool_results(data)}
            if not data["tool_results"]:
                continue
        elif part.part_type == "tool_call":
            data = {key: data[key] for key in ("tool_name", "input", "output") if key in data}
        record = {"id": part.id, "type": part.part_type, "status": part.status, "data": data}
        if part.content and part.part_type in {"source", "citation", "file"}:
            record["content"] = part.content
        records.append(record)
    return {"message_id": message_id, "message_version_id": source[0], "version": version,
            "current_reply": source[1], "records": records}
