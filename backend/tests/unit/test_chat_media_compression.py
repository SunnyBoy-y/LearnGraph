import base64
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from app.core.errors import AppError
from app.providers import media_preparation as media
from app.providers.ports.model import ProviderChatMessage
from app.providers.remote.media_input import av_transfer_limit, inline_media_budget
from app.services import chat


requires_ffmpeg = pytest.mark.skipif(not shutil.which('ffmpeg') or not shutil.which('ffprobe'), reason='FFmpeg required')


def provider(**kwargs):
    return SimpleNamespace(**dict(dict(provider_type='qwen', supports_video_input=True, supports_image_input=True,
                                      image_input_mode='native', base_url='https://dashscope.aliyuncs.com/compatible-mode/v1',
                                      capabilities={'supports_audio_input': True, 'supports_image_input': True},
                                      supports_structured_chat=True), **kwargs))


def test_gateway_limits_reserve_utf8_history_and_base64():
    p = provider()
    assert inline_media_budget(p, 36 << 20) == 14 << 20
    assert av_transfer_limit(p, 25 << 20) * 4 / 3 < 10_000_000
    p.base_url = 'https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
    assert inline_media_budget(p, 36 << 20) == 36 << 20
    assert av_transfer_limit(p, 25 << 20) == 7 << 20
    p.capabilities['max_request_bytes'] = 16000
    assert 10000 < inline_media_budget(p, 36 << 20, [ProviderChatMessage('user', '图' * 1000)]) < 11000
    assert inline_media_budget(p, 36 << 20, [ProviderChatMessage('user', '图' * 8000)]) == 0
    assert inline_media_budget(provider(provider_type='gemini_native', base_url='https://gemini.test'), 36 << 20) < 20_000_000


def test_incomplete_storage_or_missing_encoder_leaves_no_temporary_files(tmp_path, monkeypatch):
    monkeypatch.setattr(media.shutil, 'which', lambda _: None)
    for chunks, reason in [([b'x'], 'Incomplete'), ([b'xxx'], 'size changed'), ([b'xx'], 'unavailable')]:
        with pytest.raises(media.MediaPreparationError, match=reason):
            media.prepare_chat_media(chunks, expected_size=2, max_bytes=1000, video=True, cache_root=tmp_path)
        assert not list(tmp_path.iterdir())


@pytest.mark.parametrize('invalid', ['0/0', '1/0', 'N/A', None, '0/1', '-1/2'])
def test_bad_average_rate_uses_nominal_rate_if_available(invalid):
    assert media._frame_rate({'avg_frame_rate': invalid, 'r_frame_rate': '60/1'}) == 60
    assert media._frame_rate({'avg_frame_rate': invalid}) is None
    assert media._frame_rate({'avg_frame_rate': '24/1', 'r_frame_rate': '60/1'}) == 24


@pytest.mark.parametrize('duration', [None, 'N/A', 'NaN', 'inf', '0', '-1', '86401'])
def test_unknown_or_unbounded_duration_never_returns_a_partial_clip(tmp_path, monkeypatch, duration):
    monkeypatch.setattr(media.shutil, 'which', lambda _: 'ffmpeg')
    monkeypatch.setattr(media, 'probe', lambda _: {'format': {'duration': duration}, 'streams': [{'codec_type': 'video'}]})
    with pytest.raises(media.MediaPreparationError, match='duration'):
        media.prepare_chat_media([b'x'], expected_size=1, max_bytes=1024, video=True, cache_root=tmp_path)
    assert not list(tmp_path.iterdir())


def generate(path, *, video, audio):
    command = [shutil.which('ffmpeg'), '-nostdin', '-v', 'error', '-y']
    if video:
        command += ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30']
    if audio:
        command += ['-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=48000']
    if video:
        command += ['-c:v', 'mpeg4', '-q:v', '2']
    if audio:
        command += ['-ac', '2', '-c:a', 'pcm_s16le']
    subprocess.run([*command, '-t', '3', str(path)], check=True)
    return path.read_bytes()


