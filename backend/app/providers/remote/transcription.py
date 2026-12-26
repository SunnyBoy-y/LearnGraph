from __future__ import annotations

import base64
from dataclasses import asdict
import hashlib
import json
from pathlib import Path
import re
import time
import uuid
from urllib.parse import urlsplit

import httpx

from app.providers.ports.transcription import TranscriptionResult, TranscriptionSegment, normalize_transcription_segments

# DashScope 录音文件识别（异步提交 + 轮询）只对这批模型开放。qwen3-asr-flash
# 系列是同步通道（compatible-mode input_audio），不进异步任务。
ASYNC_TRANSCRIPTION_MODELS: frozenset[str] = frozenset(
    {"paraformer-v2", "sensevoice-v1"}
)


def is_async_transcription_model(model_id: str | None) -> bool:
    return (model_id or "").strip().casefold() in ASYNC_TRANSCRIPTION_MODELS


class TranscriptionProviderError(RuntimeError):
    def __init__(self, message, *, status_code=None, request_id=None, error_code=None):
        super().__init__(message)
        self.status_code = status_code
        self.request_id = request_id
        self.error_code = error_code


def _response_error(response):
    code = None
    detail = ""
    try:
        body = response.json()
        error = body.get("error", body) if isinstance(body, dict) else {}
        if isinstance(error, dict):
            code = error.get("code") or error.get("type")
            detail = str(error.get("message") or "")[:500]
    except ValueError:
        pass
    detail = re.sub(r"(?i)bearer\s+\S+|sk-[A-Za-z0-9_-]+", "[redacted]", detail)
    return TranscriptionProviderError(
        f"The transcription provider returned HTTP {response.status_code}" + (": " + detail if detail else ""),
        status_code=response.status_code, request_id=response.headers.get("x-request-id"), error_code=code)


def is_dashscope_origin(base_url: str | None) -> bool:
    """Whether ``base_url`` addresses a DashScope (aliyuncs.com) origin.

    Self-contained so ``remote/transcription.py`` does not import the catalog:
    the public ``dashscope*.aliyuncs.com`` gateways and the private
    ``*.maas.aliyuncs.com`` tenants are both DashScope-flavoured (realtime WS at
    ``/api-ws/v1/inference``, native async at ``/api/v1/services/asr/*``).
    """

    if not base_url:
        return False
    try:
        parsed = urlsplit(base_url.strip())
    except ValueError:
        return False
    host = (parsed.hostname or "").casefold()
    if parsed.scheme.casefold() != "https" or not host:
        return False
    if parsed.username is not None or parsed.password is not None:
        return False
    if host.endswith(".maas.aliyuncs.com"):
        return True
    label, _, domain = host.partition(".")
    return domain == "aliyuncs.com" and (
        label == "dashscope" or label.startswith("dashscope-")
    )


