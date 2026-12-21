import json

# Tool arguments can contain generated files or other large payloads. Keep the
# durable MessagePart data complete for provider continuation, but bound the
# copy persisted in/replayed through the SSE event log.
AGENT_EVENT_STRING_PREVIEW_BYTES = 2 * 1024
AGENT_EVENT_DATA_MAX_BYTES = 12 * 1024


def stream_safe_value(value: object, *, depth: int = 0) -> object:
    """Bound nested tool data before it crosses the SSE event boundary."""
    if depth > 8:
        return "[truncated nested value]"
    if isinstance(value, str):
        encoded = value.encode("utf-8")
        if len(encoded) <= AGENT_EVENT_STRING_PREVIEW_BYTES:
            return value
        preview = encoded[:AGENT_EVENT_STRING_PREVIEW_BYTES].decode("utf-8", errors="ignore")
        return f"{preview}\n[truncated: original value was {len(encoded)} bytes]"
    if isinstance(value, list):
        bounded = [stream_safe_value(item, depth=depth + 1) for item in value[:64]]
        if len(value) > 64:
            bounded.append(f"[truncated: {len(value) - 64} more items]")
        return bounded
    if isinstance(value, dict):
        return {str(key): stream_safe_value(item, depth=depth + 1) for key, item in list(value.items())[:128]}
    return value


def stream_safe_part_data(part_type: object, data: object) -> object:
    """Create a bounded wire view without changing durable tool records."""
    if part_type not in {"agent_step", "tool_call"} or not isinstance(data, dict):
        return data

    safe = stream_safe_value(data)
    try:
        encoded = json.dumps(safe, ensure_ascii=False)
    except (TypeError, ValueError):
        return {"truncated": True, "reason": "non_serializable_tool_data"}
    encoded_bytes = len(encoded.encode("utf-8"))
    if encoded_bytes <= AGENT_EVENT_DATA_MAX_BYTES:
        return safe

    # Preserve the small metadata needed by the activity row while making
    # the size guarantee explicit even for unusually wide tool payloads.
    compact: dict[str, object] = {
        "truncated": True,
        "original_bytes": encoded_bytes,
        "preview": encoded[:AGENT_EVENT_STRING_PREVIEW_BYTES],
    }
    for key in ("tool_name", "title", "status", "web_activity"):
        if key in data:
            compact[key] = data[key]
    if isinstance(data.get("output"), dict) and isinstance(data.get("web_activity"), dict):
        compact["output"] = {
            key: data["output"][key]
            for key in ("status", "reason", "provider_id", "provider_label", "evidence_kind", "page_read")
            if key in data["output"]
        }
    return compact


def stream_safe_answer_parts(parts: list[dict]) -> list[dict]:
    return [stream_safe_event_payload({"part": part})["part"] for part in parts]


def stream_safe_event_payload(payload: dict) -> dict:
    part = payload.get("part")
    if not isinstance(part, dict) or part.get("type") not in {
        "agent_step",
        "tool_call",
    }:
        return payload
    safe_payload = dict(payload)
    safe_part = dict(part)
    safe_part["data"] = stream_safe_part_data(part.get("type"), part.get("data"))
    safe_payload["part"] = safe_part
    return safe_payload
