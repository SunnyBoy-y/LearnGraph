import io
import math
from pathlib import Path
import shutil
import struct
import subprocess
import wave

import httpx
import pytest

from app.providers.media_preparation import MediaLimits, prepare_audio, prepare_video, probe
from app.providers.remote.transcription import OpenAICompatibleTranscriptionProvider

pytestmark = pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="FFmpeg required")


def audio_fixture(seconds=3):
    pcm = b"".join(struct.pack("<hh", int(12000 * math.sin(i * .13)), int(9000 * math.sin(i * .17)))
                   for i in range(16000 * seconds))
    stream = io.BytesIO()
    with wave.open(stream, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(pcm)
    return stream.getvalue(), pcm


def decode_pcm(path):
    return subprocess.run([shutil.which("ffmpeg"), "-v", "error", "-i", str(path),
                           "-f", "s16le", "-c:a", "pcm_s16le", "-"],
                          check=True, capture_output=True).stdout


def test_audio_lossless_segments_preserve_every_sample_channel_and_rate(tmp_path):
    original, pcm = audio_fixture()
    with prepare_audio(original, "lecture.wav", "audio/wav", MediaLimits(18000), cache_root=tmp_path) as parts:
        assert len(parts) > 1
        decoded = []
        for part in parts:
            assert part.path.stat().st_size <= 18000
            stream = next(s for s in probe(part.path)["streams"] if s["codec_type"] == "audio")
            assert stream["channels"] == 2
            assert int(stream["sample_rate"]) == 16000
            decoded.append(decode_pcm(part.path))
        assert b"".join(decoded) == pcm
    assert not list(tmp_path.iterdir())


def test_transcription_automatically_submits_only_fitting_parts(tmp_path):
    original, _ = audio_fixture()
    requests = []
    def respond(request):
        requests.append(request)
        return httpx.Response(200, json={"text": "section " + str(len(requests)), "duration": .5})
    provider = OpenAICompatibleTranscriptionProvider(provider_id="p", model_id="whisper-1",
        base_url="https://asr.test/v1", api_key="test-key", transport=httpx.MockTransport(respond),
        max_audio_bytes=18000, media_cache_root=tmp_path)
    result = provider.transcribe(filename="lecture.wav", mime_type="audio/wav", content=original)
    assert len(requests) > 1
    assert all(len(r.content) < 19000 for r in requests)
    assert len(result.segments) == len(requests)
    assert all(a.end <= b.end for a, b in zip(result.segments, result.segments[1:]))
    assert "section 1" in result.text


def test_qwen_asr_uses_chat_transport_for_compatible_gateways():
    calls = []
    def respond(request):
        import json
        calls.append((request.url.path, json.loads(request.content)))
        return httpx.Response(200, json={"choices": [{"message": {"content": "recognized"}}]})
    provider = OpenAICompatibleTranscriptionProvider(provider_id="p", model_id="qwen3-asr-flash",
        base_url="https://gateway.test/v1", api_key="test-key", transport=httpx.MockTransport(respond))
    assert provider.transcribe(filename="short.wav", mime_type="audio/wav", content=b"audio", language="zh-CN").text == "recognized"
    assert calls[0][0] == "/v1/chat/completions"
    assert [m["role"] for m in calls[0][1]["messages"]] == ["user"]
    assert calls[0][1]["asr_options"]["language"] == "zh"


def test_failed_later_segment_resumes_without_retranscribing_or_rebilling_prior_segments(tmp_path, monkeypatch):
    import hashlib
    from app.providers.ports.transcription import TranscriptionResult, transcription_billable_units
    from app.providers.remote.transcription import TranscriptionProviderError
    original, _ = audio_fixture()
    provider = OpenAICompatibleTranscriptionProvider(provider_id="p", model_id="whisper-1",
        base_url="https://asr.test/v1", api_key="test", max_audio_bytes=18000, media_cache_root=tmp_path)
    calls = []
    def one(**kwargs):
        calls.append(hashlib.sha256(kwargs["content"]).hexdigest())
        if len(calls) == 2:
            raise TranscriptionProviderError("temporary upstream failure", status_code=503)
        return TranscriptionResult(text="recognized segment", duration_seconds=.2, usage={"input_tokens": 10})
    monkeypatch.setattr(provider, "_transcribe_one", one)
    with pytest.raises(TranscriptionProviderError) as error:
        provider.transcribe(filename="lecture.wav", mime_type="audio/wav", content=original)
    assert error.value.partial_result.billable_requests == 1
    result = provider.transcribe(filename="lecture.wav", mime_type="audio/wav", content=original)
    assert calls.count(calls[0]) == 1
    assert len(calls) == result.billable_requests + 2
    assert transcription_billable_units(result)["requests"] == result.billable_requests
    assert result.usage["input_tokens"] == result.billable_requests * 10
    assert not list(tmp_path.glob("asr-*"))


def test_video_vbr_fits_limit_and_preserves_duration_and_audio(tmp_path):
    source = tmp_path / "source.mp4"
    subprocess.run([shutil.which("ffmpeg"), "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i",
                    "testsrc2=size=320x240:rate=24", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
                    "-t", "3", "-c:v", "mpeg4", "-q:v", "2", "-c:a", "aac", str(source)], check=True)
    original = source.read_bytes()
    def audio_packets(path):
        return subprocess.run([shutil.which("ffmpeg"), "-v", "error", "-i", str(path),
                               "-map", "0:a:0", "-c:a", "copy", "-f", "adts", "-"],
                              check=True, capture_output=True).stdout
    with prepare_video(original, source.name, "video/mp4", 100000, cache_root=tmp_path / "cache") as (content, mime):
        assert len(content) <= 100000 < len(original)
        assert mime == "video/mp4"
        output = tmp_path / "result.mp4"
        output.write_bytes(content)
        assert abs(float(probe(output)["format"]["duration"]) - 3) < .15
        assert audio_packets(source) == audio_packets(output)
    assert source.read_bytes() == original
