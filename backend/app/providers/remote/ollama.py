from __future__ import annotations

from contextlib import contextmanager
import json
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx

from app.providers.embedding_profiles import EmbeddingRole
from app.providers.remote.embedding import (
    OpenAICompatibleEmbeddingProvider,
    _BATCH_ERROR_RE,
    _CONTEXT_ERROR_RE,
    _DIMENSION_ERROR_RE,
)
from app.providers.remote.openai import (
    OpenAICompatibleChatProvider,
    OpenAIResponsesProvider,
    ProviderHTTPError,
    ProviderResponseError,
    ProviderTimeoutError,
    _json_object_prompt,
    merge_provider_request_headers,
    normalize_openai_api_base_url,
    validate_http_base_url,
)
from app.providers.remote.schema_compat import sanitize_tool_definitions


DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434/v1"
# Ollama's OpenAI-compatible surface accepts any non-empty bearer value; clients
# conventionally send ``ollama`` when no real key is configured.
DEFAULT_OLLAMA_API_KEY = "ollama"


def _ollama_httpx_client(
    *,
    headers: dict[str, str] | None = None,
    timeout: float = 15.0,
    transport: httpx.BaseTransport | None = None,
) -> httpx.Client:
    """Build an httpx client for a local Ollama endpoint.

    Ollama almost always runs on the loopback origin the admin pasted in, so the
    request must not be funnelled through an ambient HTTP(S)_PROXY. A system
    VPN/Clash client answering DNS with synthetic private addresses returns
    HTTP 502 for ``127.0.0.1:11434`` when httpx honours env proxies (the
    default ``trust_env=True``); ``trust_env=False`` keeps local traffic local.
    """

    return httpx.Client(
        headers=headers or {},
        timeout=timeout,
        transport=transport,
        trust_env=False,
    )


def _ollama_transport(transport: httpx.BaseTransport | None) -> httpx.BaseTransport:
    """Return a transport that ignores ambient HTTP(S)_PROXY for Ollama.

    Used when an Ollama adapter reuses a parent class's ``httpx.Client(...)``
    builder (chat ``_client`` / embedding ``embed``): those builders honour env
    proxies by default, which routes ``127.0.0.1:11434`` through a Clash-style
    fake-ip client and returns HTTP 502. An explicit transport carrying
    ``trust_env=False`` overrides that without duplicating the parent builder.
    """

    if transport is not None:
        return transport
    return httpx.HTTPTransport(trust_env=False)


def is_ollama_provider_type(provider_type: str | None) -> bool:
    return (provider_type or "").strip().casefold() in {"ollama", "ollama_embedding"}


def resolve_ollama_api_key(api_key: str | None) -> str:
    """Return a usable bearer token for Ollama (real secret or local placeholder)."""

    cleaned = (api_key or "").strip()
    return cleaned or DEFAULT_OLLAMA_API_KEY


def normalize_ollama_api_base_url(base_url: str) -> str:
    """Normalize an Ollama base URL to the OpenAI-compatible ``/v1`` root.

    Accepts both ``http://host:11434`` and ``http://host:11434/v1`` so users can
    paste either the native origin or the documented OpenAI-compatible root.
    """

    normalized = normalize_openai_api_base_url(base_url.strip()).rstrip("/")
    try:
        parsed = urlsplit(normalized)
    except ValueError:
        return normalized
    path = parsed.path.rstrip("/")
    if path in {"", "/"}:
        return urlunsplit((parsed.scheme, parsed.netloc, "/v1", "", ""))
    if path.endswith("/api"):
        return urlunsplit((parsed.scheme, parsed.netloc, "/v1", "", ""))
    return normalized


def ollama_native_origin(base_url: str) -> str:
    """Return the native Ollama origin (no ``/v1``) used by ``/api/tags``."""

    normalized = normalize_ollama_api_base_url(base_url)
    try:
        parsed = urlsplit(normalized)
    except ValueError:
        return normalized.removesuffix("/v1")
    path = parsed.path.rstrip("/")
    if path.endswith("/v1"):
        path = path[: -len("/v1")] or ""
    return urlunsplit((parsed.scheme, parsed.netloc, path, "", "")).rstrip("/")