class OpenAICompatibleTranscriptionProvider:
    available = True
    remote_capability = True

    def __init__(
        self,
        *,
        provider_id: str,
        model_id: str,
        base_url: str,
        api_key: str,
        timeout_seconds: float = 180.0,
        transport: httpx.BaseTransport | None = None,
        media_cache_root=None,
        max_audio_bytes: int | None = None,
        max_audio_seconds: float | None = None,
    ) -> None:
        self.provider_id = provider_id
        self.model_id = model_id
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.timeout_seconds = timeout_seconds
        self.transport = transport
        self.media_cache_root = media_cache_root
        self.max_audio_bytes = int(max_audio_bytes) if max_audio_bytes else None
        self.max_audio_seconds = float(max_audio_seconds) if max_audio_seconds else None

    def transcribe(self, *, filename: str, mime_type: str, content: bytes,
                   language: str | None = None, allow_empty: bool = False) -> TranscriptionResult:
        from app.providers.media_preparation import MediaLimits, MediaPreparationError, prepare_audio
        qwen_asr = self.model_id.casefold().startswith("qwen3-asr-flash")
        # Qwen's 10 MB limit applies AFTER Base64 encoding, not to the file.
        qwen_raw_limit = (10_000_000 - 4096) * 3 // 4
        limits = MediaLimits(self.max_audio_bytes or (qwen_raw_limit if qwen_asr else 25_000_000),
                             self.max_audio_seconds or (300 if qwen_asr else None))
        results = []
        fresh = []
        cache_files = []
        cache = None
        if self.media_cache_root:
            scope = hashlib.sha256(json.dumps([self.provider_id, self.model_id, self.base_url, language,
                hashlib.sha256(content).hexdigest(), limits.max_bytes, limits.max_seconds], sort_keys=True).encode()).hexdigest()
            cache = Path(self.media_cache_root) / ("asr-" + scope)
            try:
                cache.mkdir(parents=True, exist_ok=True)
            except OSError:
                cache = None
        try:
            with prepare_audio(content, filename, mime_type, limits, cache_root=self.media_cache_root) as parts:
                for index, part in enumerate(parts):
                    part_content = part.read()
                    part_digest = hashlib.sha256(part_content).hexdigest()[:16]
                    checkpoint = cache / (str(index) + "-" + part_digest + ".json") if cache else None
                    result = None
                    if checkpoint:
                        try:
                            if time.time() - checkpoint.stat().st_mtime >= 86400:
                                raise ValueError("Expired transcript checkpoint")
                            saved = json.loads(checkpoint.read_text(encoding="utf-8"))
                            if not isinstance(saved.get("text"), str):
                                raise ValueError("Invalid transcript checkpoint")
                            result = TranscriptionResult(text=saved["text"], language=saved.get("language"),
                                duration_seconds=saved.get("duration_seconds"), request_id=saved.get("request_id"),
                                segments=normalize_transcription_segments(saved.get("segments"), saved.get("duration_seconds")))
                        except (OSError, ValueError, KeyError, TypeError):
                            result = None
                    if result is None:
                        result = self._transcribe_one(filename=part.filename, mime_type=part.mime_type,
                                                      content=part_content, language=language, allow_empty=allow_empty)
                        fresh.append((part, result))
                        if checkpoint:
                            try:
                                temporary = checkpoint.with_suffix("." + uuid.uuid4().hex + ".tmp")
                                temporary.write_text(json.dumps(asdict(result), ensure_ascii=False), encoding="utf-8")
                                temporary.replace(checkpoint)
                            except OSError:
                                pass  # A cache must not discard a completed ASR request.
                    if checkpoint:
                        cache_files.append(checkpoint)
                    results.append((part, result))
        except MediaPreparationError as exc:
            raise TranscriptionProviderError(str(exc)) from exc
        except TranscriptionProviderError as exc:
            partial_usage = {}
            for _, result in fresh:
                for key, value in result.usage.items():
                    if isinstance(value, int):
                        partial_usage[key] = partial_usage.get(key, 0) + value
            seconds = sum(result.duration_seconds or part.duration or 0 for part, result in fresh)
            exc.partial_result = TranscriptionResult(text="", usage=partial_usage,
                billable_duration_seconds=seconds, billable_requests=len(fresh))
            raise
        for checkpoint in cache_files:
            try:
                checkpoint.unlink(missing_ok=True)
            except OSError:
                pass
        if cache:
            try:
                cache.rmdir()
            except OSError:
                pass
        if len(results) == 1 and len(fresh) == 1:
            return results[0][1]
        usage = {}
        segments = []
        for part, result in results:
            for key, value in result.usage.items():
                if isinstance(value, int):
                    usage[key] = usage.get(key, 0) + value
            if result.segments:
                segments.extend(TranscriptionSegment(s.start + part.start, s.end + part.start, s.text)
                                for s in result.segments)
            elif result.text and part.duration:
                segments.append(TranscriptionSegment(part.start, part.start + part.duration, result.text))
        last_part, last_result = results[-1]
        return TranscriptionResult(text="\n".join(result.text for _, result in results), language=language or results[0][1].language,
                                   duration_seconds=last_part.start + (last_part.duration or last_result.duration_seconds or 0),
                                   request_id=last_result.request_id, usage=usage, segments=tuple(segments),
                                   billable_duration_seconds=sum(r.duration_seconds or p.duration or 0 for p, r in fresh),
                                   billable_requests=len(fresh))

    def _transcribe_one(
        self,
        *,
        filename: str,
        mime_type: str,
        content: bytes,
        language: str | None = None,
        allow_empty: bool = False,
    ) -> TranscriptionResult:
        # DashScope 网关不暴露 OpenAI 兼容的 /audio/transcriptions（实测 404），
        # ASR 模型走 /chat/completions 的 input_audio 形状。直接走该通道，
        # 避免每次转写都空打一次注定失败的多部分上传请求。
        if is_dashscope_origin(self.base_url) or self.model_id.casefold().startswith("qwen3-asr-flash"):
            return self._transcribe_via_chat_completions(
                mime_type=mime_type,
                content=content,
                language=language,
                allow_empty=allow_empty,
            )
        data = {"model": self.model_id, "response_format": "verbose_json"}
        if language:
            data["language"] = language
        try:
            with httpx.Client(
                headers={"Authorization": f"Bearer {self.api_key}"},
                timeout=self.timeout_seconds,
                transport=self.transport,
            ) as client:
                response = client.post(
                    f"{self.base_url}/audio/transcriptions",
                    data=data,
                    files={"file": (filename, content, mime_type)},
                )
        except httpx.TimeoutException as exc:
            raise TranscriptionProviderError("The transcription request timed out") from exc
        except httpx.HTTPError as exc:
            # Gateways without an /audio/transcriptions route may 404 or drop
            # the multipart upload outright; try the input_audio chat shape
            # before reporting the transport failure.
            try:
                return self._transcribe_via_chat_completions(
                    mime_type=mime_type,
                    content=content,
                    language=language,
                    allow_empty=allow_empty,
                )
            except TranscriptionProviderError:
                raise TranscriptionProviderError(
                    "The transcription service could not be reached"
                ) from exc
        if response.status_code in {404, 405}:
            # Several OpenAI-compatible gateways (notably DashScope private MaaS
            # deployments) never expose /audio/transcriptions and instead accept
            # audio as an input_audio chat message on the same origin.
            return self._transcribe_via_chat_completions(
                mime_type=mime_type,
                content=content,
                language=language,
                allow_empty=allow_empty,
            )
        if not response.is_success:
            raise _response_error(response)
        try:
            payload = response.json()
        except json.JSONDecodeError as exc:
            raise TranscriptionProviderError(
                "The transcription provider returned non-JSON data"
            ) from exc
        if not isinstance(payload, dict) or not isinstance(payload.get("text"), str):
            raise TranscriptionProviderError(
                "The transcription provider response has no text"
            )
        text = payload["text"].strip()
        if not text and not allow_empty:
            raise TranscriptionProviderError("The transcription provider returned empty text")
        duration = payload.get("duration")
        return TranscriptionResult(
            text=text,
            language=payload.get("language") if isinstance(payload.get("language"), str) else language,
            duration_seconds=float(duration) if isinstance(duration, (int, float)) else None,
            segments=normalize_transcription_segments(payload.get("segments"), duration),
            request_id=response.headers.get("x-request-id"),
            usage=(
                {key: int(value) for key, value in payload["usage"].items() if isinstance(value, int)}
                if isinstance(payload.get("usage"), dict)
                else {}
            ),
        )

    def _transcribe_via_chat_completions(
        self,
        *,
        mime_type: str,
        content: bytes,
        language: str | None,
        allow_empty: bool,
    ) -> TranscriptionResult:
        """Transcribe through the OpenAI-compatible input_audio chat shape.

        Used only as a fallback when the origin has no /audio/transcriptions
        route. The audio rides as a base64 data URL, which is how DashScope's
        compatible mode exposes qwen ASR models.
        """

        media_type = (mime_type or "audio/wav").split(";", 1)[0].strip() or "audio/wav"
        encoded = base64.b64encode(content).decode("ascii")
        payload = {
            "model": self.model_id,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "input_audio",
                            "input_audio": {"data": f"data:{media_type};base64,{encoded}"},
                        }
                    ],
                },
            ],
        }
        if language:
            # DashScope 兼容模式只接受 ISO 639-1 语言码（zh/en/ja…），
            # BCP-47（zh-CN/en-US）会触发 InvalidParameter 400。
            payload["asr_options"] = {"language": language.split("-")[0]}
        try:
            with httpx.Client(
                headers={"Authorization": f"Bearer {self.api_key}"},
                timeout=self.timeout_seconds,
                transport=self.transport,
            ) as client:
                response = client.post(f"{self.base_url}/chat/completions", json=payload)
        except httpx.TimeoutException as exc:
            raise TranscriptionProviderError("The transcription request timed out") from exc
        except httpx.HTTPError as exc:
            raise TranscriptionProviderError(
                "The transcription service could not be reached"
            ) from exc
        if not response.is_success:
            raise _response_error(response)
        try:
            body = response.json()
        except json.JSONDecodeError as exc:
            raise TranscriptionProviderError(
                "The transcription provider returned non-JSON data"
            ) from exc
        choices = body.get("choices") if isinstance(body, dict) else None
        message = choices[0].get("message") if isinstance(choices, list) and choices else None
        raw_text = message.get("content") if isinstance(message, dict) else None
        if isinstance(raw_text, list):
            raw_text = "".join(
                part.get("text", "")
                for part in raw_text
                if isinstance(part, dict) and isinstance(part.get("text"), str)
            )
        if not isinstance(raw_text, str):
            raise TranscriptionProviderError(
                "The transcription provider response has no text"
            )
        text = raw_text.strip()
        if not text and not allow_empty:
            raise TranscriptionProviderError("The transcription provider returned empty text")
        detected_language = language
        annotations = message.get("annotations") if isinstance(message, dict) else None
        if isinstance(annotations, list):
            for annotation in annotations:
                if isinstance(annotation, dict) and isinstance(
                    annotation.get("language"), str
                ):
                    detected_language = annotation["language"]
                    break
        raw_usage = body.get("usage") if isinstance(body, dict) else None
        usage: dict[str, int] = {}
        duration_seconds: float | None = None
        if isinstance(raw_usage, dict):
            prompt_tokens = raw_usage.get("prompt_tokens")
            completion_tokens = raw_usage.get("completion_tokens")
            if isinstance(prompt_tokens, int):
                usage["input_tokens"] = prompt_tokens
            if isinstance(completion_tokens, int):
                usage["output_tokens"] = completion_tokens
            seconds = raw_usage.get("seconds")
            if isinstance(seconds, (int, float)):
                duration_seconds = float(seconds)
        return TranscriptionResult(
            text=text,
            language=detected_language,
            duration_seconds=duration_seconds,
            request_id=response.headers.get("x-request-id") or (
                body.get("id") if isinstance(body, dict) and isinstance(body.get("id"), str) else None
            ),
            usage=usage,
        )


