"""Complete goal-era session inputs, separate from runtime continuation prompts."""
from __future__ import annotations

import hashlib

from sqlalchemy import or_, select
from sqlalchemy.exc import SQLAlchemyError

from app.core.errors import AppError
from app.domain.models import Message
from app.services.chat_goal_origin import is_goal_continuation
from app.services.harness_contracts import canonical_json
from app.services.chat_goal_cards import goal_card_results
from app.services.chat_goal_timing import input_order_view, normalized_time


def goal_input_snapshot(db, goal) -> dict:
    if getattr(goal, "created_at", None) is None:
        raise AppError(503, "chat_goal_inputs_unavailable", "无法核对任务补充消息的起点。")
    try:
        origin_kind = Message.provider_trace["turn_origin"]["kind"].as_string()
        rows = db.execute(select(Message.id, Message.version, Message.content, Message.parts, Message.provider_trace, Message.created_at).where(
            Message.workspace_id == goal.workspace_id, Message.session_id == goal.session_id,
            Message.role == "user", Message.status == "completed", Message.created_at >= goal.created_at,
            or_(origin_kind.is_(None), origin_kind.not_in(("goal_start", "goal_continuation"))),
        ).order_by(Message.created_at, Message.id)).mappings().all()
    except SQLAlchemyError as exc:
        raise AppError(503, "chat_goal_inputs_unavailable", "暂时无法读取完整的任务补充消息。") from exc
    messages, signature = [], []
    for row in rows:
        trace = row["provider_trace"] if isinstance(row["provider_trace"], dict) else {}
        origin = trace.get("turn_origin")
        if is_goal_continuation(origin) or isinstance(origin, dict) and origin.get("kind") == "goal_start":
            continue
        parts = row["parts"]
        non_text = []
        if isinstance(parts, list):
            for part in parts:
                if not isinstance(part, dict):
                    continue
                kind = part.get("type") or part.get("part_type")
                if kind != "text":
                    pointer = {"part_id": part.get("id"), "type": kind or "unknown"}
                    data = part.get("data") if isinstance(part.get("data"), dict) else {}
                    if isinstance(data.get("file_id"), str):
                        pointer["file_id"] = data["file_id"]
                    non_text.append(pointer)
        elif parts:
            non_text.append({"type": "unknown"})
        ui_context = trace.get("ui_context") if isinstance(trace.get("ui_context"), str) else ""
        messages.append({"message_id": row["id"], "version": row["version"],
                         "content": row["content"], "non_text_parts": non_text, "ui_context": ui_context,
                         "stored_at": normalized_time(row["created_at"], allow_naive_utc=True)})
        signature.append({"id": row["id"], "version": row["version"], "content": row["content"],
                          "parts": parts, "ui_context": ui_context})
    cards = goal_card_results(db, goal)
    payload = {"goal_id": goal.id, "messages": signature}
    if cards:
        payload["card_results"] = [{key: value for key, value in card.items()
                                    if key not in {"recorded_at", "recorded_at_source"}} for card in cards]
    order = input_order_view(messages, cards)
    digest = hashlib.sha256(canonical_json(payload).encode()).hexdigest()
    return {"goal_id": goal.id, "messages": messages, "card_results": cards, "fingerprint": digest,
            "input_order": order, "ordering_fingerprint": hashlib.sha256(canonical_json(order).encode()).hexdigest()}
