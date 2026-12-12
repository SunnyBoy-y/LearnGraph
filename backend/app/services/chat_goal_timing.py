"""Storage-time hints for goal input, not user-intent or permission precedence."""
from __future__ import annotations

from datetime import datetime, timezone


def normalized_time(value, *, allow_naive_utc=False) -> str | None:
    try:
        if isinstance(value, str):
            value = datetime.fromisoformat(value)
        if not isinstance(value, datetime):
            return None
        if value.tzinfo is None or value.utcoffset() is None:
            if not allow_naive_utc:
                return None
            value = value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc).isoformat(timespec="microseconds")
    except (ValueError, OverflowError):
        return None


def input_order_view(messages: list[dict], cards: list[dict]) -> dict:
    """Combine already-normalized UTC projections without inventing causal order."""
    events, undated = [], []
    for message in messages:
        pointer = {"kind": "message", "message_id": message["message_id"], "version": message["version"]}
        if message.get("stored_at"):
            events.append({**pointer, "stored_at": message["stored_at"], "timestamp_scope": "initial_message_save"})
        else:
            undated.append({**pointer, "reason": "initial_save_time_unavailable"})
    for card in cards:
        pointer = {"kind": "card_result", "part_id": card["part_id"], "message_version_id": card["message_version_id"]}
        if card.get("recorded_at"):
            events.append({**pointer, "stored_at": card["recorded_at"], "timestamp_scope": "server_receipt_recording"})
        else:
            undated.append({**pointer, "reason": "receipt_recording_time_not_anchored"})
    events.sort(key=lambda item: (item["stored_at"], item["kind"], item.get("part_id") or item.get("message_id")))
    groups = {}
    for event in events:
        groups.setdefault(event["stored_at"], []).append({key: value for key, value in event.items()
                                                       if key not in {"stored_at", "timestamp_scope"}})
    ties = [{"stored_at": stamp, "references": refs} for stamp, refs in groups.items() if len(refs) > 1]
    return {"basis": "storage_times_not_intent_precedence", "events": events, "undated": undated, "ties": ties}
