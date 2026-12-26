from __future__ import annotations

from dataclasses import dataclass, field
import math
from typing import Protocol


@dataclass(frozen=True, slots=True)
class TranscriptionSegment:
    start: float
    end: float
    text: str


def _finite_time(value: object) -> float | None:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except OverflowError:
        return None
    return number if math.isfinite(number) else None


def normalize_transcription_segments(raw: object, duration_seconds: object = None) -> tuple[TranscriptionSegment, ...]:
    if not isinstance(raw, list) or len(raw) > 10_000:
        return ()
    duration = _finite_time(duration_seconds)
    if duration is not None and duration <= 0:
        duration = None
    segments: list[TranscriptionSegment] = []
    for row in raw:
        if not isinstance(row, dict):
            continue
        start = _finite_time(row.get("start"))
        end = _finite_time(row.get("end"))
        text = row.get("text")
        if start is None or end is None:
            continue
        if start < 0 or end <= start or (duration is not None and end > duration):
            continue
        if not isinstance(text, str) or not text.strip() or len(text) > 8_000:
            continue
        segments.append(TranscriptionSegment(start, end, text.strip()))
    return tuple(sorted(segments, key=lambda segment: (segment.start, segment.end)))


@dataclass(frozen=True, slots=True)
class TranscriptionResult:
    text: str
    language: str | None = None
    duration_seconds: float | None = None
    request_id: str | None = None
    usage: dict[str, int] = field(default_factory=dict)
    segments: tuple[TranscriptionSegment, ...] = ()
    billable_duration_seconds: float | None = None
    billable_requests: int | None = None


def transcription_billable_units(result: TranscriptionResult) -> dict:
    units = dict(result.usage or {})
    units["requests"] = result.billable_requests if result.billable_requests is not None else units.get("requests", 1)
    duration = result.billable_duration_seconds if result.billable_duration_seconds is not None else result.duration_seconds
    if duration is not None:
        units["seconds"] = str(duration)
    return units


def transcription_timeline_trace(result: TranscriptionResult) -> dict:
    supplied = getattr(result, "segments", ())
    if not isinstance(supplied, (tuple, list)) or len(supplied) > 10_000:
        return {}
    raw = [{"start": item.start, "end": item.end, "text": item.text} for item in supplied if isinstance(item, TranscriptionSegment)]
    segments = normalize_transcription_segments(raw, result.duration_seconds)
    if not segments:
        return {}
    return {"transcript_timeline": {"version": 1, "source": "provider", "segments": [
        {"start": item.start, "end": item.end, "text": item.text} for item in segments
    ]}}


class TranscriptionProviderPort(Protocol):
    provider_id: str
    model_id: str
    available: bool
    remote_capability: bool

    def transcribe(
        self,
        *,
        filename: str,
        mime_type: str,
        content: bytes,
        language: str | None = None,
    ) -> TranscriptionResult: ...
