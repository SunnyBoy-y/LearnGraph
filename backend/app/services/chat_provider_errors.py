import time
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any, Literal
from sqlalchemy.exc import SQLAlchemyError

from app.core.errors import AppError
from app.providers.error_policy import classify_provider_error
from app.providers.remote.openai import ProviderHTTPError, ProviderResponseError, ProviderTimeoutError, ProviderPayloadTooLargeError


def _safe_provider_error_message(exc: BaseException, *, limit: int = 280) -> str:
    """Return a short provider-facing message without dumping stack traces."""

    raw = str(exc or "").strip() or type(exc).__name__
    # Provider adapters already redact secrets; still clamp length and strip
    # multi-line stack-ish payloads that can leak through wrappers.
    compact = " ".join(raw.split())
    if len(compact) > limit:
        return compact[: limit - 1] + "…"
    return compact


def _provider_stream_error_payload(exc: BaseException) -> dict[str, object]:
    """Map a stream exception into the durable SSE error object.

    Non-AppError failures used to collapse into a generic
    ``provider_stream_failed`` toast that hid HTTP 4xx bodies, transport
    failures, and incomplete-stream details. Surface a safe message while
    keeping a stable code and structured ``kind`` for clients that branch on it.
    """

    classification = classify_provider_error(exc)
    if isinstance(exc, ProviderPayloadTooLargeError):
        return {"code": "request_payload_too_large", "kind": "context_limit", "retryable": False,
                "message": str(exc), "status_code": 413,
                "details": {"size_bytes": exc.size_bytes, "max_bytes": exc.limit_bytes,
                            "failure_origin": "request_preflight"}}
    if isinstance(exc, SQLAlchemyError):
        return {"code": "database_operation_failed", "kind": "server", "retryable": False,
                "message": "The local data operation failed; completed tool work has been retained.",
                "details": {"error_type": type(exc).__name__, "failure_origin": "database"}}
    if isinstance(exc, AppError):
        error: dict[str, object] = {
            "code": exc.code,
            "message": exc.message,
        }
        if exc.details:
            error["details"] = exc.details
    elif isinstance(exc, ProviderTimeoutError):
        error = {
            "code": "provider_timeout",
            "message": _safe_provider_error_message(exc) or "The model provider timed out",
        }
    elif isinstance(exc, ProviderResponseError):
        error = {
            "code": "provider_invalid_response",
            "message": _safe_provider_error_message(exc) or "The model provider returned an invalid response",
        }
    elif isinstance(exc, ProviderHTTPError):
        error = {
            "code": "provider_http_error",
            "message": _safe_provider_error_message(exc) or "The model provider HTTP stream failed",
        }
    else:
        error = {
            "code": "provider_stream_failed",
            "message": (f"The provider stream failed before completion: {_safe_provider_error_message(exc)}"),
            "details": {"error_type": type(exc).__name__},
        }
    error["kind"] = classification["kind"]
    error["retryable"] = bool(classification["retryable"])
    if classification.get("status_code") is not None:
        error["status_code"] = classification["status_code"]
    return error


def _record_retry_attempt_trace(
    provider_trace: dict[str, Any],
    *,
    attempt_no: int,
    max_retries: int,
    error_category: str,
    backoff_ms: int,
    error_message: str,
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "attempt_no": attempt_no,
        "max_retries": max_retries,
        "error_category": error_category,
        "backoff_ms": backoff_ms,
        "error_message": error_message,
    }
    history = provider_trace.get("retry_attempts")
    if not isinstance(history, list):
        history = []
    else:
        history = list(history)
    history.append(entry)
    provider_trace["retry_attempts"] = history[-12:]
    return entry


def _jittered_delay(base_seconds: float, ratio: float) -> float:
    """Return base_seconds with a uniform +/-ratio jitter."""
    import random

    if base_seconds <= 0:
        return 0.0
    spread = base_seconds * ratio
    return max(0.0, base_seconds + random.uniform(-spread, spread))


