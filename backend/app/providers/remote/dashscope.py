"""DashScope generation, with the same tool and usage events as Chat."""
from __future__ import annotations

from contextlib import contextmanager

from app.providers.qwen_catalog import dashscope_base_url, qwen_model_defaults
from app.providers.remote.media_input import audio_data_url
from app.providers.remote.openai import (
    OpenAIResponsesProvider, ProviderHTTPError, ProviderResponseError, QwenChatProvider,
)


class DashScopeNativeProvider(QwenChatProvider):
    def __init__(self, *, provider_type="dashscope_native", **kwargs):
        super().__init__(provider_type=provider_type, **kwargs)
        self.base_url = dashscope_base_url(self.base_url, native=True)
        # An image-capable model requires multimodal-generation even for a text turn.
        defaults = qwen_model_defaults(self.model_id)
        self.multimodal = bool(
            defaults.get("supports_image_input") or self.supports_image_input
            or self.supports_video_input or self.capabilities.get("supports_audio_input")
        )
        kind = "multimodal" if self.multimodal else "text"
        self.generation_path = f"services/aigc/{kind}-generation/generation"

    def _native_message(self, message):
        result = dict(message)
        content = result.get("content")
        if content is None and result.get("tool_calls"):
            result.pop("content", None)
        if not self.multimodal:
            if isinstance(content, list):
                raise ProviderResponseError("This DashScope model does not support media input")
            return result
        if isinstance(content, str) and result["role"] != "tool":
            result["content"] = [{"text": content}]
        elif isinstance(content, list):
            parts = []
            for item in content:
                kind = item.get("type")
                if kind == "text":
                    parts.append({"text": item["text"]})
                elif kind == "image_url":
                    parts.append({"image": item["image_url"]["url"]})
                elif kind == "video_url":
                    video = {"video": item["video_url"]["url"]}
                    if "fps" in item:
                        video["fps"] = item["fps"]
                    parts.append(video)
                elif kind == "input_audio":
                    parts.append({"audio": audio_data_url(item)})
                else:
                    raise ProviderResponseError(f"Unsupported DashScope content part: {kind}")
            result["content"] = parts
        return result

    def _native_body(self, payload):
        params = {key: value for key, value in payload.items()
                  if key not in {"model", "messages", "stream", "stream_options"}}
        if payload.get("stream"):
            params["incremental_output"] = True
        if not self.multimodal:
            params["result_format"] = "message"
        if params.get("enable_search"):
            options = {**params.get("search_options", {}), "enable_source": True}
            if options.get("search_strategy") in {"turbo", "max"}:
                options.update(enable_citation=True, citation_format=(
                    self.capabilities.get("chat_search_citation_format") or "[ref_<number>]"
                ))
            params["search_options"] = options
        return {"model": self.model_id, "parameters": params,
                "input": {"messages": [self._native_message(m) for m in payload["messages"]]}}

    @contextmanager
    def _agent_stream(self, client, protocol, payload):
        body = self._native_body(payload)
        self._check_request_bytes(body)
        self._observe_prompt_cache("dashscope_native", body)
        with client.stream("POST", f"{self.base_url}/{self.generation_path}", json=body,
                           headers={"X-DashScope-SSE": "enable"}) as response:
            yield response

    def _normalize(self, chunk, *, streaming):
        if chunk.get("code") or chunk.get("message"):
            raise ProviderHTTPError(self._chat_stream_error_message(chunk))
        if chunk.get("request_id"):
            self.last_request_id = chunk["request_id"]
        output = chunk.get("output") or {}
        choices = []
        for choice in output.get("choices") or []:
            message = dict(choice.get("message") or {})
            content = message.get("content")
            if isinstance(content, list):
                message["content"] = "".join(part.get("text") or "" for part in content if isinstance(part, dict))
            choices.append({"finish_reason": choice.get("finish_reason"),
                            "delta" if streaming else "message": message})
        return {"choices": choices, "search_info": output.get("search_info"), "usage": chunk.get("usage")}

    def _sse_events(self, response):
        for chunk in super()._sse_events(response):
            yield self._normalize(chunk, streaming=True) if chunk is not None else None

    @staticmethod
    def _usage_from_chat_chunk(usage):
        if not isinstance(usage, dict):
            return None
        result = OpenAIResponsesProvider._usage_from_response({"usage": usage})
        if "output_tokens_details" not in usage:
            result.pop("reasoning_tokens", None)
        return result or None

    def _post_json(self, path, payload):
        data = super()._post_json(self.generation_path, self._native_body(payload))
        return self._normalize(data, streaming=False)