@requires_ffmpeg
@pytest.mark.parametrize('video,audio', [(True, False), (True, True), (False, True)])
def test_full_duration_and_real_variable_rate_copy(tmp_path, monkeypatch, video, audio):
    path = tmp_path / ('clip.mkv' if video else 'clip.wav')
    original = generate(path, video=video, audio=audio)
    root = tmp_path / 'jobs'
    commands = []
    real_run = media._run

    def record(argv, **options):
        commands.append(argv)
        return real_run(argv, **options)

    monkeypatch.setattr(media, '_run', record)
    maximum = 140000 if video else 29000
    data = media.prepare_chat_media([original[:127], original[127:]], expected_size=len(original),
                                    max_bytes=maximum, video=video, cache_root=root)
    assert 0 < len(data) <= maximum < len(original)
    assert path.read_bytes() == original and not list(root.iterdir())
    copy = tmp_path / ('copy.mp4' if video else 'copy.mp3')
    copy.write_bytes(data)
    info = media.probe(copy)
    assert abs(float(info['format']['duration']) - 3) < .15
    assert {s['codec_name'] for s in info['streams']} == ({'h264'} if video else set()) | (
        {'aac' if video else 'mp3'} if audio else set())
    if video:
        assert [c[c.index('-pass') + 1] for c in commands if '-pass' in c][:2] == ['1', '2']
        assert all('-minrate' not in c and '-t' not in c for c in commands)
    with pytest.raises(media.MediaPreparationError):
        media.prepare_chat_media([original], expected_size=len(original), max_bytes=128, video=video, cache_root=root)
    assert not list(root.iterdir())


def service_for(tmp_path, monkeypatch, data):
    service = chat.ChatService.__new__(chat.ChatService)
    service.workspace_id = 'ws'
    service.db = None
    service.model_provider = provider()
    service.vision_provider = None
    service.settings = SimpleNamespace(storage_root=tmp_path, max_upload_bytes=512 << 20, sandbox_disk_bytes=2 << 30)
    storage = SimpleNamespace(iter_bytes=lambda key: iter([data[key]]))
    monkeypatch.setattr(chat, 'get_settings', lambda: service.settings)
    monkeypatch.setattr(chat, 'object_storage_provider', lambda *_: storage)
    monkeypatch.setattr(service, '_asr_available', lambda: False)
    return service


def attachment(name, mime, size):
    return SimpleNamespace(id=name, original_name=name, size_bytes=size, object_key=name, mime_type=mime,
                           storage_status='stored')


@requires_ffmpeg
@pytest.mark.parametrize('agent_mode', [False, True])
def test_real_mixed_media_turn_uses_budget_not_old_rejection(tmp_path, monkeypatch, agent_mode):
    video = generate(tmp_path / 'video.mkv', video=True, audio=True)
    audio = generate(tmp_path / 'audio.wav', video=False, audio=True)
    service = service_for(tmp_path, monkeypatch, {'v.mkv': video, 'a.wav': audio})
    service._active_agent_mode_enabled = agent_mode
    files = [attachment('v.mkv', 'video/x-matroska', len(video)), attachment('a.wav', 'audio/wav', len(audio))]
    service._validate_video_input_path([attachment('big.mp4', 'video/mp4', 512 << 20)], agent_mode=agent_mode)
    monkeypatch.setattr(chat, 'MULTIMODAL_AUDIO_MAX_BYTES', 40000)
    monkeypatch.setattr(chat, 'MULTIMODAL_VIDEO_MAX_BYTES', 135000)
    monkeypatch.setattr(chat, 'MULTIMODAL_TOTAL_INLINE_ENCODED_MAX_BYTES', 230000)
    assert not service._ensure_non_agent_attachments_ready(files)
    msgs, trace = service._with_media_inputs([ProviderChatMessage('user', 'test')], files)
    sound, movie = msgs[-1].content_parts
    assert sound['input_audio']['format'] == 'mp3'
    assert movie['video_url'].startswith('data:video/mp4;base64,')
    assert len(sound['input_audio']['data']) + len(movie['video_url']) <= 230000
    assert trace['video_input_mode'] == trace['audio_input_mode'] == 'native'
    assert len(base64.b64decode(movie['video_url'].partition(',')[2])) <= 135000
    assert not list((tmp_path / '.chat-transcodes').iterdir())


@requires_ffmpeg
def test_broken_media_does_not_silently_become_a_text_only_request(tmp_path, monkeypatch):
    service = service_for(tmp_path, monkeypatch, {'a.flac': b'broken'})
    files = [attachment('a.flac', 'audio/flac', 6)]
    with pytest.raises(AppError) as error:
        service._with_media_inputs([ProviderChatMessage('user', 'test')], files)
    assert error.value.code == 'media_preparation_failed'
    assert not list((tmp_path / '.chat-transcodes').iterdir())
    monkeypatch.setattr(service, '_asr_available', lambda: True)
    monkeypatch.setattr(service, '_ensure_non_agent_attachments_ready',
                        lambda files, force_transcript: [(files[0], SimpleNamespace(id='t', transcript='verified text'))])
    monkeypatch.setattr(service, '_document_context_char_budget', lambda: 1000)
    msgs, trace = service._with_media_inputs([ProviderChatMessage('user', 'test')], files)
    assert 'verified text' in msgs[-1].content and trace['audio_input_mode'] == 'transcript'