@dataclass(frozen=True, slots=True)
class StreamRetryPlan:
    """One failed invocation. None means exhausted; zero means retry immediately."""

    attempt_no: int
    max_retries: int
    max_attempts: int | None
    error_category: str
    delay: float | None

    def exhausted_payload(self) -> dict[str, Any]:
        return {
            "attempt_no": self.attempt_no,
            "max_retries": self.max_retries,
            "max_attempts": self.max_attempts,
            "error_category": self.error_category,
        }

    def started_payload(self) -> dict[str, Any]:
        return {
            "attempt_no": self.attempt_no + 1,
            "max_retries": self.max_retries,
            "max_attempts": self.max_attempts,
        }

    def schedule(self, trace: dict[str, Any], error: BaseException) -> dict[str, Any]:
        if self.delay is None:
            raise ValueError("Cannot schedule an exhausted retry")
        entry = _record_retry_attempt_trace(
            trace,
            attempt_no=self.attempt_no + 1,
            max_retries=self.max_retries,
            error_category=self.error_category,
            backoff_ms=int(self.delay * 1000),
            error_message=_safe_provider_error_message(error, limit=180),
        )
        # max_attempts belongs to the wire event, not the persisted trace entry.
        return {**self.started_payload(), **entry}

    def backoff_heartbeats(self) -> Iterator[str]:
        if not self.delay:
            return
        deadline = time.monotonic() + self.delay
        while (remaining := deadline - time.monotonic()) > 0:
            yield ": provider-retry-backoff\n\n"
            time.sleep(min(5.0, remaining))


def plan_stream_retry(
    *,
    operation: Literal["send", "regenerate"],
    attempt_no: int,
    max_attempts: int | None,
    retries_used: int,
    delays: tuple[float, ...],
    jitter_ratio: float,
    error_category: str,
) -> StreamRetryPlan:
    # Tool rounds increment attempt_no but do not consume the transport budget.
    max_retries = len(delays)
    delay = None
    if max_attempts is not None and attempt_no >= max_attempts:
        # The initial-send endpoint historically reports the overall cap here.
        if operation == "send":
            max_retries = max(0, max_attempts - 1)
    elif retries_used < max_retries:
        delay = _jittered_delay(delays[retries_used], jitter_ratio)
    return StreamRetryPlan(attempt_no, max_retries, max_attempts, error_category, delay)


_IMAGE_INPUT_UNSUPPORTED_PATTERNS = (
    "does not support image",
    "doesn't support image",
    "image input is not supported",
    "image input unsupported",
    "unsupported image input",
    "unsupported content type: image",
    "unsupported modality",
    "does not support multimodal",
    "multimodal input is not supported",
    "image_url is not supported",
    "vision is not supported",
    "不支持图片",
    "不支持图像",
    "不支持多模态",
)


def is_image_payload_rejection(exc: BaseException) -> bool:
    """An issue with this image, not a permanent model capability observation."""
    if not isinstance(exc, ProviderHTTPError) or exc.status_code not in {400, 413, 415, 422}:
        return False
    message = _safe_provider_error_message(exc, limit=1000).casefold().replace("_", " ")
    if exc.status_code == 413:
        return True
    return any(marker in message for marker in (
        "invalid image", "unsupported image format", "unsupported image type", "image format is not supported",
        "image media type", "image mime", "image/png", "image/webp", "image/gif", "image/jpeg",
        "failed to decode image", "could not process image", "unable to decode image", "image data is invalid",
        "image too large", "image is too large", "image dimensions", "image exceeds", "image size exceeds",
        "图片格式", "图像格式", "图片过大", "图片尺寸", "图片解码失败", "图片大小超过",
    ))


def _is_native_image_input_unsupported(exc: BaseException) -> bool:
    """Classify a permanent upstream rejection of image input.

    Only explicit image/modality failures qualify. Authentication, malformed
    requests, rate limits, and generic 4xx responses must remain visible rather
    than silently switching models and hiding a broken Provider configuration.
    """

    if not isinstance(exc, ProviderHTTPError) or is_image_payload_rejection(exc):
        return False
    if getattr(exc, "status_code", None) not in {400, 404, 415, 422}:
        return False
    message = _safe_provider_error_message(exc, limit=1_000).casefold()
    return any(pattern in message for pattern in _IMAGE_INPUT_UNSUPPORTED_PATTERNS)
