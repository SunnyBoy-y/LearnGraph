from unittest.mock import AsyncMock, Mock

import pytest

pytest.importorskip("pipecat")
from pipecat.frames.frames import InterruptionFrame, LLMFullResponseEndFrame, LLMFullResponseStartFrame, LLMTextFrame, StartFrame
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

from app.voice.embedded_browser_tts import BrowserTTSService
from app.voice.tts_engine import parse_voice_tts_engine
from app.core.errors import AppError


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def adapter(monkeypatch):
    journal = Mock()
    journal.current_turn_id.return_value = "turn-a"
    journal.foreground_busy.return_value = False
    journal.reserve_sentence_seq.side_effect = iter(range(1, 20))
    for name in ("sentence_queued", "sentence_ended", "playback_started", "playback_ended", "tts_failed", "notice"):
        setattr(journal, name, AsyncMock())
    generation = [0]
    service = BrowserTTSService(journal=journal, generation_source=lambda: generation[0])
    service.push_frame = AsyncMock()
    service.on_playback_ended = AsyncMock()
    monkeypatch.setattr(FrameProcessor, "process_frame", AsyncMock())
    return service, journal, generation


async def frames(service, *items):
    for frame in items:
        await service.process_frame(frame, FrameDirection.DOWNSTREAM)


def issued(service):
    return [data for call in service.push_frame.await_args_list if isinstance(data := getattr(call.args[0], "data", None), dict)]


def receipt(seq, phase, *, generation=0, turn="turn-a"):
    return {"turn_id": turn, "generation_id": generation, "sentence_seq": seq, "phase": phase, "duration_ms": 23}


@pytest.mark.anyio
async def test_streams_before_model_end_but_journals_only_real_playback(adapter):
    service, journal, _ = adapter
    await frames(service, StartFrame(), LLMFullResponseStartFrame(), LLMTextFrame("你好。"), LLMTextFrame("还有一段"))
    assert [packet["text"] for packet in issued(service)] == ["你好。"]
    journal.sentence_queued.assert_not_awaited()
    await frames(service, LLMFullResponseEndFrame())
    assert [packet["text"] for packet in issued(service)] == ["你好。", "还有一段"]
    await service.receipt(receipt(2, "started"))
    await service.receipt(receipt(1, "ended"))
    journal.sentence_queued.assert_not_awaited()
    await service.receipt(receipt(1, "started"))
    await service.receipt(receipt(1, "started"))
    await service.receipt(receipt(1, "ended"))
    assert journal.sentence_queued.await_count == 1
    journal.playback_ended.assert_not_awaited()
    await service.receipt(receipt(2, "started"))
    await service.receipt(receipt(2, "ended"))
    assert journal.sentence_ended.await_count == 2
    journal.playback_ended.assert_awaited_once_with()
    service.on_playback_ended.assert_awaited_once_with(interrupted=False)


@pytest.mark.anyio
async def test_interruption_cancels_and_rejects_old_receipts(adapter):
    service, journal, generation = adapter
    await frames(service, LLMFullResponseStartFrame(), LLMTextFrame("第一句。第二句。"))
    await service.receipt(receipt(1, "started"))
    generation[0] = 1
    await frames(service, InterruptionFrame())
    assert issued(service)[-1]["action"] == "cancel"
    assert issued(service)[-1]["generation_id"] == 0
    await service.receipt(receipt(1, "ended"))
    await service.receipt(receipt(2, "started"))
    journal.sentence_ended.assert_not_awaited()
    assert journal.sentence_queued.await_count == 1


@pytest.mark.anyio
async def test_browser_error_does_not_mark_unsaid_text_as_played(adapter):
    service, journal, _ = adapter
    await frames(service, LLMFullResponseStartFrame(), LLMTextFrame("你好。"), LLMFullResponseEndFrame())
    await service.receipt(receipt(1, "failed"))
    journal.sentence_queued.assert_not_awaited()
    journal.tts_failed.assert_awaited_once_with("turn-a")
    assert issued(service)[-1]["action"] == "cancel"


def test_engine_names_are_allowlisted():
    assert parse_voice_tts_engine(None) == "volcengine"
    assert parse_voice_tts_engine("browser-native") == "browser-native"
    assert parse_voice_tts_engine("browser-kokoro") == "browser-kokoro"
    with pytest.raises(AppError):
        parse_voice_tts_engine({"provider": "unsupported"})


@pytest.mark.anyio
async def test_foreground_busy_ends_segment_without_finalizing_turn(adapter):
    service, journal, _ = adapter
    journal.foreground_busy.return_value = True
    await frames(service, LLMFullResponseStartFrame(), LLMTextFrame("好的，我查一下。"), LLMFullResponseEndFrame())
    await service.receipt(receipt(1, "started"))
    await service.receipt(receipt(1, "ended"))
    journal.playback_ended.assert_awaited_once_with(turn_final=False)
    service.on_playback_ended.assert_not_awaited()


def test_long_sentence_chunks_at_punctuation_or_space():
    text = ("这是一段比较长的解释，" * 18) + "结尾说明。"
    chunks = BrowserTTSService._chunk_text(text, limit=180)
    assert len(chunks) >= 2
    assert all(len(chunk) <= 180 for chunk in chunks)
    assert "".join(chunks) == text
    assert chunks[0].endswith("，")


@pytest.mark.anyio
async def test_rtvi_client_message_envelope_routes_browser_tts_receipt(adapter):
    from pipecat.processors.frameworks.rtvi import RTVIProcessor
    from pipecat.processors.frameworks.rtvi.frames import RTVIClientMessageFrame
    from pipecat.processors.frameworks.rtvi.models import Message as RTVIMessage
    from app.voice.embedded_browser_tts import BROWSER_TTS_RECEIPT

    service, journal, _ = adapter
    await frames(service, LLMFullResponseStartFrame(), LLMTextFrame("你好。"), LLMFullResponseEndFrame())

    rtvi = RTVIProcessor()
    rtvi.push_frame = AsyncMock()
    rtvi._send_error_response = AsyncMock()

    # Raw custom type without client-message wrapper is rejected by Pipecat RTVI.
    await rtvi._handle_message(RTVIMessage.model_validate({
        "label": "rtvi-ai",
        "id": "bad-1",
        "type": BROWSER_TTS_RECEIPT,
        "data": receipt(1, "started"),
    }))
    assert rtvi._send_error_response.await_count == 1

    # Standard RTVI client-message envelope unwraps to RTVIClientMessageFrame(type=t, data=d).
    rtvi._send_error_response.reset_mock()
    await rtvi._handle_message(RTVIMessage.model_validate({
        "label": "rtvi-ai",
        "id": "rcpt-1",
        "type": "client-message",
        "data": {"t": BROWSER_TTS_RECEIPT, "d": receipt(1, "started")},
    }))
    assert rtvi._send_error_response.await_count == 0
    pushed = [call.args[0] for call in rtvi.push_frame.await_args_list if isinstance(call.args[0], RTVIClientMessageFrame)]
    assert len(pushed) == 1
    assert pushed[0].type == BROWSER_TTS_RECEIPT
    await service.receipt(pushed[0].data)
    assert journal.sentence_queued.await_count == 1
    assert journal.playback_started.await_count == 1
