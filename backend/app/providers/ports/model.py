from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, TypedDict


class ProviderUsage(TypedDict, total=False):
    """Provider-neutral token usage.

    ``input_tokens`` is the total prompt input. Cache reads and cache writes are
    disjoint subsets of that total; output reasoning is a subset of output.
    """

    input_tokens: int
    cached_input_tokens: int
    cache_creation_input_tokens: int
    cache_write_tokens_by_ttl: dict[str, int]
    uncached_input_tokens: int
    output_tokens: int
    reasoning_tokens: int
    cost_amount: str
    cost_currency: str
    x_posts_fetched: int
    x_users_fetched: int
    cache_conflict: bool


def audio_part(part: dict[str, Any], *, chat: bool = False) -> dict[str, Any]:
    audio = part.get("input_audio")
    formats = ("wav", "mp3") if chat else ("wav", "mp3", "m4a", "ogg", "webm")
    if not isinstance(audio, dict) or audio.get("format") not in formats:
        raise ValueError("Unsupported audio format for this transport")
    data = audio.get("data")
    if not isinstance(data, str) or not data or data.startswith("data:"):
        raise ValueError("Audio input requires raw base64 data")
    return {"type": "input_audio", "input_audio": {"data": data, "format": audio["format"]}}


def legacy_chat_image(part: dict[str, Any]) -> dict[str, str]:
    """Older persisted messages used a Chat image_url object directly."""
    value = part.get("image_url")
    image = value if isinstance(value, dict) else {"url": value}
    url = image.get("url")
    detail = image.get("detail", part.get("detail"))
    if not isinstance(url, str) or not url.startswith(("data:" + "image/", "https://", "http://")):
        raise ValueError("Invalid image URL")
    return {"url": url, **({"detail": detail} if detail in ("low", "high", "auto") else {})}


def read_cache_count(result: ProviderUsage, *values: object) -> int | None:
    """An explicit integer zero is evidence. Missing and contradictory fields are not."""
    counts = set()
    for value in values:
        if value is None:
            continue
        if isinstance(value, str) and value.isascii() and value.isdecimal() and len(value) <= 18:
            value = int(value)
        if type(value) is not int or not 0 <= value < 2**63:
            result["cache_conflict"] = True
            continue
        counts.add(value)
    if len(counts) > 1:
        result["cache_conflict"] = True
    return next(iter(counts)) if len(counts) == 1 else None


@dataclass(frozen=True, slots=True)
class ProviderChatMessage:
    """A provider-neutral durable chat turn.

    LearnGraph owns the durable message timeline.  Adapters receive this
    structured representation instead of a flattened prompt when a protocol
    requires role-aware multi-turn context. ``response_items`` is deliberately
    separate from the ordinary role/content fields: it is an opaque,
    JSON-compatible sequence of provider response items that must be replayed
    without reconstruction (for example, a Responses API reasoning item and
    its encrypted continuation state).

    Only an adapter whose protocol defines such items may consume
    ``response_items``. It is never included in :meth:`as_payload`, which is
    the Chat Completions representation used by DeepSeek and other compatible
    providers.
    """

    role: Literal["system", "user", "assistant", "tool"]
    content: str | None = None
    reasoning_content: str | None = None
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    tool_call_id: str | None = None
    response_items: list[dict[str, Any]] = field(default_factory=list)
    # Ephemeral provider input only.  LearnGraph stores a durable FileRecord
    # reference in MessagePart instead of persisting a base64 data URL or
    # copying user binary data into the chat timeline.
    content_parts: list[dict[str, Any]] = field(default_factory=list)
    # Internal only: user-authored strings cannot masquerade as host compaction blocks.
    context_kind: str | None = None

    def as_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"role": self.role}
        if self.content_parts:
            parts: list[dict[str, Any]] = []
            if self.content:
                parts.append({"type": "text", "text": self.content})
            for part in self.content_parts:
                if part.get("type") == "input_image":
                    image_url = part.get("image_url")
                    if not isinstance(image_url, str) or not image_url.startswith(
                        "data:image/"
                    ):
                        raise ValueError("Image input must be a data:image URL")
                    detail = part.get("detail")
                    payload_part: dict[str, Any] = {
                        "type": "image_url",
                        "image_url": {"url": image_url},
                    }
                    if detail in {"low", "high", "auto"}:
                        payload_part["image_url"]["detail"] = detail
                    parts.append(payload_part)
                elif part.get("type") == "image_url":
                    parts.append({"type": "image_url", "image_url": legacy_chat_image(part)})
                elif part.get("type") == "input_audio":
                    parts.append(audio_part(part))
                elif part.get("type") == "input_video":
                    video_url = part.get("video_url")
                    if not isinstance(video_url, str) or not video_url.startswith(
                        "data:video/"
                    ):
                        raise ValueError("Video input must be a data:video URL")
                    payload_part = {
                        "type": "video_url",
                        "video_url": {"url": video_url},
                    }
                    fps = part.get("fps")
                    if isinstance(fps, (int, float)) and not isinstance(fps, bool):
                        payload_part["fps"] = max(0.1, min(float(fps), 10.0))
                    parts.append(payload_part)
                else:
                    raise ValueError(f"Unsupported chat content part: {part.get('type')}")
            payload["content"] = parts
        elif self.content is not None:
            # Chat Completions / DeepSeek: assistant turns that only emit tool
            # calls should carry ``content: null`` (or omit a blank string). A
            # literal empty string is rejected by several providers mid-tool
            # loop and surfaces as a generic stream failure.
            if self.tool_calls and self.role == "assistant" and self.content == "":
                payload["content"] = None
            else:
                payload["content"] = self.content
        elif self.tool_calls and self.role == "assistant":
            payload["content"] = None
        if self.reasoning_content:
            payload["reasoning_content"] = self.reasoning_content
        if self.tool_calls:
            payload["tool_calls"] = self.tool_calls
        if self.tool_call_id:
            payload["tool_call_id"] = self.tool_call_id
        return payload


@dataclass(frozen=True, slots=True)
class ProviderStreamEvent:
    """Normalized event emitted while a remote chat invocation is live.

    ``reasoning_kind='summary'`` denotes a provider-exposed reasoning summary,
    never an inferred private chain of thought. ``response_items`` is populated
    only on a completed invocation when an adapter must preserve opaque native
    output items for a later stateless continuation.
    """

    type: Literal["reasoning_delta", "commentary", "text_delta", "tool_call_delta", "tool_calls", "web_activity", "completed"]
    content: str | None = None
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    finish_reason: str | None = None
    reasoning_kind: Literal["summary"] | None = None
    response_items: list[dict[str, Any]] = field(default_factory=list)
    web_activity: dict[str, Any] = field(default_factory=dict)


def supports_structured_chat(provider: object) -> bool:
    """Legacy text adapters can implement stream_chat without supporting rich input."""
    return bool(getattr(provider, "supports_structured_chat", False))


class ModelProviderPort(Protocol):
    provider_id: str
    model_id: str
    available: bool
    remote_capability: bool
    context_window_tokens: int
    max_output_tokens: int
    last_usage: ProviderUsage
    last_request_id: str | None

    def stream_answer(self, prompt: str) -> Iterable[str]: ...

    def stream_chat(
        self,
        messages: list[ProviderChatMessage],
        *,
        tools: list[dict[str, Any]] | None = None,
    ) -> Iterable[ProviderStreamEvent]: ...

    def generate_json(self, prompt: str, schema_name: str, schema: dict[str, Any]) -> dict[str, Any]: ...