def discover_ollama_models(
    *,
    base_url: str,
    api_key: str | None = None,
    transport: httpx.BaseTransport | None = None,
    timeout_seconds: float = 15.0,
    extra_headers: dict[str, str] | None = None,
) -> list[str]:
    """List local Ollama models via OpenAI ``/v1/models``, falling back to ``/api/tags``."""

    # Reject protocol-less URLs up front so the probe surfaces a clear 422
    # instead of a generic transport failure (see validate_http_base_url).
    validate_http_base_url(base_url)
    openai_base = normalize_ollama_api_base_url(base_url)
    bearer = resolve_ollama_api_key(api_key)
    headers = merge_provider_request_headers(
        api_key=bearer,
        extra_headers=extra_headers,
    )
    try:
        with _ollama_httpx_client(
            headers=headers,
            timeout=timeout_seconds,
            transport=transport,
        ) as client:
            response = client.get(f"{openai_base}/models")
            if response.is_success:
                try:
                    payload = response.json()
                except json.JSONDecodeError as exc:
                    raise ProviderResponseError(
                        "Ollama model discovery returned non-JSON data"
                    ) from exc
                data = payload.get("data") if isinstance(payload, dict) else None
                if isinstance(data, list):
                    model_ids = [
                        item["id"].strip()
                        for item in data
                        if isinstance(item, dict)
                        and isinstance(item.get("id"), str)
                        and item["id"].strip()
                    ]
                    if model_ids:
                        return sorted(set(model_ids))
            # Fall back to the native tags endpoint when /v1/models is missing or empty.
            native = ollama_native_origin(base_url)
            tags = client.get(f"{native}/api/tags")
    except httpx.TimeoutException as exc:
        raise ProviderTimeoutError("Ollama model discovery timed out") from exc
    except httpx.HTTPError as exc:
        raise ProviderHTTPError(f"Ollama model discovery failed: {exc}") from exc

    if not tags.is_success:
        raise ProviderHTTPError(
            f"Ollama model discovery returned HTTP {tags.status_code}",
            status_code=tags.status_code,
        )
    try:
        payload = tags.json()
    except json.JSONDecodeError as exc:
        raise ProviderResponseError("Ollama /api/tags returned non-JSON data") from exc
    models = payload.get("models") if isinstance(payload, dict) else None
    if not isinstance(models, list):
        raise ProviderResponseError("Ollama /api/tags response has no models array")
    model_ids: list[str] = []
    for item in models:
        if not isinstance(item, dict):
            continue
        name = item.get("name") or item.get("model")
        if isinstance(name, str) and name.strip():
            model_ids.append(name.strip())
    if not model_ids:
        return []
    return sorted(set(model_ids))


def ollama_think_value(mode: str | None, actual: Any) -> bool | str:
    """Resolve a LearnGraph thinking mode into Ollama's ``think`` field value.

    Ollama accepts booleans (``true``/``false``) or levels
    (``low``/``medium``/``high``/``max``).  Shared by the local OpenAI-compatible
    adapter and the Cloud native adapter so both speak the same wire semantics.
    """

    if mode == "off":
        return False
    if isinstance(actual, bool):
        return actual
    if isinstance(actual, str) and actual.casefold() in {
        "low",
        "medium",
        "high",
        "max",
        "true",
        "false",
    }:
        lowered = actual.casefold()
        if lowered == "true":
            return True
        if lowered == "false":
            return False
        return lowered
    # Default mapping when capability snapshots have no explicit value.
    return {
        "low": "low",
        "medium": "medium",
        "high": "high",
        "max": "max",
    }.get(mode or "", True)


def _compatible_effort(mode: str | None, actual: Any) -> str:
    # Ollama's OpenAI-compatible endpoints do not parse native /api/chat's think.
    value = ollama_think_value(mode, actual)
    if value is False:
        return 'none'
    if value is True:
        return 'high' if mode == 'xhigh' else 'medium'
    return value


