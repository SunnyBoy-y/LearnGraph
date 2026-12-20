"""Scope provider-native continuation state to the exact originating connection."""
from __future__ import annotations


def model_identity(provider) -> dict[str, str]:
    capabilities = getattr(provider, "capabilities", None)
    revision = capabilities.get("connection_revision") if isinstance(capabilities, dict) else None
    return {
        "provider_id": getattr(provider, "provider_id", ""),
        "provider_type": getattr(provider, "provider_type", "unknown"),
        "model_id": getattr(provider, "model_id", "unknown"),
        "connection_revision": revision or "",
    }


def matching_identity(trace, provider) -> bool:
    if not isinstance(trace, dict) or not trace.get("model_id") or not trace.get("provider_id"):
        return False
    return all(trace.get(key, "") == value for key, value in model_identity(provider).items())


def portable_tool_calls(calls):
    return [
        {key: item[key] for key in ("id", "type", "function") if key in item}
        for item in calls if isinstance(item, dict)
    ]
