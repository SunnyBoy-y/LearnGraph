"""One reservation and one settlement per auxiliary model request."""
from __future__ import annotations

from contextlib import contextmanager

from app.providers.remote.openai import ProviderHTTPError, ProviderResponseError
from app.services.token_estimate import estimate_tokens


def rejected_request_shape(error: Exception | None) -> bool:
    return isinstance(error, ProviderHTTPError) and error.status_code == 400


def rejected_thinking_option(error: Exception | None) -> bool:
    if not (rejected_request_shape(error) or isinstance(error, ProviderHTTPError) and error.status_code == 422):
        return False
    detail = str(error).lower()
    return any(key in detail for key in ("thinking", "reasoning_effort", "reasoning.effort", "reasoning mode"))


def rejects_structured_output(error: Exception) -> bool:
    if not isinstance(error, (ProviderHTTPError, NotImplementedError)):
        return False
    if isinstance(error, NotImplementedError):
        return True
    if error.status_code not in (400, 422) and not (isinstance(error, ProviderResponseError) and error.status_code is None):
        return False
    detail = str(error).lower()
    return (any(field in detail for field in ("response_format", "structured output", "json_schema", "json_object", "text.format"))
            and any(marker in detail for marker in ("unsupported", "not support", "unknown", "not allowed", "unrecognized")))


def settle_model_attempt(billing, provider, quote, *, attempt=1, units=None):
    usage = dict(getattr(provider, "last_usage", None) or {})
    return billing.record_usage(
        quote,
        input_tokens=int(usage.get("input_tokens") or 0),
        output_tokens=int(usage.get("output_tokens") or 0),
        cached_input_tokens=int(usage.get("cached_input_tokens") or 0),
        cache_creation_input_tokens=int(usage.get("cache_creation_input_tokens") or 0),
        reasoning_tokens=int(usage.get("reasoning_tokens") or 0),
        attempt=attempt, usage_reported=bool(usage), usage_units={**(units or {}), **usage},
    )


@contextmanager
def model_attempt(billing, provider, feature: str, prompt: str, *, output_tokens=None, estimated_units=None,
                  usage_ids: list[str] | None = None):
    quote = billing.preflight_model_call(
        provider_id=provider.provider_id, model_id=getattr(provider, "model_id", "unknown"),
        feature=feature, estimated_input_tokens=max(1, estimate_tokens(prompt)),
        estimated_output_tokens=output_tokens or getattr(provider, "max_output_tokens", None) or 4096,
        remote_capability=provider.remote_capability, estimated_units=estimated_units,
    )
    completed = False
    try:
        yield quote
        completed = True
    finally:
        event = settle_model_attempt(billing, provider, quote, units={"requests": 1} if completed else None)
        if usage_ids is not None and completed and isinstance(getattr(event, "id", None), str):
            usage_ids.append(event.id)