def discover_ollama_cloud_models(
    *,
    base_url: str,
    api_key: str,
    transport: httpx.BaseTransport | None = None,
    timeout_seconds: float = 15.0,
    extra_headers: dict[str, str] | None = None,
) -> list[str]:
    """List Ollama Cloud models via the native ``GET /api/tags`` endpoint.

    Unlike the local discovery this trusts the ambient environment proxy (Cloud
    is reached over normal HTTPS) and requires the real ``OLLAMA_API_KEY``.
    """

    validate_http_base_url(base_url)
    native = ollama_native_origin(base_url)
    headers = merge_provider_request_headers(
        api_key=api_key,
        extra_headers=extra_headers,
    )
    try:
        with httpx.Client(
            headers=headers,
            timeout=timeout_seconds,
            transport=transport,
        ) as client:
            response = client.get(f"{native}/api/tags")
    except httpx.TimeoutException as exc:
        raise ProviderTimeoutError("Ollama Cloud model discovery timed out") from exc
    except httpx.HTTPError as exc:
        raise ProviderHTTPError(f"Ollama Cloud model discovery failed: {exc}") from exc
    if not response.is_success:
        raise ProviderHTTPError(
            f"Ollama Cloud model discovery returned HTTP {response.status_code}",
            status_code=response.status_code,
        )
    try:
        payload = response.json()
    except json.JSONDecodeError as exc:
        raise ProviderResponseError("Ollama Cloud /api/tags returned non-JSON data") from exc
    models = payload.get("models") if isinstance(payload, dict) else None
    if not isinstance(models, list):
        raise ProviderResponseError("Ollama Cloud /api/tags response has no models array")
    model_ids: list[str] = []
    for item in models:
        if not isinstance(item, dict):
            continue
        name = item.get("name") or item.get("model")
        if isinstance(name, str) and name.strip():
            model_ids.append(name.strip())
    if not model_ids:
        return []
    return sorted(set(model_ids))


def coalesce_ollama_chat_messages(
    messages: list[Any],
) -> list[dict[str, Any]]:
    """Normalize LearnGraph chat turns for Ollama model templates.

    Many Ollama templates (Qwen3 / MiniCPM / etc.) accept at most **one** leading
    ``system`` message and raise:

        System message must be at the beginning.

    when a second system turn appears later. LearnGraph always emits several
    system turns (style, mode policy, agent guidance, workspace context). Fold
    every leading system into a single first message, and rewrite any later
    system turns as a note on the next user message so the transcript remains
    legal without dropping policy text.
    """

    from app.providers.ports.model import ProviderChatMessage

    payloads: list[dict[str, Any]] = []
    for message in messages:
        if isinstance(message, ProviderChatMessage):
            payloads.append(message.as_payload())
        elif isinstance(message, dict):
            payloads.append(dict(message))
        else:
            raise TypeError("Ollama chat messages must be ProviderChatMessage or dict")

    leading_systems: list[str] = []
    deferred_systems: list[str] = []
    rest: list[dict[str, Any]] = []
    seen_non_system = False

    def _system_text(payload: dict[str, Any]) -> str:
        content = payload.get("content")
        if isinstance(content, str):
            return content.strip()
        return ""

    for payload in payloads:
        if payload.get("role") == "system":
            text = _system_text(payload)
            if not text:
                continue
            if not seen_non_system:
                leading_systems.append(text)
            else:
                deferred_systems.append(text)
            continue
        seen_non_system = True
        item = dict(payload)
        if deferred_systems and item.get("role") == "user":
            note = "\n\n".join(deferred_systems)
            deferred_systems = []
            user_content = item.get("content")
            if isinstance(user_content, str) and user_content:
                item["content"] = f"[System note]\n{note}\n\n{user_content}"
            elif user_content is None or user_content == "":
                item["content"] = f"[System note]\n{note}"
            # Multimodal content arrays: leave as-is and keep the note as a
            # separate leading system if we still have capacity; otherwise drop
            # into leading_systems for the single system block.
            else:
                leading_systems.append(note)
        rest.append(item)

    if deferred_systems:
        # No subsequent user turn to attach to (e.g. tool-only tails). Keep the
        # text by merging into the leading system block.
        leading_systems.extend(deferred_systems)

    result: list[dict[str, Any]] = []
    if leading_systems:
        result.append({"role": "system", "content": "\n\n".join(leading_systems)})
    result.extend(rest)
    # Template still requires at least one user turn for several local models.
    if not any(item.get("role") == "user" for item in result):
        result.append({"role": "user", "content": "Continue."})
    return result