class DashScopeAsyncTranscriptionProvider:
    """DashScope 录音文件识别：提交音频 URL → 轮询任务 → 取回全文。

    走原生 ``POST /api/v1/services/asr/transcription``（X-DashScope-Async:
    enable）+ ``GET /api/v1/tasks/{task_id}``，支持 paraformer-v2 /
    sensevoice-v1。音频必须通过公网可访问的 URL（OSS/分享链接）提交；
    本地存储的字节不能直接进入异步任务。
    """

    available = True
    remote_capability = True
    supports_async = True

    def __init__(
        self,
        *,
        provider_id: str,
        model_id: str,
        base_url: str,
        api_key: str,
        poll_interval_seconds: float = 2.0,
        poll_timeout_seconds: float = 900.0,
        timeout_seconds: float = 30.0,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        if not is_dashscope_origin(base_url):
            raise ValueError("DashScopeAsyncTranscriptionProvider requires a DashScope origin")
        parsed = urlsplit(base_url.strip())
        self.origin = f"{parsed.scheme}://{parsed.netloc}"
        self.provider_id = provider_id
        self.model_id = model_id
        self.api_key = api_key
        self.poll_interval_seconds = poll_interval_seconds
        self.poll_timeout_seconds = poll_timeout_seconds
        self.timeout_seconds = timeout_seconds
        self.transport = transport

    def _client(self) -> httpx.Client:
        return httpx.Client(
            headers={"Authorization": f"Bearer {self.api_key}"},
            timeout=self.timeout_seconds,
            transport=self.transport,
        )

    def submit(self, *, source_url: str, language: str | None = None) -> str:
        """Submit the recording URL and return the DashScope task id."""
        if not source_url or not source_url.startswith(("http://", "https://")):
            raise TranscriptionProviderError(
                "Async recording transcription needs a public http(s) audio URL"
            )
        payload: dict[str, object] = {
            "model": self.model_id,
            "input": {"source_url": source_url},
            "parameters": {},
        }
        if language:
            payload["parameters"]["language_hints"] = [language]  # type: ignore[assignment]
        try:
            with self._client() as client:
                response = client.post(
                    f"{self.origin}/api/v1/services/asr/transcription",
                    headers={"X-DashScope-Async": "enable"},
                    json=payload,
                )
        except httpx.TimeoutException as exc:
            raise TranscriptionProviderError("The transcription submit request timed out") from exc
        except httpx.HTTPError as exc:
            raise TranscriptionProviderError("The transcription submit could not be reached") from exc
        if not response.is_success:
            raise TranscriptionProviderError(
                f"The transcription provider returned HTTP {response.status_code}"
            )
        try:
            body = response.json()
        except json.JSONDecodeError as exc:
            raise TranscriptionProviderError("The transcription provider returned non-JSON data") from exc
        task_id = body.get("output", {}).get("task_id") if isinstance(body, dict) else None
        if not isinstance(task_id, str) or not task_id:
            raise TranscriptionProviderError(
                "The transcription provider response has no task_id"
            )
        return task_id

    def poll(self, task_id: str) -> dict:
        """Fetch one task snapshot; never raises for a live task."""
        try:
            with self._client() as client:
                response = client.get(f"{self.origin}/api/v1/tasks/{task_id}")
        except (httpx.TimeoutException, httpx.HTTPError):
            return {"status": "UNKNOWN"}
        if not response.is_success:
            return {"status": "UNKNOWN"}
        try:
            body = response.json()
        except json.JSONDecodeError:
            return {"status": "UNKNOWN"}
        if not isinstance(body, dict):
            return {"status": "UNKNOWN"}
        output = body.get("output") if isinstance(body.get("output"), dict) else {}
        status = str(output.get("task_status") or body.get("status") or "UNKNOWN")
        return {"status": status, "body": body}

    def wait_for_result(
        self, task_id: str, *, max_wait_seconds: float | None = None
    ) -> TranscriptionResult:
        """Poll until SUCCEEDED / FAILED or ``max_wait_seconds`` elapses.

        On success returns the joined transcript; on failure raises; on timeout
        raises :class:`TranscriptionProviderError` with the task id embedded so
        the caller can resume polling later.
        """
        deadline = time.monotonic() + (
            self.poll_timeout_seconds if max_wait_seconds is None else max_wait_seconds
        )
        while True:
            snapshot = self.poll(task_id)
            status = snapshot.get("status")
            if status == "SUCCEEDED":
                return self._parse_result(task_id, snapshot.get("body") or {})
            if status in {"FAILED", "CANCELED", "TERMINATED"}:
                raise TranscriptionProviderError(
                    f"The DashScope transcription task failed (status={status})"
                )
            if time.monotonic() >= deadline:
                raise TranscriptionProviderError(
                    f"The DashScope transcription task is still running (task_id={task_id})"
                )
            time.sleep(self.poll_interval_seconds)

    @staticmethod
    def _parse_result(task_id: str, body: dict) -> TranscriptionResult:
        output = body.get("output") if isinstance(body.get("output"), dict) else {}
        result = output.get("result") if isinstance(output.get("result"), dict) else {}
        transcripts = result.get("transcripts")
        segments: list[str] = []
        if isinstance(transcripts, list):
            for item in transcripts:
                if isinstance(item, dict) and isinstance(item.get("text"), str):
                    segments.append(item["text"])
        text = "\n".join(part.strip() for part in segments if part.strip())
        duration_seconds: float | None = None
        raw_duration = result.get("duration_in_milliseconds")
        if isinstance(raw_duration, (int, float)):
            duration_seconds = float(raw_duration) / 1000.0
        usage: dict[str, int] = {}
        raw_usage = body.get("usage") if isinstance(body, dict) else None
        if isinstance(raw_usage, dict):
            for key, value in raw_usage.items():
                if isinstance(value, int) and not isinstance(value, bool):
                    usage[str(key)] = value
        return TranscriptionResult(
            text=text,
            duration_seconds=duration_seconds,
            request_id=task_id,
            usage=usage,
        )
