"""Per-invocation accounting and final-answer state shared by send and regenerate."""

from __future__ import annotations

import time
from datetime import datetime
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from app.domain.models import MessagePartRecord, UsageEvent
    from app.providers.ports.model import ModelProviderPort
    from app.services.billing import BillingQuote, BillingService


def mark_final_answer(
    text: MessagePartRecord,
    trace: dict[str, Any],
    *,
    generation_started_at: datetime,
    started_at: datetime,
) -> dict[str, Any]:
    """Persist the same boundary on the text and trace before the first delta."""
    text.data = {**(text.data or {}), "kind": "final_answer"}
    thinking_ms = max(0, round((started_at - generation_started_at).total_seconds() * 1000))
    timestamp = started_at.isoformat()
    trace["final_answer_started_at"] = timestamp
    trace["thinking_duration_ms"] = thinking_ms
    return {
        "data": {"kind": "final_answer"},
        "final_part_id": text.id,
        "boundary_sequence": text.ordinal,
        "started_at": timestamp,
        "thinking_duration_ms": thinking_ms,
    }


def record_invocation_usage(
    billing: BillingService,
    quote: BillingQuote,
    provider: ModelProviderPort,
    usage: dict[str, Any],
    *,
    attempt: int,
    started_at: float,
) -> UsageEvent:
    """Settle one started invocation. Reservation release and write order belong to the caller."""
    return billing.record_usage(
        quote,
        input_tokens=int(usage.get("input_tokens") or 0),
        output_tokens=int(usage.get("output_tokens") or 0),
        cached_input_tokens=int(usage.get("cached_input_tokens") or 0),
        cache_creation_input_tokens=int(usage.get("cache_creation_input_tokens") or 0),
        reasoning_tokens=int(usage.get("reasoning_tokens") or 0),
        attempt=attempt,
        latency_ms=int((time.monotonic() - started_at) * 1000),
        remote_request_id=getattr(provider, "last_request_id", None),
        usage_reported=bool(usage),
        usage_units=usage,
    )