def normalize_ollama_tool_definitions(tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Copy tool definitions without string-length grammar constraints.

    Ollama's llama.cpp grammar compiler can reject otherwise valid nested tool
    schemas containing ``maxLength`` (notably a value of 2000 inside an array
    item). LearnGraph validates tool arguments again before execution, so this
    compatibility copy only relaxes model-side constrained decoding.

    The definitions are sanitized first (type arrays, ``anyOf`` unions) so the
    same schemas that reach OpenAI-compatible and Gemini gateways also reach
    Ollama in the shared single-``type`` subset.
    """

    tools = sanitize_tool_definitions(tools)

    def normalize(value: Any, *, is_map: bool = False) -> Any:
        if isinstance(value, dict):
            return {
                key: normalize(item, is_map=not is_map and key in {
                    "properties", "$defs", "definitions", "patternProperties", "dependentSchemas",
                })
                for key, item in value.items()
                if is_map or key != "maxLength"
            }
        if isinstance(value, list):
            return [normalize(item) for item in value]
        return value

    return [normalize(tool) for tool in tools]


class OllamaResponsesProvider(OpenAIResponsesProvider):
    """Keep the Responses tool loop, but use Ollama's stateless wire controls."""

    def _apply_call_options(self, payload: dict[str, Any], *, responses: bool) -> dict[str, Any]:
        if payload.get("tools") and not self.supports_agent_tools:
            raise ProviderResponseError("The selected model does not support Agent tools")
        payload.pop("include", None)
        payload.pop("store", None)
        if self.provider_type == 'ollama' and not payload.get('stream'):
            payload['temperature'] = 0
        # The grammar constrains decoding, but does not tell a local model
        # which fields the caller wants. Ground the prompt in that same schema.
        fmt = (payload.get('text') or {}).get('format') or {}
        if fmt.get('type') == 'json_schema' and isinstance(payload.get('input'), str):
            payload['input'] = _json_object_prompt(payload['input'], fmt['name'], fmt['schema'])
        if self.call_options is not None:
            payload["reasoning"] = {"effort": _compatible_effort(self.thinking_mode, self.actual_reasoning_effort)}
        return self._apply_output_budget(payload, responses=True)


class OllamaChatProvider(OpenAICompatibleChatProvider):
    """Local Ollama chat adapter over the OpenAI-compatible Chat Completions API.

    Differences from the generic compatible adapter:
    - API key is optional (defaults to the conventional ``ollama`` bearer).
    - The compatible endpoint takes ``reasoning_effort`` rather than ``think``.
    - Request token usage unless a legacy server explicitly rejects it.
    - Multiple leading ``system`` turns are coalesced (many Ollama templates
      reject non-leading system messages with HTTP 400).
    - Reasoning deltas are accepted from ``reasoning_content``, ``thinking``,
      and Ollama's OpenAI-compat ``reasoning`` field.
    """

    supports_agent_tools = True

    def __init__(self, **kwargs: Any) -> None:
        if "base_url" in kwargs and isinstance(kwargs["base_url"], str):
            kwargs["base_url"] = normalize_ollama_api_base_url(kwargs["base_url"])
        kwargs["api_key"] = resolve_ollama_api_key(kwargs.get("api_key"))
        # Local Ollama must bypass ambient HTTP(S)_PROXY (a Clash-style fake-ip
        # client returns HTTP 502 for 127.0.0.1:11434 when httpx honours env
        # proxies). Inject an env-ignoring transport unless the caller already
        # supplied one; the inherited _client()/stream_chat reuse self.transport.
        if kwargs.get("provider_type") != "ollama_cloud":
            kwargs["transport"] = _ollama_transport(kwargs.get("transport"))
        # Prefer json_object: many local models do not implement strict json_schema.
        kwargs.setdefault("structured_output_mode", "json_object")
        super().__init__(**kwargs)

    def generate_json(self, prompt: str, schema_name: str, schema: dict[str, Any]) -> dict[str, Any]:
        # A JSON object alone cannot enforce per-observation evidence keys.
        # Keep the configured endpoint, transport and call options; do not
        # change the shared provider's structured mode or retry a sent call.
        if (schema_name != 'memory_dream' or self.provider_type != 'ollama'
                or urlsplit(self.base_url).hostname not in {'localhost','127.0.0.1','::1'}
                or self.capabilities.get('supports_structured_output') is False):
            return super().generate_json(prompt, schema_name, schema)
        payload = self._apply_call_options({
            'model': self.model_id, 'stream': False,
            'messages': [{'role':'user', 'content':_json_object_prompt(prompt, schema_name, schema)}],
            'response_format': {'type':'json_schema', 'json_schema':{'name':schema_name, 'strict':True, 'schema':schema}},
        }, responses=False)
        self.last_usage = {}
        response = self._post_json('chat/completions', payload)
        self.last_usage = self._usage_from_chat_chunk(response.get('usage')) or {}
        from app.providers.remote.openai import _parse_json_object_text
        try:
            choice = response['choices'][0]
            if choice.get('finish_reason') == 'length':
                raise ProviderResponseError('Incomplete memory investigation')
            data = _parse_json_object_text(choice['message']['content'])
        except (KeyError, IndexError, TypeError) as exc:
            raise ProviderResponseError('Missing memory investigation') from exc
        return self._validate_structured_result(data, schema)

    def _apply_call_options(self, payload: dict[str, Any], *, responses: bool) -> dict[str, Any]:
        if payload.get("tools") and not self.supports_agent_tools:
            raise ProviderResponseError("The selected model does not support Agent tools")
        payload = self._apply_output_budget(payload, responses=False)
        if self.provider_type == 'ollama' and not payload.get('stream'):
            # Non-streaming calls here are the structured generation path.
            payload['temperature'] = 0
        options = self.call_options
        if options is None or responses:
            return payload
        payload["reasoning_effort"] = _compatible_effort(options.thinking_mode, options.actual_reasoning_effort)
        # Surface any extra provider_options except OpenAI-only thinking keys.
        for key, value in options.provider_options.items():
            if key in {"enable_thinking", "thinking_budget", "thinking", "think"}:
                continue
            payload[key] = value
        return payload

    @staticmethod
    def _reasoning_delta_text(delta: dict[str, Any]) -> str | None:
        """Return the first non-empty reasoning fragment from a chat delta."""

        for key in ("reasoning_content", "thinking", "reasoning"):
            value = delta.get(key)
            if isinstance(value, str) and value:
                return value
        return None

    def _chat_payload(self, messages, tools):
        payload = {"model": self.model_id, "messages": coalesce_ollama_chat_messages(messages), "stream": True}
        if not getattr(self, '_omit_stream_options', False):
            payload['stream_options'] = {'include_usage': True}
        if tools:
            payload["tools"] = normalize_ollama_tool_definitions(tools)
        return payload

    @contextmanager
    def _agent_stream(self, client, protocol, payload):
        with super()._agent_stream(client, protocol, payload) as response:
            if 'stream_options' not in payload or response.status_code not in (400, 422):
                yield response
                return
            detail = response.read()[:8192].lower()
            if b'stream_options' not in detail or not any(
                token in detail for token in (b'unknown', b'unsupported', b'not supported', b'unrecognized', b'extra_forbidden')
            ):
                yield response
                return
        # Validation failed before any event. Retry the same endpoint without
        # the optional usage request, never a different model or protocol.
        self._omit_stream_options = True
        legacy = {key: value for key, value in payload.items() if key != 'stream_options'}
        with super()._agent_stream(client, protocol, legacy) as response:
            yield response


class OllamaEmbeddingProvider(OpenAICompatibleEmbeddingProvider):
    """Ollama embeddings over ``/v1/embeddings`` with native ``/api/embed`` fallback."""

    def __init__(self, **kwargs: Any) -> None:
        if "base_url" in kwargs and isinstance(kwargs["base_url"], str):
            kwargs["base_url"] = normalize_ollama_api_base_url(kwargs["base_url"])
        kwargs["api_key"] = resolve_ollama_api_key(kwargs.get("api_key"))
        kwargs.setdefault("provider_type", "ollama_embedding")
        # Same proxy bypass as the chat adapter: the inherited embed() builds
        # httpx.Client(transport=self._transport), so an env-ignoring transport
        # keeps local embedding traffic off the Clash fake-ip path.
        kwargs["transport"] = _ollama_transport(kwargs.get("transport"))
        super().__init__(**kwargs)
        self._prefer_native_embed = False

    def _post_native_ollama_embed(
        self,
        client: httpx.Client,
        batch: list[str],
        *,
        allow_dimensions: bool = True,
    ) -> tuple[list[list[float]], int]:
        native_base = self._base_url[:-3] if self._base_url.endswith("/v1") else self._base_url
        body: dict[str, Any] = {
            "model": self.model_id,
            "input": batch,
            "truncate": True,
        }
        dims = self._effective_dimensions() if allow_dimensions else None
        if dims is not None:
            body["dimensions"] = dims
        try:
            response = client.post(f"{native_base}/api/embed", json=body)
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutError("Embedding request timed out") from exc
        except httpx.HTTPError as exc:
            raise ProviderHTTPError(f"Embedding request failed: {exc}") from exc
        if not response.is_success:
            detail = response.text[:300]
            if response.status_code in {400, 413, 422}:
                if allow_dimensions and dims is not None and (
                    _DIMENSION_ERROR_RE.search(detail) or response.status_code in {400, 422}
                ):
                    self._dimensions_supported = False
                    return self._post_native_ollama_embed(
                        client, batch, allow_dimensions=False
                    )
                if len(batch) > 1 and _BATCH_ERROR_RE.search(detail):
                    mid = max(1, len(batch) // 2)
                    self._batch_size = min(self._batch_size, mid)
                    left_vecs, left_toks = self._post_native_ollama_embed(
                        client, batch[:mid], allow_dimensions=allow_dimensions
                    )
                    right_vecs, right_toks = self._post_native_ollama_embed(
                        client, batch[mid:], allow_dimensions=allow_dimensions
                    )
                    return left_vecs + right_vecs, left_toks + right_toks
                if _CONTEXT_ERROR_RE.search(detail):
                    shrunk = [
                        (text[: max(64, int(len(text) * 0.6))].rstrip() or " ")
                        if len(text) > 64
                        else text
                        for text in batch
                    ]
                    if shrunk != batch:
                        return self._post_native_ollama_embed(
                            client, shrunk, allow_dimensions=allow_dimensions
                        )
            raise ProviderHTTPError(
                f"Ollama native embed returned HTTP {response.status_code}: {detail}"
            )
        payload = response.json()
        embeddings = payload.get("embeddings")
        if not isinstance(embeddings, list) or len(embeddings) != len(batch):
            raise ProviderHTTPError("Ollama native embed returned mismatched embeddings array")
        tokens = int(payload.get("prompt_eval_count") or 0)
        return [[float(v) for v in vec] for vec in embeddings], tokens

    def _post_embeddings_batch(
        self,
        client: httpx.Client,
        batch: list[str],
        *,
        allow_dimensions: bool = True,
        role: EmbeddingRole = "raw",
        allow_task: bool = True,
    ) -> tuple[list[list[float]], int]:
        if self._prefer_native_embed:
            return self._post_native_ollama_embed(
                client, batch, allow_dimensions=allow_dimensions
            )
        try:
            return super()._post_embeddings_batch(
                client,
                batch,
                allow_dimensions=allow_dimensions,
                role=role,
                allow_task=allow_task,
            )
        except ProviderHTTPError as exc:
            msg = str(exc)
            if "HTTP 404" in msg or "HTTP 405" in msg:
                vectors, tokens = self._post_native_ollama_embed(
                    client, batch, allow_dimensions=allow_dimensions
                )
                self._prefer_native_embed = True
                return vectors, tokens
            if "HTTP 400" in msg:
                return self._post_native_ollama_embed(
                    client, batch, allow_dimensions=allow_dimensions
                )
            raise
