from __future__ import annotations

import httpx
import pytest
import time
from types import SimpleNamespace
from unittest.mock import Mock

from app.providers.ports.transcription import TranscriptionResult, TranscriptionSegment, normalize_transcription_segments, transcription_timeline_trace

from app.providers.remote.transcription import OpenAICompatibleTranscriptionProvider


def test_verbose_transcription_preserves_provider_segments_without_changing_request():
    def respond(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/audio/transcriptions"
        assert b"verbose_json" in request.read()
        return httpx.Response(200, json={
            "text": "The library opens at nine.", "language": "en", "duration": 5,
            "segments": [{"start": 0.5, "end": 2.2, "text": "The library opens at nine."}],
        }, headers={"x-request-id": "fixture-request"})

    provider = OpenAICompatibleTranscriptionProvider(
        provider_id="fixture-provider", model_id="whisper-fixture",
        base_url="https://asr.example.test/v1", api_key="test-only",
        transport=httpx.MockTransport(respond),
    )
    result = provider.transcribe(filename="lesson.wav", mime_type="audio/wav", content=b"fixture")
    assert result.text == "The library opens at nine."
    assert result.duration_seconds == 5
    assert result.request_id == "fixture-request"
    segments = getattr(result, "segments", ())
    assert len(segments) == 1
    assert segments[0].start == 0.5
    assert segments[0].end == 2.2
    assert segments[0].text == result.text


def test_text_only_transcription_stays_supported():
    provider = OpenAICompatibleTranscriptionProvider(
        provider_id="fixture-provider", model_id="text-only-fixture",
        base_url="https://asr.example.test/v1", api_key="test-only",
        transport=httpx.MockTransport(lambda _: httpx.Response(200, json={"text": "Plain transcript."})),
    )
    result = provider.transcribe(filename="lesson.wav", mime_type="audio/wav", content=b"fixture")
    assert result.text == "Plain transcript."
    assert getattr(result, "segments", ()) == ()


@pytest.mark.parametrize("row", [
    None, {}, {"start": -1, "end": 2, "text": "bad"},
    {"start": 2, "end": 2, "text": "bad"},
    {"start": True, "end": 2, "text": "bad"},
    {"start": "1", "end": 2, "text": "bad"},
    {"start": float("nan"), "end": 2, "text": "bad"},
    {"start": 0, "end": float("inf"), "text": "bad"},
    {"start": 0, "end": 2, "text": "  "},
    {"start": 0, "end": 2, "text": 42},
    {"start": 0, "end": 99, "text": "past the source duration"},
    {"start": 10**400, "end": 10**401, "text": "overflowing optional timing"},
])
def test_invalid_provider_rows_do_not_create_timestamps(row):
    assert normalize_transcription_segments([row], 5) == ()


def test_timings_are_sorted_not_invented_merged_or_stretched():
    raw = [{"start": 2, "end": 3, "text": "Later."}, {"start": 0.5, "end": 0.7, "text": " Yes. "}]
    result = normalize_transcription_segments(raw, 5)
    assert result == (TranscriptionSegment(0.5, 0.7, "Yes."), TranscriptionSegment(2, 3, "Later."))
    assert raw[1]["text"] == " Yes. "
    assert transcription_timeline_trace(TranscriptionResult("Plain transcript.")) == {}
    assert normalize_transcription_segments({"start": 0, "end": 1, "text": "not a list"}) == ()


def test_async_persistence_retains_existing_trace_and_optional_timeline():
    from app.services.files import FileService

    service = FileService.__new__(FileService)
    service.db = SimpleNamespace(flush=Mock(), commit=Mock())
    service.actor_id = "fixture-user"
    service.audit = SimpleNamespace(record=Mock())
    transcription = SimpleNamespace(id="fixture-transcription", file_id="fixture-file", provider_trace={"billing_snapshot": {"keep": True}})
    provider = SimpleNamespace(provider_id="fixture-provider")
    billing = SimpleNamespace(record_usage=Mock(return_value=SimpleNamespace(id="usage-event")))
    result = TranscriptionResult("Timed transcript.", duration_seconds=5, segments=(TranscriptionSegment(0.5, 2.2, "Timed transcript."),))
    service._finalize_async_transcription(transcription, provider, billing, object(), result, time.monotonic(), "fixture-task")
    assert transcription.status == "completed"
    assert transcription.transcript == result.text
    assert transcription.provider_trace["billing_snapshot"] == {"keep": True}
    assert transcription.provider_trace["usage_event_id"] == "usage-event"
    assert transcription.provider_trace["transcript_timeline"]["segments"] == [{"start": 0.5, "end": 2.2, "text": "Timed transcript."}]
