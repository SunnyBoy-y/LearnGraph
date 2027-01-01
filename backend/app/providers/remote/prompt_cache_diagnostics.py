"""Compare actual request prefixes without retaining message text or credentials."""

import json
from collections import OrderedDict
from hashlib import blake2b
from secrets import token_bytes
from threading import Lock
from typing import Any


_KEY = token_bytes(32)
_MAX_SESSIONS = 256
_MAX_ITEMS = 1024
_LOCK = Lock()
_PREVIOUS: OrderedDict[str, tuple[dict[str, str], tuple[str, ...]]] = OrderedDict()


def _compact_large_values(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: _compact_large_values(v) for k, v in value.items()}
    if isinstance(value, (tuple, list)):
        return [_compact_large_values(v) for v in value]
    if isinstance(value, str) and len(value) > 65536:
        digest = blake2b(key=_KEY, digest_size=16)
        for offset in range(0, len(value), 65536):
            digest.update(value[offset:offset + 65536].encode("utf-8", errors="surrogatepass"))
        return {"length": len(value), "digest": digest.hexdigest()}
    return value


def fingerprint(value: Any) -> str:
    # Keep object insertion order: the wire serializer and tool schemas do too.
    wire = json.dumps(_compact_large_values(value), ensure_ascii=True, separators=(",", ":"))
    return blake2b(wire.encode(), key=_KEY, digest_size=16).hexdigest()


def observe_request(scope: str, route: tuple[str, str], protocol: str, payload: dict) -> dict:
    if protocol == "dashscope_native":
        items = payload["input"]["messages"]
        options = payload["parameters"]
    else:
        items = payload.get("input" if protocol == "responses" else "messages") or []
        options = payload
    components = {
        "route": fingerprint([route, protocol, payload.get("model")]),
        "tools": fingerprint([options.get("tools"), options.get("tool_choice"), options.get("parallel_tool_calls")]),
        "system": fingerprint([payload.get("instructions"), [
            item for item in items if isinstance(item, dict) and item.get("role") in {"system", "developer"}
        ]]),
        "cache_options": fingerprint([options.get(k) for k in (
            "prompt_cache_key", "prompt_cache_options", "prompt_cache_retention",
        )]),
        "model_options": fingerprint([options.get(k) for k in (
            "reasoning", "reasoning_effort", "thinking", "enable_thinking", "thinking_budget",
            "preserve_thinking", "enable_search", "search_options", "text", "response_format",
        )]),
    }
    hashes = tuple(fingerprint(item) for item in items[:_MAX_ITEMS])
    with _LOCK:
        previous = _PREVIOUS.pop(scope, None)
        _PREVIOUS[scope] = (components, hashes)
        if len(_PREVIOUS) > _MAX_SESSIONS:
            _PREVIOUS.popitem(last=False)

    report = {"input_items": len(items), "compared": previous is not None}
    if previous is None:
        return report
    previous_components, previous_items = previous
    shared = next((i for i, (old, new) in enumerate(zip(previous_items, hashes)) if old != new),
                  min(len(previous_items), len(hashes)))
    changed = [name for name, value in components.items() if value != previous_components[name]]
    if shared < min(len(previous_items), len(hashes)) or len(hashes) < len(previous_items):
        changed.append("input")
    return {**report, "shared_input_items": shared, "changes": changed,
            "comparison_capped": len(hashes) == _MAX_ITEMS or len(previous_items) == _MAX_ITEMS}
