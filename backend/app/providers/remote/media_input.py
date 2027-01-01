"""Resolve declared model modalities against the selected request transport."""
from __future__ import annotations

import base64
import logging
import re
from contextlib import contextmanager, nullcontext
from dataclasses import replace
from urllib.parse import urlsplit

import httpx

from app.providers.remote.openai import ProviderResponseError
from app.providers.qwen_catalog import is_dashscope_api_base_url, is_dashscope_origin
from app.providers.request_budget import json_request_size, request_byte_limit

logger = logging.getLogger(__name__)
_AUDIO_MIME = {"mp3": "audio/mpeg", "wav": "audio/wav", "m4a": "audio/mp4",
               "ogg": "audio/ogg", "webm": "audio/webm"}
_RESPONSES = {"openai_responses", "openai_responses_vision"}
HOSTED_VIDEO_FORMATS = {"video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm"}


def inline_media_budget(provider, ceiling: int, messages=()) -> int:
    """Reserve history, tools and envelope space before allocating base64 parts."""
    limit = request_byte_limit(getattr(provider, 'capabilities', None))
    if is_dashscope_api_base_url(getattr(provider, 'base_url', None)):
        limit = min(limit or 16 * 1024**2, 16 * 1024**2)
    elif getattr(provider, 'provider_type', None) == 'gemini_native':
        limit = min(limit or 20_000_000, 20_000_000)
    if not limit:
        return ceiling
    history = sum(json_request_size([m.content, m.reasoning_content, m.tool_calls, m.response_items, m.content_parts])
                  for m in messages)
    return max(0, min(ceiling, limit - min(2 * 1024**2, limit // 8) - history))


def av_transfer_limit(provider, ceiling: int) -> int:
    # DashScope's inline audio/video string must be below 10 MB, even on a larger gateway.
    return min(ceiling, 7 * 1024**2) if is_dashscope_origin(getattr(provider, 'base_url', None)) else ceiling


def _official(provider) -> bool:
    url = urlsplit(provider.base_url)
    return url.scheme == "https" and url.hostname == "api.openai.com"


def video_transport(provider) -> str | None:
    if not getattr(provider, "supports_video_input", False):
        return None
    protocol = getattr(provider, "provider_type", None)
    if protocol in _RESPONSES:
        if _official(provider):
            return "hosted"
        # Model Studio Responses accepts selected public URLs, not local data: video.
        return None
    if protocol in {"qwen", "dashscope_native", "openai_compatible_chat", "openai_compatible_vision", "gemini_native"}:
        return None if _official(provider) else "direct"
    return None


def audio_transport(provider) -> str | None:
    if not (getattr(provider, "capabilities", None) or {}).get("supports_audio_input"):
        return None
    protocol = getattr(provider, "provider_type", None)
    if protocol in {"openai_compatible_chat", "qwen", "dashscope_native", "gemini_native"} or (protocol in _RESPONSES and _official(provider)):
        return "input_audio"
    return None


def native_audio_format(provider, filename: str, mime_type: str) -> str | None:
    if not audio_transport(provider):
        return None
    mime = (mime_type or "").partition(";")[0].lower().strip()
    fmt = next((key for key, value in _AUDIO_MIME.items() if value == mime), None)
    fmt = fmt or filename.rsplit(".", 1)[-1].lower()
    if fmt in {"mp3", "wav"} or (provider.provider_type in _RESPONSES | {"gemini_native"} and fmt in _AUDIO_MIME):
        return fmt
    return None


def audio_data_url(part: dict) -> str:
    audio = part.get("input_audio") or {}
    if not isinstance(audio, dict) or audio.get("format") not in _AUDIO_MIME:
        raise ProviderResponseError("Unsupported native audio format")
    data = audio.get("data")
    if not isinstance(data, str) or not data or data.startswith("data:"):
        raise ProviderResponseError("Native audio requires base64 input")
    return f"data:{_AUDIO_MIME[audio['format']]};base64,{data}"


def _upload_video(client, base_url, part):
    header, _, encoded = part.get("video_url", "").partition(",")
    mime = header.removeprefix("data:").removesuffix(";base64")
    extension = HOSTED_VIDEO_FORMATS.get(mime)
    if not extension or not encoded or header != f"data:{mime};base64":
        raise ProviderResponseError("Video tool requires an MP4, MOV or WebM file")
    try:
        content = base64.b64decode(encoded, validate=True)
    except ValueError as exc:
        raise ProviderResponseError("Invalid video encoding") from exc
    response = client.post(
        f"{base_url}/files", headers={"Accept": "application/json"},
        data={"purpose": "user_data", "expires_after[anchor]": "created_at", "expires_after[seconds]": "3600"},
        files={"file": (f"video.{extension}", content, mime)},
    )
    if not response.is_success:
        raise ProviderResponseError(f"Video upload failed (HTTP {response.status_code})")
    try:
        result = response.json()
    except ValueError as exc:
        raise ProviderResponseError("Invalid video upload response") from exc
    file_id = result.get("id") if isinstance(result, dict) else None
    if not isinstance(file_id, str) or not re.fullmatch(r"file[-_][A-Za-z0-9_-]+", file_id):
        raise ProviderResponseError("Video upload did not return a file ID")
    return file_id


@contextmanager
def video_turn(provider):
    """Share temporary file IDs across tool rounds on a turn-local adapter."""
    if video_transport(provider) != "hosted":
        yield
        return
    uploaded: dict[str, str] = {}
    provider._turn_video_files = uploaded
    try:
        yield
    finally:
        provider._turn_video_files = None
        for file_id in set(uploaded.values()):
            try:
                with provider._client() as client:
                    client.delete(f"{provider.base_url}/files/{file_id}", timeout=5).raise_for_status()
            except httpx.HTTPError:
                logger.warning("Temporary video cleanup deferred to file expiry")


@contextmanager
def hosted_videos(provider, messages):
    """Standalone requests own their files, chat tool rounds share a turn."""
    if video_transport(provider) != "hosted" or not any(
        part.get("type") == "input_video" for message in messages for part in message.content_parts
    ):
        yield messages
        return
    prepared = []
    scope = video_turn(provider) if getattr(provider, "_turn_video_files", None) is None else nullcontext()
    with scope, provider._client() as client:
        uploaded = provider._turn_video_files
        for message in messages:
            parts = []
            for part in message.content_parts:
                if part.get("type") != "input_video":
                    parts.append(part)
                    continue
                url = part.get("video_url")
                if not isinstance(url, str):
                    raise ProviderResponseError("Missing video URL")
                if url not in uploaded:
                    uploaded[url] = _upload_video(client, provider.base_url, part)
                parts.append({"type": "input_video_reference", "execution": "server", "file_id": uploaded[url]})
            prepared.append(replace(message, content_parts=parts))
        yield prepared
