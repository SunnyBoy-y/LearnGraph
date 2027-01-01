from __future__ import annotations

import json
import logging
from collections.abc import Iterable
from contextlib import contextmanager
from copy import deepcopy
from hashlib import sha256
from threading import Lock
from time import monotonic
from typing import Any, ContextManager
from urllib.parse import urlsplit, urlunsplit

import httpx
from app.core import turn_latency
from app.providers.remote.http_pool import discard_client, lease_client
from jsonschema import Draft202012Validator
from jsonschema.exceptions import SchemaError, ValidationError

from app.providers.dialects import thinking_off_verdict
from app.providers.model_options import ModelCallOptions
from app.providers.qwen_catalog import is_dashscope_origin
from app.providers.ports.model import (
    ProviderChatMessage, ProviderStreamEvent, ProviderUsage, audio_part, legacy_chat_image, read_cache_count,
)
from app.providers.remote.response_citations import ResponseCitations
from app.providers.remote.schema_compat import sanitize_tool_definitions


logger = logging.getLogger(__name__)


class ProviderHTTPError(RuntimeError):
    """Provider call failure.

    ``status_code`` carries the upstream HTTP status when the failure came
    from an HTTP response, so callers can tell transient gateway errors
    (502/503/529) from permanent request errors. Transport-level failures
    leave it ``None``.
    """

    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


class ProviderTimeoutError(ProviderHTTPError):
    pass


class ProviderPayloadTooLargeError(ProviderHTTPError):
    def __init__(self, size_bytes, limit_bytes):
        super().__init__(f"Request requires {size_bytes} bytes; this provider allows {limit_bytes}. Prepare media or compact history before retrying.", status_code=413)
        self.size_bytes, self.limit_bytes = size_bytes, limit_bytes


class ProviderTransportError(ProviderHTTPError):
    """Connection failure or an incomplete stream, rather than a rejected request."""


class ProviderResponseError(ProviderHTTPError):
    pass


class ProviderInvalidUrlError(ProviderHTTPError):
    """The configured base URL cannot be issued as an HTTP(S) request."""


def _strict_json_schema(schema: dict[str, Any]) -> dict[str, Any]:
    """Convert a Pydantic schema to the strict structured-output subset.

    This shape exists for the *request*: OpenAI-style ``json_schema`` mode wants
    every property required, no extra properties, and no unsupported keywords.
    It must never be used to validate what the model returns — see
    :meth:`_StreamingHTTPProvider._validate_structured_result`.
    """

    def convert(node: object) -> object:
        if isinstance(node, list):
            return [convert(item) for item in node]
        if not isinstance(node, dict):
            return node

        result: dict[str, Any] = {}
        if "$ref" in node and isinstance(node["$ref"], str):
            result["$ref"] = node["$ref"]
        if "anyOf" in node and isinstance(node["anyOf"], list):
            result["anyOf"] = [convert(item) for item in node["anyOf"]]
        elif "oneOf" in node and isinstance(node["oneOf"], list):
            result["anyOf"] = [convert(item) for item in node["oneOf"]]
        elif isinstance(node.get("type"), str):
            result["type"] = node["type"]
        elif isinstance(node.get("type"), list):
            result["anyOf"] = [
                {"type": item}
                for item in node["type"]
                if isinstance(item, str)
            ]

        if isinstance(node.get("enum"), list):
            result["enum"] = list(node["enum"])

        properties = node.get("properties")
        if isinstance(properties, dict):
            result["type"] = "object"
            result["properties"] = {
                str(name): convert(value) for name, value in properties.items()
            }
            result["required"] = [str(name) for name in properties]
            result["additionalProperties"] = False
        elif result.get("type") == "object":
            result["properties"] = {}
            result["required"] = []
            result["additionalProperties"] = False

        if result.get("type") == "array" and "items" in node:
            result["items"] = convert(node["items"])

        if isinstance(node.get("$defs"), dict):
            result["$defs"] = {
                str(name): convert(value) for name, value in node["$defs"].items()
            }
        return result

    converted = convert(schema)
    return converted if isinstance(converted, dict) else {}


def _parse_json_object_text(content: object) -> dict[str, Any]:
    if not isinstance(content, str) or not content.strip():
        raise ProviderResponseError("Provider response contains no JSON text")
    text = content.strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if lines and lines[0].lstrip().startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        text = "\n".join(lines).strip()
    try:
        result = json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start < 0 or end <= start:
            raise ProviderResponseError("Provider response does not contain a JSON object") from None
        try:
            result = json.loads(text[start : end + 1])
        except json.JSONDecodeError as exc:
            raise ProviderResponseError("Provider response contains invalid JSON") from exc
    if not isinstance(result, dict):
        raise ProviderResponseError("Structured result must be an object")
    return result


def _is_aliyun_responses_endpoint(base_url: str) -> bool:
    """Return whether ``base_url`` addresses Alibaba Cloud Model Studio Responses.

    Both the classic ``dashscope.aliyuncs.com/compatible-mode/v1`` origin and the
    newer workspace form ``{WorkspaceId}.cn-beijing.maas.aliyuncs.com/...`` live
    under ``aliyuncs.com``.  This is consulted only on the Responses protocol
    (``OpenAIResponsesProvider``), where Alibaba Cloud documents a
    ``reasoning.effort`` ``none`` tier that disables thinking; native OpenAI's
    ``api.openai.com`` never matches.
    """

    if not base_url:
        return False
    try:
        parsed = urlsplit(base_url.strip())
    except ValueError:
        return False
    host = (parsed.hostname or "").casefold()
    return bool(host) and host.endswith(".aliyuncs.com")


def _is_openai_origin(base_url: str) -> bool:
    """Return whether ``base_url`` addresses the official OpenAI API host.

    Only the Chat Completions payload shape depends on this: native OpenAI
    rejects the legacy ``max_tokens`` on reasoning models, so the output ceiling
    has to travel as ``max_completion_tokens`` there. Compatible gateways
    (DashScope/Qwen, DeepSeek, GLM, self-hosted) keep ``max_tokens``.
    """

    if not base_url:
        return False
    try:
        parsed = urlsplit(base_url.strip())
    except ValueError:
        return False
    host = (parsed.hostname or "").casefold()
    return bool(host) and (host == "openai.com" or host.endswith(".openai.com"))


def _cache_model(model_id: str) -> str:
    return model_id.strip().casefold().removeprefix("openai/")


# Reviewed wire defaults. Future generations and arbitrary private aliases
# require a declaration; do not assume a protocol extension from version order.
_INSTRUCTION_SUFFIX = frozenset({"gpt-6.2-sol", "gpt-6.3-astra"})
_CACHE_BREAKPOINTS = _INSTRUCTION_SUFFIX | {
    "gpt-5.6", "gpt-5.6-sol", "gpt-5.6-luna", "gpt-5.6-terra"
}
_X_SEARCH_FUNCTIONS = frozenset({"x_keyword_search", "x_semantic_search", "x_user_search", "x_thread_fetch"})


def _ordered_schema(value: Any) -> Any:
    """Canonicalize object order without changing list order or schema values."""
    if isinstance(value, dict):
        return {key: _ordered_schema(value[key]) for key in sorted(value)}
    if isinstance(value, list):
        return [_ordered_schema(item) for item in value]
    return value

def normalize_openai_api_base_url(base_url: str) -> str:
    """Return the documented ``/v1`` root for the official OpenAI hostname.

    Workspace configuration normally comes from the provider catalog and is
    already ``https://api.openai.com/v1``.  Normalizing the historical/root
    spelling here keeps both model discovery and the native Responses adapter
    on the documented API root without rewriting custom compatible endpoints.

    This stays pure (never raises): provider construction also routes through
    it, where a stored-but-unusable URL must not crash adapter wiring.
    Discovery validates the URL with :func:`validate_http_base_url` first.
    """

    normalized = base_url.strip().rstrip("/")
    try:
        parsed = urlsplit(normalized)
        hostname = (parsed.hostname or "").casefold()
    except ValueError:
        return normalized
    if (
        parsed.scheme == "https"
        and hostname == "api.openai.com"
        and parsed.path.rstrip("/") == ""
        and not parsed.query
        and not parsed.fragment
    ):
        return urlunsplit((parsed.scheme, parsed.netloc, "/v1", "", ""))
    return normalized


def validate_http_base_url(base_url: str) -> str:
    """Reject Base URLs that httpx could never issue as an HTTP(S) request.

    A missing scheme (``api.deepseek.com``) or a non-HTTP scheme used to crash
    discovery with ``httpcore.UnsupportedProtocol`` and turn a user input
    mistake into a backend 500.  Raises :class:`ProviderInvalidUrlError` so the
    service layer can map it to a clear 4xx instead.
    """

    normalized = base_url.strip().rstrip("/")
    if not normalized:
        raise ProviderInvalidUrlError("Provider base URL is missing")
    try:
        parsed = urlsplit(normalized)
    except ValueError:
        raise ProviderInvalidUrlError(
            f"Provider base URL is not a valid URL (got {normalized!r})"
        ) from None
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ProviderInvalidUrlError(
            f"Provider base URL must start with http:// or https:// (got {normalized!r})"
        )
    return normalized


def merge_provider_request_headers(
    *,
    api_key: str,
    extra_headers: dict[str, str] | None = None,
    accept: str = "application/json",
    authorization_scheme: str = "bearer",
) -> dict[str, str]:
    """Compose outbound Provider headers for official APIs and proxy stations.

    Custom headers are applied first so a relay may declare station-specific
    fields (for example ``X-Foo``). Credential headers always come from the
    workspace Secret Store afterwards and therefore cannot be overwritten by
    user-supplied values.
    """

    # API keys are paste artifacts: strip trailing whitespace/newlines so a
    # copied key never produces an invalid Authorization header that httpx/h11
    # rejects as a LocalProtocolError.
    api_key = api_key.strip()

    headers: dict[str, str] = {}
    if extra_headers:
        for raw_key, raw_value in extra_headers.items():
            key = str(raw_key).strip()
            value = str(raw_value).strip()
            if not key or not value:
                continue
            # Reject credential smuggling through the custom-header surface.
            if key.casefold() in {
                "authorization",
                "x-api-key",
                "api-key",
                "proxy-authorization",
            }:
                continue
            headers[key] = value
    headers["Accept"] = accept
    if authorization_scheme == "anthropic":
        headers["x-api-key"] = api_key
        headers.setdefault("anthropic-version", "2023-06-01")
    else:
        headers["Authorization"] = f"Bearer {api_key}"
    return headers


def discover_remote_models(
    *,
    base_url: str,
    api_key: str,
    transport: httpx.BaseTransport | None = None,
    timeout_seconds: float = 15.0,
    extra_headers: dict[str, str] | None = None,
) -> list[str]:
    validate_http_base_url(base_url)
    normalized_base_url = normalize_openai_api_base_url(base_url)
    try:
        with httpx.Client(
            headers=merge_provider_request_headers(
                api_key=api_key,
                extra_headers=extra_headers,
            ),
            timeout=timeout_seconds,
            transport=transport,
        ) as client:
            response = client.get(f"{normalized_base_url}/models")
    except httpx.TimeoutException as exc:
        raise ProviderTimeoutError("Provider model discovery timed out") from exc
    except httpx.HTTPError as exc:
        # Transport-level failures after URL validation (connection refused,
        # DNS, resets); without this catch they would escape as a raw 500.
        # Protocol-less URLs are rejected earlier by validate_http_base_url.
        raise ProviderHTTPError(f"Provider model discovery failed: {exc}") from exc
    if not response.is_success:
        raise ProviderHTTPError(
            f"Provider returned HTTP {response.status_code}",
            status_code=response.status_code,
        )
    try:
        payload = response.json()
    except json.JSONDecodeError as exc:
        raise ProviderResponseError("Provider returned non-JSON model discovery data") from exc
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, list):
        raise ProviderResponseError("Provider model discovery response has no data array")
    model_ids = [item.get("id") for item in data if isinstance(item, dict)]
    if any(not isinstance(model_id, str) or not model_id.strip() for model_id in model_ids):
        raise ProviderResponseError("Provider returned an invalid model identifier")
    return sorted({model_id.strip() for model_id in model_ids})


class _ReusableHTTPClient:
    """Keep one httpx.Client alive while preserving ``with`` call sites.

    The context-manager protocol is intentionally a no-op for exit so provider
    adapters can continue using ``with self._client() as client`` without
    tearing down the connection pool between Agent tool rounds.
    """

    def __init__(self, client: httpx.Client) -> None:
        self._client = client

    def __enter__(self) -> "_ReusableHTTPClient":
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> bool:
        return False

    def __getattr__(self, name: str) -> Any:
        return getattr(self._client, name)


class _StreamingHTTPProvider:
    available = True
    remote_capability = True
    _cache_lock = Lock()
    _cache_rejections: dict[tuple[str, str], float] = {}

    def _cache_breakpoints(self) -> bool:
        return _is_openai_origin(self.base_url) and self.capabilities.get(
            "prompt_cache_breakpoints", _cache_model(self.model_id) in _CACHE_BREAKPOINTS
        ) is True

    def _continuation_scope(self) -> str:
        # Only a digest is kept with private, provider-owned conversation state.
        scope = [self.provider_id, self.provider_type, self.base_url, self.model_id,
                 self.api_key, self.extra_headers, self.capabilities.get("connection_revision")]
        return sha256(json.dumps(scope, sort_keys=True).encode()).hexdigest()

    def bind_prompt_cache_scope(self, workspace_id: str, actor_id: str, session_id: str) -> None:
        # On the newer public API, the key partitions reuse, rather than helping
        # route it. Share identical prefixes across chats of the same user.
        user_partition = self._cache_breakpoints()
        partition = None if user_partition else session_id
        scope = json.dumps((workspace_id, actor_id, partition, self.provider_id, self.model_id))
        self.prompt_cache_key = "lg-" + sha256(scope.encode()).hexdigest()[:40]
        from app.providers.remote.prompt_cache_diagnostics import fingerprint

        self._prompt_cache_diagnostic_scope = fingerprint([workspace_id, actor_id, session_id])

    def _stream_request(self, client, url, payload):
        self._check_request_bytes(payload)
        return client.stream("POST", url, json=payload)

    def _check_request_bytes(self, payload):
        from app.providers.request_budget import json_request_size, request_byte_limit
        limit = request_byte_limit(getattr(self, "capabilities", {}))
        if limit:
            size = json_request_size(payload)
            if size > limit:
                raise ProviderPayloadTooLargeError(size, limit)

    @contextmanager
    def _agent_stream(self, client: httpx.Client, protocol: str, payload: dict[str, Any]):
        # Scope is bound once per chat, not per tool round. Never add this
        # optional extension to unrelated gateways or non-agent API calls.
        path = 'responses' if protocol == 'responses' else 'chat/completions'
        key = getattr(self, 'prompt_cache_key', None)
        default_probe = protocol == "responses" or _cache_model(self.model_id) == "gpt-6.3-astra"
        eligible = bool(
            key and self.capabilities.get("prompt_cache_key", default_probe) is True
            and not _is_openai_origin(self.base_url) and self.provider_type != "codex_chatgpt"
        )
        negotiation = (self._continuation_scope(), protocol)
        with self._cache_lock:
            rejected = self._cache_rejections.get(negotiation, 0) > monotonic()
        probe = bool(eligible and not rejected)
        while True:
            wire = {**payload, 'prompt_cache_key': key} if probe else payload
            with self._stream_request(client, f'{self.base_url}/{path}', wire) as response:
                # Only retry explicit validation failures before any SSE output.
                if probe and response.status_code in (400, 422):
                    detail = response.read()[:8192].lower()
                    if b'prompt_cache_key' in detail and any(marker in detail for marker in (
                        b'unsupported', b'not supported', b'unknown', b'unrecognized',
                        b'not allowed', b'not permitted', b'extra_forbidden', b'unexpected',
                    )):
                        rejected = True
                        with self._cache_lock:
                            if len(self._cache_rejections) >= 256:
                                self._cache_rejections.pop(next(iter(self._cache_rejections)))
                            self._cache_rejections[negotiation] = monotonic() + 900
                        probe = False
                        continue
                self._observe_prompt_cache(protocol, wire)
                if eligible and isinstance(self.last_prompt_cache_diagnostics, dict):
                    self.last_prompt_cache_diagnostics.update(
                        cache_key_sent='prompt_cache_key' in wire,
                        cache_key_fallback=bool(eligible and rejected),
                    )
                yield response
                return

    def _observe_prompt_cache(self, protocol: str, payload: dict[str, Any]) -> None:
        scope = getattr(self, "_prompt_cache_diagnostic_scope", None)
        self.last_prompt_cache_diagnostics = None
        if scope:
            from app.providers.remote.prompt_cache_diagnostics import observe_request

            try:
                self.last_prompt_cache_diagnostics = observe_request(
                    scope, (self.provider_id, self.base_url), protocol, payload,
                )
            except (TypeError, ValueError, RecursionError):
                # An observation must never change request/transport behavior.
                logger.debug("Could not fingerprint the model request", exc_info=False)

    def __init__(
        self,
        *,
        provider_id: str,
        provider_type: str = "openai_compatible_chat",
        model_id: str,
        base_url: str,
        api_key: str,
        transport: httpx.BaseTransport | None = None,
        timeout_seconds: float = 60.0,
        context_window_tokens: int = 128_000,
        max_output_tokens: int = 4_096,
        call_options: ModelCallOptions | None = None,
        supports_image_input: bool = False,
        image_input_mode: str = "auto",
        capabilities: dict[str, Any] | None = None,
        extra_headers: dict[str, str] | None = None,
        authorization_scheme: str = "bearer",
    ) -> None:
        self.provider_id = provider_id
        self.provider_type = provider_type
        self.model_id = model_id
        self.base_url = normalize_openai_api_base_url(base_url)
        self.api_key = api_key
        self.transport = transport
        self.timeout_seconds = timeout_seconds
        self.context_window_tokens = context_window_tokens
        self.max_output_tokens = max_output_tokens
        self.call_options = call_options
        self.thinking_mode = call_options.thinking_mode if call_options else "off"
        self.actual_reasoning_effort = (
            call_options.actual_reasoning_effort if call_options else None
        )
        self.search_route = call_options.search_route if call_options else "disabled"
        self.last_sources: list[dict[str, str]] = []
        self.last_usage: ProviderUsage = {}
        self.last_request_id: str | None = None
        # This is a workspace-confirmed model capability, not an inference from
        # a provider family.  A provider can expose text-only and vision models
        # under the same endpoint.
        self.supports_image_input = supports_image_input
        self.image_input_mode = image_input_mode or "auto"
        self.capabilities = dict(capabilities or {})
        # Protocol support is necessary but not sufficient: the selected model
        # can explicitly lack tools even when its provider implements them.
        self.supports_agent_tools = (
            getattr(type(self), "supports_agent_tools", False)
            and self.capabilities.get("supports_agent_tools") is not False
        )
        self.supports_video_input = (
            self.capabilities.get("supports_video_input") is True
        )
        self.extra_headers = dict(extra_headers or {})
        self.authorization_scheme = authorization_scheme
        self._http_client: httpx.Client | _ReusableHTTPClient | None = None
        self.last_image_results: list[dict[str, Any]] = []
        self._native_image_search_unsupported: bool = False

    def _client(self) -> ContextManager[httpx.Client | _ReusableHTTPClient]:
        if self.transport is None:
            return lease_client(self, self._request_headers())
        if self._http_client is None:
            self._http_client = _ReusableHTTPClient(self._build_http_client())
        return self._http_client

    def reset_transport(self) -> None:
        """Discard the connection pool after a failed streaming connection."""
        discard_client(self)

    def _request_headers(self):
        return merge_provider_request_headers(
            api_key=self.api_key, extra_headers=self.extra_headers, accept="text/event-stream",
            authorization_scheme=self.authorization_scheme,
        )

    def _build_http_client(self) -> httpx.Client:
        return httpx.Client(
            headers=self._request_headers(),
            timeout=self.timeout_seconds,
            transport=self.transport,
        )

    @staticmethod
    def _text_deltas(content: str, max_chars: int = 24) -> Iterable[str]:
        """Cap provider-coalesced text without delaying genuine token deltas.

        Most upstreams already emit one or a few tokens. Some compatible
        gateways buffer a sentence or paragraph into one SSE event; slicing
        only those oversized deltas keeps the browser cadence responsive while
        preserving exact Unicode text and durable event ordering.
        """

        for offset in range(0, len(content), max_chars):
            yield content[offset : offset + max_chars]

    def _post_json(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        # Usage and request IDs describe exactly one provider invocation.  Clear
        # them before the request so an early timeout/transport failure cannot
        # accidentally reuse metadata from a previous successful call.
        self.last_usage = {}
        self.last_request_id = None
        self._check_request_bytes(payload)
        try:
            with self._client() as client:
                response = client.post(f"{self.base_url}/{path.lstrip('/')}", json=payload)
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutError("Provider structured generation timed out") from exc
        self._raise_for_status(response)
        self.last_request_id = response.headers.get("x-request-id")
        try:
            data = response.json()
        except json.JSONDecodeError as exc:
            raise ProviderResponseError("Provider returned non-JSON generation data") from exc
        if not isinstance(data, dict):
            raise ProviderResponseError("Provider generation response must be an object")
        return data

    def _apply_call_options(self, payload: dict[str, Any], *, responses: bool) -> dict[str, Any]:
        if not self.supports_agent_tools and any(
            isinstance(tool, dict) and tool.get("type", "function") == "function"
            for tool in payload.get("tools") or []
        ):
            raise ProviderResponseError("The selected model does not support Agent tools")
        # All request constructors (including native DeepSeek's streaming path)
        # pass here. Keep the output ceiling independent of thinking options.
        payload = self._apply_output_budget(payload, responses=responses)
        if self.capabilities.get("prompt_cache_key") is not False and _is_openai_origin(self.base_url):
            cache_key = getattr(self, "prompt_cache_key", None)
            if isinstance(cache_key, str) and cache_key.strip():
                payload.setdefault("prompt_cache_key", cache_key.strip()[:64])
        options = self.call_options
        if options is None:
            return payload
        actual = options.actual_reasoning_effort
        thinking_mode = options.thinking_mode
        if thinking_mode == "off" and responses and _is_aliyun_responses_endpoint(
            self.base_url
        ):
            # Alibaba Cloud Model Studio's Responses-compatible endpoint exposes
            # ``none`` as the lowest reasoning.effort tier and documents it as
            # the way to disable thinking (it also outranks ``enable_thinking``).
            # Send the endpoint's explicit off tier for legacy snapshots that
            # predate it. Other endpoints use their declared mapping below;
            # models.dev may also declare none for individual OpenAI models.
            payload["reasoning"] = {"effort": "none"}
        elif actual is not None and options.reasoning_parameter in {
            "reasoning_effort",
            "reasoning.effort",
        }:
            if responses or options.reasoning_parameter == "reasoning.effort":
                payload["reasoning"] = {"effort": actual}
            else:
                payload["reasoning_effort"] = actual
        elif responses and options.reasoning_parameter not in {"reasoning_effort", "reasoning.effort"} and (
            actual is not None or options.provider_options
        ):
            raise ProviderResponseError(
                "Responses requires a reasoning.effort mapping; the configured private thinking control cannot be silently omitted"
            )
        if not responses:
            payload.update(options.provider_options)
        if responses and options.native_web_search:
            raw_tools = payload.get("tools")
            tools = list(raw_tools) if isinstance(raw_tools, list) else []
            use_image_search = self.capabilities.get("native_image_search_inline") is True and self._supports_responses_image_search()
            if not any(
                isinstance(item, dict) and item.get("type") == "web_search"
                for item in tools
            ):
                web_tool: dict[str, Any] = {"type": "web_search"}
                if use_image_search:
                    max_images = self.capabilities.get("native_image_search_max_results", 6)
                    try:
                        max_images = max(1, min(int(max_images), 12))
                    except (TypeError, ValueError):
                        max_images = 6
                    web_tool["search_content_types"] = ["image", "text"]
                    web_tool["image_settings"] = {
                        "max_results": max_images,
                        "caption": True,
                    }
                tools.append(web_tool)
            payload["tools"] = tools
            if use_image_search:
                include = list(payload.get("include") or []) if isinstance(payload.get("include"), list) else []
                if "web_search_call.results" not in include:
                    include.append("web_search_call.results")
                payload["include"] = include
        return payload

    def _supports_x_search(self) -> bool:
        endpoint = urlsplit(self.base_url)
        return endpoint.scheme == "https" and endpoint.hostname in {"api.grok.com", "api.x.ai"}

    def _supports_responses_image_search(self) -> bool:
        if getattr(self, "_native_image_search_unsupported", False):
            return False
        explicit = self.capabilities.get("native_image_search")
        if explicit is False:
            return False
        if explicit is True:
            return True
        return _is_openai_origin(self.base_url)

    @staticmethod
    def _payload_uses_responses_image_search(payload: dict[str, Any]) -> bool:
        tools = payload.get("tools")
        if isinstance(tools, list):
            for item in tools:
                if isinstance(item, dict) and item.get("type") == "web_search" and (
                    "search_content_types" in item or "image_settings" in item
                ):
                    return True
        include = payload.get("include")
        return isinstance(include, list) and "web_search_call.results" in include

    @staticmethod
    def _strip_responses_image_search(payload: dict[str, Any]) -> dict[str, Any]:
        stripped = dict(payload)
        tools = stripped.get("tools")
        if isinstance(tools, list):
            next_tools = []
            for item in tools:
                if isinstance(item, dict) and item.get("type") == "web_search":
                    next_tools.append(
                        {
                            k: v
                            for k, v in item.items()
                            if k not in {"search_content_types", "image_settings"}
                        }
                    )
                else:
                    next_tools.append(item)
            stripped["tools"] = next_tools
        include = stripped.get("include")
        if isinstance(include, list):
            next_include = [item for item in include if item != "web_search_call.results"]
            if next_include:
                stripped["include"] = next_include
            else:
                stripped.pop("include", None)
        return stripped

    @staticmethod
    def _is_image_search_compat_error(exc: ProviderHTTPError) -> bool:
        status = getattr(exc, "status_code", None)
        if status not in {400, 422}:
            return False
        message = str(exc).casefold()
        return any(
            token in message
            for token in (
                "search_content_types",
                "image_settings",
                "web_search_call.results",
                "unknown parameter",
                "unrecognized",
                "unsupported",
                "include",
            )
        )

    def _audit_thinking_off(self) -> None:
        """L3 不变量：本轮意图 = ``off``，上游却仍在思考 ⇒ 违约。**fail-loud，不 fail-closed**。

        这是"关闭思考"这条链上**唯一不依赖方言表**的一环：字段有没有发对、网关认不认、
        厂商有没有偷改默认值，全部用上游自己回的 usage 对账。真机事故（2026-09-18）：
        ``enable_thinking=False`` 发给 DeepSeek 官方被忽略，官方照样返回 398 个
        reasoning token、首字晚 2.58 s——当时没有任何一处会喊出来，只能靠人肉翻日志。
        自研适配器家族（chat / agent / 批量）共用 ``_StreamingHTTPProvider``，
        所以这里一处即可覆盖这三条链路；语音链路走 pipecat，另有自己的接入点。
        """

        options = getattr(self, "call_options", None)
        if options is None:
            return
        try:
            usage = getattr(self, "last_usage", None) or {}
            verdict = thinking_off_verdict(
                intent_off=getattr(options, "thinking_mode", None) == "off",
                reasoning_tokens=usage.get("reasoning_tokens"),
            )
            if verdict is None or not verdict.violated:
                return
            logger.warning(
                "%s ignored thinking=off: %s (model=%s, provider_options=%s)",
                type(self).__name__,
                verdict.detail,
                getattr(self, "model_id", "?"),
                getattr(options, "provider_options", None),
            )
        except Exception:
            # 观测绝不允许影响一次真实请求：这里在 finally 里跑，抛出去会盖掉原异常。
            logger.debug("thinking-off audit failed", exc_info=True)

    def _apply_output_budget(self, payload: dict[str, Any], *, responses: bool) -> dict[str, Any]:
        """Ask for the model's full output budget instead of the gateway default.

        Structured teaching content is long (a 试卷 carries prompt, options, answer
        key, rubric and explanation per question, and a thinking model spends part
        of the same budget on reasoning). When the request omits the cap, upstream
        defaults — 4096 tokens on several gateways, including the Qwen catalog —
        truncate the JSON, and a truncated reply fails structural validation no
        matter how often it is retried. The number sent is the same
        ``max_output_tokens`` this workspace already bills against, so the ceiling
        never disagrees with the cost estimate.

        Field name follows the endpoint contract: Responses uses
        ``max_output_tokens``; native OpenAI Chat Completions rejects the legacy
        ``max_tokens`` on reasoning models and accepts ``max_completion_tokens``
        everywhere; every other compatible gateway (DashScope/Qwen, DeepSeek, GLM)
        takes ``max_tokens``. A caller that already chose a cap keeps it.
        """
        options = self.call_options
        if options is not None and any(
            key in options.provider_options
            for key in ("max_tokens", "max_completion_tokens", "max_output_tokens")
        ):
            return payload
        budget = int(getattr(self, "max_output_tokens", 0) or 0)
        if budget <= 0:
            return payload
        if responses:
            payload.setdefault("max_output_tokens", budget)
        elif _is_openai_origin(self.base_url):
            payload.setdefault("max_completion_tokens", budget)
        else:
            payload.setdefault("max_tokens", budget)
        return payload

    @staticmethod
    def _validate_structured_result(
        result: object,
        schema: dict[str, Any],
    ) -> dict[str, Any]:
        """Structurally sanity-check the model's JSON.

        Validate against the *authored* schema (what the caller asked for), never
        the strict request variant: the strict shape marks fields that carry
        defaults as ``required`` and forbids extra properties, so a perfectly
        usable answer — an omitted empty ``rubric_points`` array, or one extra
        explanation key — would be rejected and the caller left with an opaque
        "structured generation failed" after the retries. Semantics stay with
        the caller's Pydantic model; this is only a structural gate.
        """
        if not isinstance(result, dict):
            raise ProviderResponseError("Structured result must be an object")
        try:
            Draft202012Validator.check_schema(schema)
            Draft202012Validator(schema).validate(result)
        except SchemaError as exc:
            raise ProviderResponseError("Configured structured output schema is invalid") from exc
        except ValidationError as exc:
            location = ".".join(str(part) for part in exc.absolute_path) or "$"
            raise ProviderResponseError(
                f"Structured result does not match the declared schema at {location}"
            ) from exc
        return result

    @staticmethod
    def _raise_for_status(response: httpx.Response) -> None:
        if response.is_success:
            return
        request_id = response.headers.get("x-request-id") or response.headers.get("request-id")
        try:
            # Streaming responses (``client.stream``) have an unread body here;
            # accessing ``.text`` without ``read()`` raises httpx.ResponseNotRead.
            response.read()
            detail = response.text[:500]
        except (httpx.HTTPError, httpx.StreamError):
            detail = "<error body unavailable>"
        raise ProviderHTTPError(
            f"Provider returned HTTP {response.status_code}; request_id={request_id}; body={detail}",
            status_code=response.status_code,
        )

    @staticmethod
    def _sse_events(response: httpx.Response) -> Iterable[dict[str, Any] | None]:
        """Accept complete JSON-per-line relays as well as multi-line SSE data."""
        partial: list[str] = []
        lines = response.iter_lines()
        trace = turn_latency.current.get()
        for line in lines:
            if trace is not None:
                trace.mark("first_sse_line")
                attempt = response.request.extensions.get("lg_timing")
                if attempt is not None:
                    with trace.lock:
                        attempt["first_line"] = trace.elapsed()
                trace = None
            if not line and partial:
                raise ProviderResponseError("Provider returned invalid SSE JSON")
            if not line.startswith("data:"):
                continue
            data = line[5:].removeprefix(" ")
            if not partial and data.strip() == "[DONE]":
                # Only advance the decoder to EOF when HTTP/1.1 framing proves
                # all bytes have arrived. Chunked, truncated and HTTP/2 streams
                # must never wait for another network read after [DONE].
                if (response.http_version == "HTTP/1.1" and not response.is_closed
                        and "transfer-encoding" not in response.headers
                        and response.headers.get("content-length") == str(response.num_bytes_downloaded)):
                    for _ in lines:
                        pass
                yield None
                return
            if not data.strip() and not partial:
                continue
            partial.append(data)
            try:
                payload = json.loads("\n".join(partial))
            except json.JSONDecodeError:
                continue
            partial.clear()
            if not isinstance(payload, dict):
                raise ProviderResponseError("Provider returned an invalid SSE event")
            yield payload
        if partial:
            raise ProviderResponseError("Provider returned invalid SSE JSON")

    @classmethod
    def _sse_payloads(cls, response: httpx.Response) -> Iterable[dict[str, Any]]:
        return (event for event in cls._sse_events(response) if event is not None)

    def _tool_schemas(self, tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
        native = self.capabilities.get("native_tool_schema", _is_openai_origin(self.base_url))
        return sanitize_tool_definitions(tools, preserve_schema=native is True)

    def _validate_media(self, messages: list[ProviderChatMessage]) -> None:
        if not any(m.content_parts for m in messages):
            return
        from app.providers.remote.media_input import audio_transport, video_transport

        for message in messages:
            for part in message.content_parts:
                if part.get("type") == "input_audio" and audio_transport(self) != "input_audio":
                    raise ProviderResponseError("This model transport does not accept native audio")
                if part.get("type") == "input_video" and not video_transport(self):
                    raise ProviderResponseError("This model transport does not accept native video")
                if part.get("type") == "input_video_reference" and video_transport(self) != "hosted":
                    raise ProviderResponseError("This model transport does not accept hosted video references")


class OpenAIResponsesProvider(_StreamingHTTPProvider):
    """OpenAI-native Responses adapter using the Responses SSE protocol.

    Unlike Chat Completions, stateless Responses continuations must replay the
    previous ``response.output`` items.  In particular, reasoning items have
    opaque encrypted continuation state and cannot be reconstructed from a
    visible summary.  The adapter therefore exposes the completed output items
    through :class:`ProviderStreamEvent` and consumes them from
    :class:`ProviderChatMessage` unchanged.
    """

    supports_structured_chat = True
    supports_agent_tools = True

    def __init__(self, *, provider_type: str = "openai_responses", **kwargs: Any) -> None:
        super().__init__(provider_type=provider_type, **kwargs)

    @property
    def supports_stable_turn_time(self) -> bool:
        # The real-gateway comparison found no extra cache reads from
        # replaying timestamps. Keep the experiment opt-in per provider.
        return (self.capabilities.get("prompt_cache_replay_turn_time") is True
                and self.capabilities.get("prompt_cache_key") is not False)

    # Provider instances are recreated between turns. Remember only successful
    # relay negotiations, and periodically recheck after gateway upgrades.
    _developer_relays: dict[tuple[str, str, str], float] = {}
    _relay_lock = Lock()

    def _relay_role_key(self, messages: list[ProviderChatMessage]) -> tuple[str, str, str] | None:
        if _is_openai_origin(self.base_url) or self.provider_type == "codex_chatgpt":
            return None
        if not any(m.role == "system" and not m.response_items for m in messages):
            return None
        return self.provider_id, self._continuation_scope(), self.model_id

    def _remember_developer_relay(self, key: tuple[str, str, str]) -> None:
        with self._relay_lock:
            if len(self._developer_relays) >= 256:
                self._developer_relays.pop(next(iter(self._developer_relays)))
            self._developer_relays[key] = monotonic() + 3600

    def _response_chat_context(
        self, messages: list[ProviderChatMessage], *, relay_developer: bool = False
    ) -> dict[str, Any]:
        official_api = _is_openai_origin(self.base_url)
        breakpoints = self._cache_breakpoints()
        suffix = relay_developer or (official_api and self.capabilities.get(
            "responses_instructions_suffix", _cache_model(self.model_id) in _INSTRUCTION_SUFFIX
        ) is True)
        if not relay_developer and not breakpoints and self.provider_type != "codex_chatgpt":
            return {"input": self._response_input_from_messages(messages)}
        input_messages: list[ProviderChatMessage] = []
        instructions: list[str] = []
        for message in messages:
            if (suffix and message.role == "system" and message.context_kind == "turn_runtime_policy"
                    and not message.content_parts and not message.response_items):
                if message.content:
                    instructions.append(message.content)
            else:
                input_messages.append(message)
        items = self._response_input_from_messages(input_messages, developer_roles=True)
        context: dict[str, Any] = {"input": items}
        if breakpoints:
            fixed_count = 0
            for message in input_messages:
                if (message.role != "system" or message.context_kind is not None
                        or message.response_items or message.content_parts or not message.content):
                    break
                fixed_count += 1
            if fixed_count:
                # The shared policy can be written on its own. Keep implicit
                # caching enabled for growing history and tool continuations.
                items[fixed_count - 1]["content"][0]["prompt_cache_breakpoint"] = {"mode": "explicit"}
                context["prompt_cache_options"] = {"mode": "implicit"}
        if instructions:
            context["instructions"] = "\n\n".join(instructions)
        return context

    @staticmethod
    def _usage_from_response(response: object) -> ProviderUsage:
        usage = response.get("usage") if isinstance(response, dict) else None
        if not isinstance(usage, dict):
            return {}
        cost = usage.get("cost_amount", usage.get("cost"))
        result: ProviderUsage = {}
        if cost is not None:
            result["cost_amount"] = str(cost)
            currency = usage.get("cost_currency", usage.get("currency"))
            if currency is not None:
                result["cost_currency"] = str(currency)
        tool_counts = usage.get("server_side_tool_usage_details")
        for key in ("x_posts_fetched", "x_users_fetched"):
            count = tool_counts.get(key) if isinstance(tool_counts, dict) else usage.get(key)
            if type(count) is int and count >= 0:
                result[key] = count
        if usage.get("input_tokens") is None or usage.get("output_tokens") is None:
            return result
        input_details = usage.get("input_tokens_details")
        input_details = input_details if isinstance(input_details, dict) else {}
        prompt_details = usage.get("prompt_tokens_details")
        prompt_details = prompt_details if isinstance(prompt_details, dict) else {}
        output_details = usage.get("output_tokens_details")
        output_details = output_details if isinstance(output_details, dict) else {}
        result.update({
            "input_tokens": int(usage["input_tokens"]),
            "output_tokens": int(usage["output_tokens"]),
            "reasoning_tokens": int(output_details.get("reasoning_tokens") or 0),
        })
        sources = (input_details, prompt_details, usage)

        def count(*keys: str) -> int | None:
            return read_cache_count(result, *(source.get(key) for source in sources for key in keys))

        read = count("cached_tokens", "cached_input_tokens", "cache_read_input_tokens", "prompt_cache_hit_tokens")
        if read is not None:
            result["cached_input_tokens"] = read
        miss = count("prompt_cache_miss_tokens")
        if miss is not None:
            result["uncached_input_tokens"] = miss
        total = count("cache_write_tokens", "cache_creation_input_tokens")
        detail = next((details[key] for details in sources
                       for key in ("cache_write_tokens_details", "cache_creation")
                       if isinstance(details.get(key), dict)), {})
        parts = {}
        for ttl in ("30m", "12h", "5m", "1h"):
            aliases = (f"ttl_{ttl}_tokens", ttl, f"{ttl}_tokens",
                       f"cache_write_{ttl}_tokens", f"ephemeral_{ttl}_input_tokens")
            part = read_cache_count(result, *(detail.get(key) for key in aliases))
            if part is not None:
                parts[ttl] = part
        if parts:
            result["cache_write_tokens_by_ttl"] = parts
            if total is None:
                total = sum(parts.values())
        if total is not None:
            result["cache_creation_input_tokens"] = int(total)
        return result

    @staticmethod
    def _response_items(response: object) -> list[dict[str, Any]]:
        if not isinstance(response, dict):
            return []
        raw_items = response.get("output")
        if raw_items is None:
            return []
        if not isinstance(raw_items, list) or any(
            not isinstance(item, dict) for item in raw_items
        ):
            raise ProviderResponseError("Responses completion output must be an item array")
        # The caller persists these exact provider-owned values for the next
        # stateless request.  Do not mutate or rebuild them from visible text.
        return deepcopy(raw_items)

    @staticmethod
    def _response_function_call(item: dict[str, Any]) -> dict[str, Any] | None:
        if item.get("type") != "function_call":
            return None
        call_id = item.get("call_id")
        name = item.get("name")
        arguments = item.get("arguments")
        if not isinstance(call_id, str) or not call_id:
            raise ProviderResponseError("Responses function call has no call_id")
        if not isinstance(name, str) or not name:
            raise ProviderResponseError("Responses function call has no name")
        if not isinstance(arguments, str):
            raise ProviderResponseError("Responses function call has invalid arguments")
        return {
            "id": call_id,
            "type": "function",
            "function": {"name": name, "arguments": arguments},
        }

    @classmethod
    def _tool_calls_from_response_items(
        cls,
        response_items: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        tool_calls: list[dict[str, Any]] = []
        seen_call_ids: set[str] = set()
        for item in response_items:
            tool_call = cls._response_function_call(item)
            if tool_call is None or tool_call["id"] in seen_call_ids:
                continue
            seen_call_ids.add(tool_call["id"])
            tool_calls.append(tool_call)
        return tool_calls

    @staticmethod
    def _response_tool_definitions(tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Convert the existing Chat Completions function shape to Responses."""

        definitions: list[dict[str, Any]] = []
        for raw_tool in tools:
            if not isinstance(raw_tool, dict) or raw_tool.get("type") != "function":
                raise ProviderResponseError(
                    "Responses structured chat only accepts function tool definitions"
                )
            source = raw_tool.get("function")
            if not isinstance(source, dict):
                # Accept an already-normalized Responses definition as well.
                source = raw_tool
            name = source.get("name")
            parameters = source.get("parameters")
            if not isinstance(name, str) or not name.strip():
                raise ProviderResponseError("Responses function tool has no name")
            if not isinstance(parameters, dict):
                raise ProviderResponseError("Responses function tool has no JSON schema")
            definition: dict[str, Any] = {
                "type": "function",
                "name": name,
                "parameters": parameters,
            }
            description = source.get("description")
            if isinstance(description, str) and description:
                definition["description"] = description
            strict = source.get("strict")
            definition["strict"] = strict if isinstance(strict, bool) else False
            definitions.append(definition)
        return definitions

    @staticmethod
    def _legacy_function_call_item(raw_tool_call: dict[str, Any]) -> dict[str, Any]:
        """Turn a Chat-Completions tool-call history entry into a Responses item."""

        function = raw_tool_call.get("function")
        if not isinstance(function, dict):
            raise ProviderResponseError("Historical function call has no function payload")
        call_id = raw_tool_call.get("id") or raw_tool_call.get("call_id")
        name = function.get("name")
        arguments = function.get("arguments")
        if not isinstance(call_id, str) or not call_id:
            raise ProviderResponseError("Historical function call has no call id")
        if not isinstance(name, str) or not name:
            raise ProviderResponseError("Historical function call has no name")
        if not isinstance(arguments, str):
            raise ProviderResponseError("Historical function call has invalid arguments")
        return {
            "type": "function_call",
            "call_id": call_id,
            "name": name,
            "arguments": arguments,
        }

    @classmethod
    def _response_input_from_messages(
        cls,
        messages: list[ProviderChatMessage],
        *,
        developer_roles: bool = False,
    ) -> list[dict[str, Any]]:
        """Build stateless Responses ``input`` without losing opaque output items."""

        input_items: list[dict[str, Any]] = []
        for message in messages:
            if message.response_items and not any(
                isinstance(item, dict) and item.get("type") in {"lg_chat_extensions", "lg_anthropic_blocks"}
                for item in message.response_items
            ):
                if any(not isinstance(item, dict) for item in message.response_items):
                    raise ProviderResponseError("Historical response_items must be objects")
                # A native output already contains its assistant text, reasoning
                # item(s), and any function calls in exact provider order.
                input_items.extend(deepcopy(message.response_items))
                continue
            if message.role == "tool":
                if not message.tool_call_id:
                    raise ProviderResponseError("Tool history entry has no tool call id")
                input_items.append(
                    {
                        "type": "function_call_output",
                        "call_id": message.tool_call_id,
                        "output": message.content or "",
                    }
                )
                continue
            if message.role == "assistant":
                if message.content is not None:
                    input_items.append(
                        {
                            "type": "message",
                            "role": "assistant",
                            "content": message.content,
                        }
                    )
                for tool_call in message.tool_calls:
                    if not isinstance(tool_call, dict):
                        raise ProviderResponseError("Historical tool call must be an object")
                    input_items.append(cls._legacy_function_call_item(tool_call))
                # ``reasoning_content`` is intentionally not synthesized into a
                # reasoning item. Only raw provider output can carry the opaque
                # encrypted state required for a correct Responses continuation.
                continue
            role = "developer" if developer_roles and message.role == "system" else message.role
            if message.content_parts or (role == "developer" and message.content):
                content: list[dict[str, Any]] = []
                if message.content:
                    content.append({"type": "input_text", "text": message.content})
                for part in message.content_parts:
                    if part.get("type") == "image_url":
                        image = legacy_chat_image(part)
                        content.append({"type": "input_image", "image_url": image.pop("url"), **image})
                        continue
                    if part.get("type") == "input_audio":
                        from app.providers.remote.media_input import audio_data_url

                        content.append({"type": "input_audio", "audio_url": audio_data_url(part)})
                        continue
                    if part.get("type") == "input_video_reference":
                        if not part.get("file_id") or part.get("execution") != "server":
                            raise ProviderResponseError("Video reference requires a server file ID")
                        content.append({"type": "input_video_reference", "execution": "server", "file_id": part["file_id"]})
                        continue
                    if part.get("type") == "input_video":
                        url = part.get("video_url")
                        if not isinstance(url, str) or not url.startswith("data:video/"):
                            raise ProviderResponseError("Video input must be a data:video URL")
                        video = {"type": "input_video", "video_url": url}
                        if type(part.get("fps")) in (int, float):
                            video["fps"] = max(0.1, min(float(part["fps"]), 10.0))
                        content.append(video)
                        continue
                    if part.get("type") != "input_image":
                        raise ProviderResponseError(f"Unsupported Responses content part: {part.get('type')}")
                    image_url = part.get("image_url")
                    if not isinstance(image_url, str) or not image_url.startswith("data:image/"):
                        raise ProviderResponseError("Image input must be a data:image URL")
                    image_part: dict[str, Any] = {
                        "type": "input_image",
                        "image_url": image_url,
                    }
                    detail = part.get("detail")
                    if detail in {"low", "high", "auto"}:
                        image_part["detail"] = detail
                    content.append(image_part)
                input_items.append(
                    {
                        "type": "message",
                        "role": role,
                        "content": content,
                    }
                )
            else:
                input_items.append(
                    {
                        "type": "message",
                        "role": role,
                        "content": message.content or "",
                    }
                )
        return input_items

    @staticmethod
    def _merge_function_call_stream_event(
        aggregates: dict[str, dict[str, Any]],
        event: dict[str, Any],
    ) -> None:
        """Accumulate function-call SSE deltas until their response completes."""

        event_type = event.get("type")
        raw_item = event.get("item")
        if event_type in {"response.output_item.added", "response.output_item.done"}:
            if not isinstance(raw_item, dict) or raw_item.get("type") != "function_call":
                return
            item_id = raw_item.get("id") or raw_item.get("call_id")
            if not isinstance(item_id, str) or not item_id:
                raise ProviderResponseError("Responses function call item has no id")
            aggregate = aggregates.setdefault(
                item_id,
                {"id": "", "type": "function", "function": {"name": "", "arguments": ""}},
            )
            call_id = raw_item.get("call_id")
            name = raw_item.get("name")
            arguments = raw_item.get("arguments")
            # A relay that echoes the identity keys as blanks must not erase
            # what the opening item already established; an empty call id is
            # discarded downstream and would lose the call silently.
            if isinstance(call_id, str) and call_id:
                aggregate["id"] = call_id
            if isinstance(name, str) and name:
                aggregate["function"]["name"] = name
            if isinstance(arguments, str):
                aggregate["function"]["arguments"] = arguments
            return

        if event_type not in {
            "response.function_call_arguments.delta",
            "response.function_call_arguments.done",
        }:
            return
        item_id = event.get("item_id") or event.get("call_id")
        if not isinstance(item_id, str) or not item_id:
            raise ProviderResponseError("Responses function call event has no item id")
        aggregate = aggregates.setdefault(
            item_id,
            {"id": "", "type": "function", "function": {"name": "", "arguments": ""}},
        )
        call_id = event.get("call_id")
        name = event.get("name")
        if isinstance(call_id, str) and call_id:
            aggregate["id"] = call_id
        if isinstance(name, str) and name:
            aggregate["function"]["name"] = name
        if event_type == "response.function_call_arguments.delta":
            delta = event.get("delta")
            if isinstance(delta, str):
                aggregate["function"]["arguments"] += delta
        else:
            arguments = event.get("arguments")
            if isinstance(arguments, str):
                aggregate["function"]["arguments"] = arguments

    @staticmethod
    def _completed_stream_tool_calls(
        aggregates: dict[str, dict[str, Any]],
    ) -> list[dict[str, Any]]:
        completed: list[dict[str, Any]] = []
        for aggregate in aggregates.values():
            function = aggregate.get("function")
            if not isinstance(function, dict):
                continue
            call_id = aggregate.get("id")
            name = function.get("name")
            arguments = function.get("arguments")
            if not isinstance(call_id, str) or not call_id:
                continue
            if not isinstance(name, str) or not name or not isinstance(arguments, str):
                raise ProviderResponseError("Responses stream ended with an incomplete function call")
            completed.append(
                {
                    "id": call_id,
                    "type": "function",
                    "function": {"name": name, "arguments": arguments},
                }
            )
        return completed

    def image_search_lane(self, timeout_seconds: float):
        from app.providers.remote.image_search import ImageSearchProvider

        if self.capabilities.get("native_image_search") is not True or not self.api_key or not self._supports_responses_image_search() or self.authorization_scheme.casefold() != "bearer":
            return None
        return ImageSearchProvider(
            provider_id=self.provider_id, provider_type="openai_responses_image_search",
            model_id=self.model_id, base_url=self.base_url, api_key=self.api_key,
            extra_headers=self.extra_headers, transport=self.transport, timeout_seconds=timeout_seconds,
        )

    def _merge_image_results(self, raw_items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if not raw_items:
            return []
        from app.providers.remote.search import normalize_result_url

        existing = {
            normalize_result_url(str(item.get("url") or ""))
            for item in self.last_image_results
            if isinstance(item, dict) and item.get("url")
        }
        added: list[dict[str, Any]] = []
        for item in raw_items:
            url = str(item.get("url") or "")
            if not url:
                continue
            key = normalize_result_url(url)
            if key in existing:
                continue
            existing.add(key)
            self.last_image_results.append(item)
            added.append(item)
        return added

    def _complete_response_metadata(
        self,
        event: dict[str, Any],
        citations: ResponseCitations,
        *,
        require_output: bool = False,
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        response = event.get("response")
        if not isinstance(response, dict):
            if require_output:
                raise ProviderResponseError(
                    "Responses completion is missing the required response output"
                )
            # Keep compatibility with the text-only interface, whose caller
            # never replays a provider-native conversation state.
            response = {}
        if require_output and not isinstance(response.get("output"), list):
            raise ProviderResponseError(
                "Responses completion is missing the required response output"
            )
        status = response.get("status")
        if isinstance(status, str) and status != "completed":
            raise ProviderResponseError(
                f"Responses stream completed with unexpected status '{status}'"
            )
        from app.providers.remote.image_search import extract_openai_responses_image_results

        self._merge_image_results(extract_openai_responses_image_results(response))
        self.last_citation_text, self.last_sources = citations.collect()
        self.last_usage = self._usage_from_response(response)
        return response, self._response_items(response)

    def stream_answer(self, prompt: str) -> Iterable[str]:
        try:
            for event in self._stream_chat([], legacy_prompt=prompt):
                if event.type == "text_delta" and event.content:
                    yield event.content
        except ProviderTransportError:
            self.reset_transport()
            raise
        finally:
            self._audit_thinking_off()

    def _native_activity(self, event: dict[str, Any]) -> dict[str, Any] | None:
        from app.providers.web_activity import native_web_activity

        item = event.get("item")
        if (isinstance(item, dict) and item.get("type") == "custom_tool_call"
                and self._supports_x_search() and (item.get("name") in _X_SEARCH_FUNCTIONS
                or str(item.get("call_id", "")).startswith("xs_"))):
            status = item.get("status") or ("completed" if event.get("type") == "response.output_item.done" else "in_progress")
            event = {**event, "item": {**item, "type": "web_search_call", "status": status,
                                        "id": item.get("id") or item.get("call_id"),
                                        "action": {"type": "search", "query": item.get("name", "x_search")}}}
        return native_web_activity(event, self)

    def stream_chat(
        self,
        messages: list[ProviderChatMessage],
        *,
        tools: list[dict[str, Any]] | None = None,
    ) -> Iterable[ProviderStreamEvent]:
        self.last_usage = {}
        self.last_request_id = None
        self._validate_media(messages)
        from app.providers.remote.media_input import hosted_videos
        try:
            with hosted_videos(self, messages) as prepared:
                yield from self._stream_chat(prepared, tools=tools)
        except (ProviderTransportError, ProviderTimeoutError):
            # Finish hosted file cleanup before discarding a damaged connection.
            self.reset_transport()
            raise
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutError("Video upload timed out") from exc
        except httpx.HTTPError as exc:
            self.reset_transport()
            raise ProviderTransportError("Video upload transport failed") from exc

    def _stream_chat(
        self,
        messages: list[ProviderChatMessage],
        *,
        tools: list[dict[str, Any]] | None = None,
        legacy_prompt: str | None = None,
    ) -> Iterable[ProviderStreamEvent]:
        """Stream one stateless Responses turn with native tool continuation."""

        self.last_usage = {}
        self.last_request_id = None
        self.last_prompt_cache_diagnostics = None
        self.last_sources = []
        self.last_citation_text = ""
        self.last_image_results = []
        relay_key = self._relay_role_key(messages)
        with self._relay_lock:
            relay_developer = relay_key is not None and self._developer_relays.get(relay_key, 0) > monotonic()
        negotiated_roles = False
        payload: dict[str, Any] = {
            "model": self.model_id,
            "stream": True,
            "store": False,
        }
        if legacy_prompt is not None:
            payload["input"] = legacy_prompt
        else:
            payload.update(self._response_chat_context(messages, relay_developer=relay_developer))
            payload["include"] = ["reasoning.encrypted_content"]
        if tools:
            hosted = [t for t in tools if t.get("type") == "x_search"]
            if hosted and not (self._supports_x_search() and self.call_options and self.call_options.native_web_search
                               and self.capabilities.get("native_x_search") is not False):
                raise ProviderResponseError("X search requires enabled native search on a Grok Responses endpoint")
            if len(hosted) > 1:
                raise ProviderResponseError("X search can be declared only once")
            payload["tools"] = self._response_tool_definitions(self._tool_schemas(
                [t for t in tools if t.get("type") != "x_search"]
            ))
            payload["tools"].sort(key=lambda tool: tool["name"])
            for tool in payload["tools"]:
                tool["parameters"] = _ordered_schema(tool["parameters"])
            payload["tools"].extend(hosted)
        if any(part.get("type") == "input_video_reference" for message in messages for part in message.content_parts):
            payload.setdefault("tools", []).append({"type": "video_read", "execution": "server"})
        payload = self._apply_call_options(payload, responses=True)
        # X search follows the same per-turn, user-authorized hosted search
        # route as web search. Never add it to offline or external-search turns.
        if (self.call_options and self.call_options.native_web_search and self._supports_x_search()
                and self.capabilities.get("native_x_search") is not False
                and not any(t.get("type") == "x_search" for t in payload.get("tools", []))):
            x_search: dict[str, Any] = {"type": "x_search"}
            if self.supports_image_input:
                x_search["enable_image_understanding"] = True
            if self.supports_video_input:
                x_search["enable_video_understanding"] = True
            payload.setdefault("tools", []).append(x_search)
        if self.actual_reasoning_effort is not None and self.thinking_mode != "off":
            reasoning = payload.get("reasoning")
            if not isinstance(reasoning, dict):
                reasoning = {}
            # OpenAI emits the summary delta events only when a summary is
            # requested. This is explicitly exposed provider output, not an
            # attempt to reconstruct hidden reasoning.
            reasoning["summary"] = "auto"
            payload["reasoning"] = reasoning

        from app.providers.remote.image_search import extract_openai_responses_image_results

        completed = False
        try:
            with self._client() as client:
                image_search_retried = False
                while True:
                    function_call_aggregates: dict[str, dict[str, Any]] = {}
                    commentary_items = set()
                    commentary_chunks: list[str] = []
                    emitted_text = False
                    finished_call_ids: set[str] = set()
                    citations = ResponseCitations()
                    completed = False
                    try:
                        with self._agent_stream(client, "responses", payload) as response:
                            if (relay_key is not None and not relay_developer
                                    and response.status_code in (400, 422)
                                    and b"system messages are not allowed" in response.read()[:8192].lower()):
                                relay_developer = negotiated_roles = True
                                payload.update(self._response_chat_context(messages, relay_developer=True))
                                continue
                            self._raise_for_status(response)
                            self.last_request_id = response.headers.get("x-request-id")
                            for event in self._sse_payloads(response):
                                event_type = event.get("type")
                                if event_type == 'response.output_item.added':
                                    item = event.get('item') or {}
                                    if item.get('phase') == 'commentary':
                                        if item.get('id'):
                                            commentary_items.add(('id', item['id']))
                                        if event.get('output_index') is not None:
                                            commentary_items.add(('index', event['output_index']))
                                if event_type == 'response.output_text.delta' and (
                                    event.get('phase') == 'commentary' or ('id', event.get('item_id')) in commentary_items
                                    or ('index', event.get('output_index')) in commentary_items
                                ):
                                    delta = event.get("delta")
                                    if isinstance(delta, str):
                                        commentary_chunks.append(delta)
                                    continue
                                if event_type == "response.completed" and not emitted_text:
                                    for final_delta in self._final_text_events(event):
                                        citations.observe(final_delta)
                                        for text_delta in self._text_deltas(final_delta["delta"]):
                                            yield ProviderStreamEvent("text_delta", content=text_delta)
                                    emitted_text = True
                                citations.observe(event)
                                if commentary_chunks and event_type in {
                                    "response.output_text.done", "response.output_item.done",
                                    "response.output_item.added", "response.output_text.delta", "response.completed",
                                }:
                                    commentary = "".join(commentary_chunks).strip()
                                    commentary_chunks.clear()
                                    if commentary:
                                        yield ProviderStreamEvent("commentary", content=commentary)
                                extracted_images: list[dict[str, Any]] = []
                                if event_type == "response.output_item.done":
                                    extracted_images = self._merge_image_results(
                                        extract_openai_responses_image_results(event.get("item"))
                                    )
                                activity = self._native_activity(event)
                                if activity is not None:
                                    if extracted_images:
                                        activity = {**activity, "image_results": extracted_images}
                                    yield ProviderStreamEvent("web_activity", web_activity=activity)
                                if event_type in {
                                    "response.output_text.delta",
                                    "response.refusal.delta",
                                }:
                                    delta = event.get("delta")
                                    if isinstance(delta, str) and delta:
                                        emitted_text = True
                                        for text_delta in self._text_deltas(delta):
                                            yield ProviderStreamEvent(
                                                "text_delta",
                                                content=text_delta,
                                            )
                                elif event_type == "response.reasoning_summary_text.delta":
                                    delta = event.get("delta")
                                    if isinstance(delta, str) and delta:
                                        for reasoning_delta in self._text_deltas(delta):
                                            yield ProviderStreamEvent(
                                                "reasoning_delta",
                                                content=reasoning_delta,
                                                reasoning_kind="summary",
                                            )
                                elif event_type in {
                                    "response.output_item.added",
                                    "response.output_item.done",
                                    "response.function_call_arguments.delta",
                                    "response.function_call_arguments.done",
                                }:
                                    self._merge_function_call_stream_event(
                                        function_call_aggregates,
                                        event,
                                    )
                                    if event_type == "response.output_item.done":
                                        item = event.get("item")
                                        if isinstance(item, dict) and item.get("type") == "function_call" and item.get("call_id"):
                                            finished_call_ids.add(item["call_id"])
                                    if event_type == "response.function_call_arguments.delta":
                                        item_id = event.get("item_id") or event.get("call_id")
                                        aggregate = function_call_aggregates.get(item_id, {})
                                        yield ProviderStreamEvent("tool_call_delta", tool_calls=[{
                                            "id": aggregate.get("id", ""),
                                            "function": {"name": aggregate.get("function", {}).get("name", ""),
                                                         "arguments": event.get("delta", "")},
                                        }])
                                elif event_type == "response.completed":
                                    completed = True
                                    prev_image_count = len(self.last_image_results)
                                    response_payload, response_items = self._complete_response_metadata(
                                        event,
                                        citations,
                                        require_output=legacy_prompt is None,
                                    )
                                    newly_completed_images = self.last_image_results[prev_image_count:]
                                    emitted_image_attach = False
                                    for item in response_items:
                                        activity = self._native_activity({"type": "response.output_item.done", "item": item})
                                        if activity is not None:
                                            item_images = extract_openai_responses_image_results(item)
                                            if item_images:
                                                activity = {**activity, "image_results": item_images}
                                                emitted_image_attach = True
                                            yield ProviderStreamEvent("web_activity", web_activity=activity)
                                    if newly_completed_images and not emitted_image_attach:
                                        yield ProviderStreamEvent(
                                            "web_activity",
                                            web_activity={
                                                "id": "native-web-images",
                                                "status": "completed",
                                                "operation": "search",
                                                "provider_label": getattr(self, "provider_id", "OpenAI Responses"),
                                                "provider_id": str(getattr(self, "provider_id", "")),
                                                "target": "",
                                                "native": True,
                                                "image_results": newly_completed_images,
                                            },
                                        )
                                    tool_calls = self._tool_calls_from_response_items(
                                        response_items
                                    )
                                    if tool_calls and not finished_call_ids.issubset(call["id"] for call in tool_calls):
                                        raise ProviderResponseError("Responses completion omitted a finished tool call")
                                    if not tool_calls:
                                        tool_calls = self._completed_stream_tool_calls(
                                            function_call_aggregates
                                        )
                                    if tool_calls:
                                        yield ProviderStreamEvent(
                                            "tool_calls",
                                            tool_calls=tool_calls,
                                        )
                                    finish_reason = response_payload.get("status")
                                    if negotiated_roles and relay_key is not None:
                                        self._remember_developer_relay(relay_key)
                                    yield ProviderStreamEvent(
                                        "completed",
                                        finish_reason=(
                                            finish_reason
                                            if isinstance(finish_reason, str)
                                            else "completed"
                                        ),
                                        response_items=response_items,
                                    )
                                elif event_type in {
                                    "response.failed",
                                    "response.incomplete",
                                    "response.cancelled",
                                    "error",
                                }:
                                    self.last_usage = self._usage_from_response(event.get("response"))
                                    raise ProviderHTTPError(
                                        f"Responses stream terminated with {event_type}"
                                    )
                        break
                    except ProviderHTTPError as exc:
                        if (
                            not image_search_retried
                            and self._payload_uses_responses_image_search(payload)
                            and self._is_image_search_compat_error(exc)
                        ):
                            logger.warning(
                                "Responses endpoint %s rejected image search parameters; downgrading to text web_search",
                                self.base_url,
                            )
                            image_search_retried = True
                            self._native_image_search_unsupported = True
                            payload = self._strip_responses_image_search(payload)
                            continue
                        raise
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutError("Responses structured chat stream timed out") from exc
        except httpx.HTTPError as exc:
            raise ProviderTransportError("Responses stream transport failed") from exc
        if not completed:
            raise ProviderTransportError("Responses stream ended without response.completed")

    @staticmethod
    def _final_text_events(event: dict[str, Any]) -> Iterable[dict[str, Any]]:
        response = event.get("response")
        if not isinstance(response, dict) or response.get("status") not in (None, "completed"):
            return
        for index, item in enumerate(response.get("output") or []):
            if not isinstance(item, dict) or item.get("type") != "message" or item.get("phase") == "commentary":
                continue
            for part_index, part in enumerate(item.get("content") or []):
                if not isinstance(part, dict) or part.get("type") not in ("output_text", "refusal"):
                    continue
                text = part.get("text") if part["type"] == "output_text" else part.get("refusal")
                if isinstance(text, str) and text:
                    yield {"type": "response.output_text.delta", "output_index": index,
                           "content_index": part_index, "delta": text}

    def generate_json(self, prompt: str, schema_name: str, schema: dict[str, Any]) -> dict[str, Any]:
        self.last_sources = []
        wire_schema = _strict_json_schema(schema)
        request_input = prompt
        payload: dict[str, Any] = {
            "model": self.model_id,
            "input": request_input,
            "store": False,
        }
        if self.capabilities.get("supports_structured_output") is False:
            schema_json = json.dumps(
                wire_schema,
                ensure_ascii=False,
                separators=(",", ":"),
            )
            payload["input"] = (
                f"{prompt}\n\nReturn exactly one valid JSON object matching the schema "
                f"named {schema_name}. Do not use Markdown or add commentary. "
                f"Every field must be present and valid. JSON Schema: {schema_json}"
            )
        else:
            payload["text"] = {
                "format": {
                    "type": "json_schema",
                    "name": schema_name,
                    "strict": True,
                    "schema": wire_schema,
                }
            }
        payload = self._apply_call_options(payload, responses=True)
        payload = self._apply_output_budget(payload, responses=True)
        response = self._post_json("responses", payload)
        self.last_usage = self._usage_from_response(response)
        texts = [content.get("text") for item in response.get("output", []) if isinstance(item, dict) for content in item.get("content", []) if isinstance(content, dict) and content.get("type") == "output_text"]
        if len(texts) != 1 or not isinstance(texts[0], str):
            raise ProviderResponseError("Responses output contains no single structured text result")
        result = _parse_json_object_text(texts[0])
        return self._validate_structured_result(result, schema)


class OpenAICompatibleChatProvider(_StreamingHTTPProvider):
    """Chat Completions compatible adapter for DeepSeek and similar providers."""

    # Function calling is part of the Chat Completions contract implemented by
    # ``stream_chat`` below.  Keep this explicit so generic compatible
    # providers receive the same Agent capability declaration as native
    # OpenAI, Anthropic, and DeepSeek adapters.
    supports_agent_tools = True

    def __init__(
        self,
        *,
        structured_output_mode: str | None = None,
        supports_structured_chat: bool = True,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        # Chat Completions is role-aware even for a text-only model.  Image
        # input remains independently guarded by ``supports_image_input``;
        # do not turn an otherwise capable Agent endpoint into a text-only
        # prompt path merely because its selected model has no vision flag.
        self.supports_structured_chat = supports_structured_chat
        if structured_output_mode is None:
            structured_output_mode = "json_object"
        if structured_output_mode not in {"json_object", "json_schema"}:
            raise ValueError("structured_output_mode must be json_object or json_schema")
        self.structured_output_mode = structured_output_mode

    def stream_answer(self, prompt: str) -> Iterable[str]:
        self.last_usage = {}
        self.last_request_id = None
        self.last_sources = []
        try:
            for event in self.stream_chat([ProviderChatMessage("user", prompt)]):
                if event.type == "text_delta" and event.content:
                    yield event.content
        finally:
            self._audit_thinking_off()

    @staticmethod
    def _usage_from_chat_chunk(usage: object) -> ProviderUsage | None:
        if not isinstance(usage, dict):
            return None
        result = OpenAIResponsesProvider._usage_from_response({"usage": {
            **usage, "input_tokens": usage.get("prompt_tokens", usage.get("input_tokens")),
            "output_tokens": usage.get("completion_tokens", usage.get("output_tokens")),
            "input_tokens_details": usage.get("input_tokens_details") or usage.get("prompt_tokens_details"),
            "output_tokens_details": usage.get("completion_tokens_details"),
        }})
        return result or None

    @staticmethod
    def _merge_chat_tool_delta(
        aggregates: dict[int, dict[str, Any]],
        raw: dict[str, Any],
        fallback_index: int,
    ) -> int:
        if "index" not in raw:
            # Gateways that omit ``index`` on every chunk (one tool call per SSE
            # chunk, always fallback 0) would silently merge distinct calls into
            # one aggregate. Prefer correlating by the stable call id when the
            # gateway sends one; if the fallback slot is already occupied by a
            # different id, fail loudly instead of merging.
            raw_id = raw.get("id")
            if isinstance(raw_id, str) and raw_id:
                matched: int | None = None
                for existing_index, existing in aggregates.items():
                    if existing.get("id") == raw_id:
                        matched = existing_index
                        break
                if matched is not None:
                    index = matched
                else:
                    existing = aggregates.get(fallback_index)
                    if (
                        existing is not None
                        and existing.get("id")
                        and existing.get("id") != raw_id
                    ):
                        raise ProviderResponseError(
                            "Compatible Chat streamed tool calls without an index "
                            "and with conflicting ids; cannot merge safely"
                        )
                    index = fallback_index
            else:
                index = fallback_index
        else:
            raw_index = raw.get("index")
            index = raw_index if isinstance(raw_index, int) and raw_index >= 0 else fallback_index
        item = aggregates.setdefault(
            index,
            {"id": "", "type": "function", "function": {"name": "", "arguments": ""}},
        )
        # Identity fields are announced once and then repeated as blanks by some
        # gateways.  OpenAI and DeepSeek omit ``id``/``name`` on continuation
        # fragments, but DashScope echoes ``"id": ""`` and ``"name": ""`` on
        # every argument chunk.  Overwriting with those blanks erases the call
        # identity and the completed tool call is dropped by the filter below,
        # which silently disables Agent mode on that gateway.
        if isinstance(raw.get("id"), str) and raw["id"]:
            if ((item["id"] and item["id"] != raw["id"]) or any(
                position != index and existing.get("id") == raw["id"]
                for position, existing in aggregates.items()
            )):
                raise ProviderResponseError("Conflicting tool call ids or indices in Chat stream")
            item["id"] = raw["id"]
        if isinstance(raw.get("extra_content"), dict):
            item.setdefault("extra_content", {}).update(deepcopy(raw["extra_content"]))
        if isinstance(raw.get("type"), str) and raw["type"]:
            item["type"] = raw["type"]
        function = raw.get("function")
        if not isinstance(function, dict):
            return index
        target = item["function"]
        if isinstance(function.get("name"), str) and function["name"] and (
            target["name"] != function["name"] or not raw.get("id")
        ):
            target["name"] += function["name"]
        if isinstance(function.get("arguments"), str):
            target["arguments"] += function["arguments"]
        return index

    @staticmethod
    def _completed_chat_tool_calls(
        aggregates: dict[int, dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """Return the tool calls a compatible gateway finished streaming.

        A function name is the only field the caller cannot substitute, so it
        stays required.  ``id`` is synthesized when a gateway never sends one:
        it is only correlation state that LearnGraph echoes back as
        ``tool_call_id``, and the same object is replayed on both the assistant
        turn and its tool result, so a local identifier round-trips correctly.
        """

        tool_calls: list[dict[str, Any]] = []
        for index, item in sorted(aggregates.items()):
            function = item.get("function")
            if not isinstance(function, dict) or not function.get("name"):
                continue
            if not item.get("id"):
                item["id"] = f"call_{index}"
            if not item.get("type"):
                item["type"] = "function"
            tool_calls.append(item)
        return tool_calls

    @staticmethod
    def _chat_stream_error_message(error: object) -> str:
        if isinstance(error, dict):
            code = error.get("code")
            message = error.get("message") or error.get("msg")
            parts = [part for part in (code, message) if isinstance(part, str) and part.strip()]
            if parts:
                return "; ".join(parts)[:300]
        if isinstance(error, str) and error.strip():
            return error.strip()[:300]
        return "Compatible Chat stream returned an error event"

    def _capture_chat_sources(self, event: dict[str, Any]) -> None:
        candidates: list[object] = [
            event.get("search_info"),
            event.get("web_search"),
        ]
        choices = event.get("choices")
        if isinstance(choices, list) and choices and isinstance(choices[0], dict):
            choice = choices[0]
            candidates.extend(
                [
                    choice.get("search_info"),
                    choice.get("web_search"),
                ]
            )
            for container_key in ("delta", "message"):
                container = choice.get(container_key)
                if isinstance(container, dict):
                    candidates.extend(
                        [
                            container.get("search_info"),
                            container.get("web_search"),
                        ]
                    )
        sources = list(self.last_sources)
        seen = {
            item.get("url")
            for item in sources
            if isinstance(item, dict) and isinstance(item.get("url"), str)
        }
        for candidate in candidates:
            if not isinstance(candidate, dict):
                continue
            raw_results = (
                candidate.get("search_results")
                or candidate.get("results")
                or candidate.get("sources")
            )
            if not isinstance(raw_results, list):
                continue
            for raw in raw_results:
                if not isinstance(raw, dict):
                    continue
                url = raw.get("url") or raw.get("link")
                if (
                    not isinstance(url, str)
                    or not url.startswith(("http://", "https://"))
                    or url in seen
                ):
                    continue
                seen.add(url)
                sources.append(
                    {
                        "index": len(sources) + 1,
                        "url": url,
                        "title": str(
                            raw.get("title") or raw.get("site_name") or url
                        )[:1_000],
                    }
                )
        self.last_sources = sources

    def _chat_message(self, message: ProviderChatMessage) -> dict[str, Any]:
        for part in message.content_parts:
            if part.get("type") == "input_audio":
                audio_part(part, chat=True)
        payload = message.as_payload()
        if message.role != "assistant" or not message.tool_calls:
            return payload
        extensions = {
            item["id"]: item["extra_content"] for item in message.response_items
            if item.get("type") == "lg_chat_extensions"
            and item.get("scope") == self._continuation_scope()
            and isinstance(item.get("extra_content"), dict) and item.get("id")
        }
        if extensions:
            payload["tool_calls"] = [
                {**call, "extra_content": extensions[call["id"]]} if call.get("id") in extensions else call
                for call in message.tool_calls
            ]
        return payload

    def _chat_payload(self, messages, tools):
        payload = {
            "model": self.model_id,
            "messages": [self._chat_message(message) for message in messages],
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        if tools:
            payload["tools"] = self._tool_schemas(tools)
        return payload

    @staticmethod
    def _reasoning_delta_text(delta: dict[str, Any]) -> str | None:
        return delta.get("reasoning_content")

    def stream_chat(
        self,
        messages: list[ProviderChatMessage],
        *,
        tools: list[dict[str, Any]] | None = None,
    ) -> Iterable[ProviderStreamEvent]:
        """Stream a role-aware OpenAI Chat Completions request.

        Text-only compatible models can use this role-aware transport for
        Agent tool calls.  Image parts are still inserted only after the
        selected model's explicit ``supports_image_input`` confirmation.
        """

        self.last_usage = {}
        self.last_sources = []
        self.last_request_id = None
        self.last_prompt_cache_diagnostics = None
        self._validate_media(messages)
        payload = self._chat_payload(messages, tools)
        payload = self._apply_call_options(payload, responses=False)
        tool_aggregates: dict[int, dict[str, Any]] = {}
        finish_reason: str | None = None
        completed = False
        saw_model_output = False
        try:
            with self._client() as client:
                with self._agent_stream(client, "chat_completions", payload) as response:
                    self._raise_for_status(response)
                    self.last_request_id = (
                        response.headers.get("x-request-id")
                        or response.headers.get("request-id")
                    )
                    for event in self._sse_events(response):
                        if event is None:
                            completed = True
                            break
                        if event.get("error"):
                            raise ProviderHTTPError(
                                self._chat_stream_error_message(event.get("error"))
                            )
                        previous_sources = list(self.last_sources)
                        self._capture_chat_sources(event)
                        if self.last_sources and self.last_sources != previous_sources:
                            from app.services.web_evidence import provider_label
                            yield ProviderStreamEvent("web_activity", web_activity={
                                "id": "hosted-search", "status": "completed", "operation": "search",
                                "provider_label": provider_label(self), "provider_id": self.provider_id, "native": True,
                            })
                        usage = self._usage_from_chat_chunk(event.get("usage"))
                        if usage is not None:
                            self.last_usage.update(usage)
                        choices = event.get("choices")
                        if not isinstance(choices, list) or not choices:
                            continue
                        choice = choices[0]
                        if not isinstance(choice, dict):
                            continue
                        raw_finish = choice.get("finish_reason")
                        if isinstance(raw_finish, str) and raw_finish.strip().casefold() not in {"", "null"}:
                            finish_reason = raw_finish
                            # Proxies may omit the trailing [DONE] after a terminal
                            # finish_reason. Treat that as a complete turn.
                            completed = True
                        delta = choice.get("delta")
                        if not isinstance(delta, dict):
                            continue
                        content = delta.get("content")
                        if isinstance(content, str) and content:
                            saw_model_output = True
                            for text_delta in self._text_deltas(content):
                                yield ProviderStreamEvent("text_delta", content=text_delta)
                        reasoning_content = self._reasoning_delta_text(delta)
                        if isinstance(reasoning_content, str) and reasoning_content:
                            saw_model_output = True
                            for reasoning_delta in self._text_deltas(reasoning_content):
                                yield ProviderStreamEvent(
                                    "reasoning_delta",
                                    content=reasoning_delta,
                                    reasoning_kind="summary",
                                )
                        raw_tool_calls = delta.get("tool_calls")
                        if isinstance(raw_tool_calls, list):
                            for fallback_index, raw_tool_call in enumerate(raw_tool_calls):
                                if isinstance(raw_tool_call, dict):
                                    saw_model_output = True
                                    index = self._merge_chat_tool_delta(
                                        tool_aggregates,
                                        raw_tool_call,
                                        fallback_index,
                                    )
                                    aggregate = tool_aggregates[index]
                                    yield ProviderStreamEvent("tool_call_delta", tool_calls=[{
                                        "id": aggregate.get("id", ""), "index": index,
                                        "function": {"name": aggregate["function"]["name"],
                                            "arguments": (raw_tool_call.get("function") or {}).get("arguments", "")},
                                    }])
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutError("Compatible Chat structured stream timed out") from exc
        except httpx.HTTPError as exc:
            self.reset_transport()
            detail = " ".join(str(exc).split()).strip()
            suffix = f": {detail[:200]}" if detail else ""
            raise ProviderTransportError(
                f"Compatible Chat stream transport failed ({type(exc).__name__}{suffix})"
            ) from exc

        if not completed:
            self.reset_transport()
            raise ProviderTransportError(
                "Compatible Chat stream ended before completion "
                f"(finish_reason={finish_reason!r}, output={saw_model_output})"
            )
        tool_calls = self._completed_chat_tool_calls(tool_aggregates)
        # Opaque signatures belong to private continuation state, not public tool events.
        state = [
            {"type": "lg_chat_extensions", "scope": self._continuation_scope(),
             "id": call["id"], "extra_content": call.pop("extra_content")}
            for call in tool_calls if "extra_content" in call
        ]
        if tool_calls:
            yield ProviderStreamEvent("tool_calls", tool_calls=tool_calls)
        yield ProviderStreamEvent("completed", finish_reason=finish_reason, response_items=state)

    def _generate_prompted_json(
        self,
        prompt: str,
        schema_name: str,
        wire_schema: dict[str, Any],
        response_schema: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        schema_json = json.dumps(wire_schema, ensure_ascii=False, separators=(",", ":"))
        messages = [
            {
                "role": "system",
                "content": "Return exactly one valid JSON object and no Markdown or commentary.",
            },
            {
                "role": "user",
                "content": (
                    f"{prompt}\n\nReturn JSON matching the schema named {schema_name}. "
                    f"Every field must be present and valid. JSON Schema: {schema_json}"
                ),
            },
        ]
        payload = self._apply_call_options(
            {
                "model": self.model_id,
                "messages": messages,
            },
            responses=False,
        )
        payload = self._apply_output_budget(payload, responses=False)
        response = self._post_json("chat/completions", payload)
        self.last_usage = self._usage_from_chat_chunk(response.get("usage")) or {}
        try:
            content = response["choices"][0]["message"]["content"]
        except (KeyError, IndexError, TypeError) as exc:
            raise ProviderResponseError("Provider response contains no chat text") from exc
        result = _parse_json_object_text(content)
        return self._validate_structured_result(
            result, response_schema if response_schema is not None else wire_schema
        )

    def generate_json(self, prompt: str, schema_name: str, schema: dict[str, Any]) -> dict[str, Any]:
        wire_schema = _strict_json_schema(schema)
        if self.capabilities.get("supports_structured_output") is False:
            return self._generate_prompted_json(prompt, schema_name, wire_schema, schema)
        if self.structured_output_mode == "json_object":
            schema_json = json.dumps(wire_schema, ensure_ascii=False, separators=(",", ":"))
            messages = [
                {
                    "role": "system",
                    "content": "Return exactly one valid JSON object and no Markdown or commentary.",
                },
                {
                    "role": "user",
                    "content": (
                        f"{prompt}\n\nReturn JSON matching the schema named {schema_name}. "
                        f"Every required field and constraint must be satisfied. JSON Schema: {schema_json}"
                    ),
                },
            ]
            response_format: dict[str, Any] = {"type": "json_object"}
        else:
            messages = [{"role": "user", "content": prompt}]
            response_format = {
                "type": "json_schema",
                "json_schema": {
                    "name": schema_name,
                    "strict": True,
                    "schema": wire_schema,
                },
            }
        payload = self._apply_call_options({
            "model": self.model_id,
            "messages": messages,
            "response_format": response_format,
        }, responses=False)
        payload = self._apply_output_budget(payload, responses=False)
        response = self._post_json("chat/completions", payload)
        self.last_usage = self._usage_from_chat_chunk(response.get("usage")) or {}
        try:
            content = response["choices"][0]["message"]["content"]
        except (KeyError, IndexError, TypeError) as exc:
            raise ProviderResponseError("Provider response contains no chat text") from exc
        # Compatible gateways frequently wrap json_object output in a code
        # fence or prepend a short sentence even when the response_format is
        # accepted. Use the same bounded extractor as the prompted-json path so
        # those harmless wrappers do not consume all three generation retries.
        result = _parse_json_object_text(content)
        return self._validate_structured_result(result, schema)


class QwenChatProvider(OpenAICompatibleChatProvider):
    """DashScope OpenAI-compatible Chat adapter.

    Qwen thinking controls are extra body fields rather than OpenAI's standard
    reasoning shape. Streaming reasoning arrives as ``reasoning_content`` and
    is normalized by the parent adapter.
    """

    def __init__(self, *args: Any, preserve_thinking: bool = False, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.preserve_thinking = preserve_thinking

    def _apply_call_options(
        self,
        payload: dict[str, Any],
        *,
        responses: bool,
    ) -> dict[str, Any]:
        payload = super()._apply_call_options(payload, responses=responses)
        # DashScope enables thinking by default for several Qwen generations.
        # Older LearnGraph provider rows may still carry a generic
        # ``reasoning_effort`` capability snapshot, so relying only on
        # provider_options would omit the disable switch in fast mode.
        # Make the product-level "off" choice authoritative at the wire.
        if (
            not responses
            and self.call_options is not None
            and self.call_options.thinking_mode == "off"
            and is_dashscope_origin(self.base_url)
            and self.call_options.actual_reasoning_effort is None
        ):
            payload.setdefault("enable_thinking", False)
        # DashScope's built-in search is a whole-turn alternative to function
        # calling, not an additional tool: compatible mode rejects the request
        # when ``enable_search`` accompanies ``tools``.  An Agent turn always
        # carries function tools and reaches the web through its own search
        # lane, so the hosted switch yields to them instead of failing the turn.
        # The switch is DashScope wire dialect: third-party OpenAI-compatible
        # relays reject ``enable_search`` with UNKNOWN_FIELD (HTTP 400), so it
        # is only emitted against a DashScope / Model Studio origin.
        if (
            not responses
            and not payload.get("tools")
            and self.call_options is not None
            and self.call_options.native_web_search
            and is_dashscope_origin(self.base_url)
        ):
            payload["enable_search"] = True
            strategy = self.capabilities.get("chat_search_strategy")
            if strategy not in {"turbo", "max", "agent", "agent_max"}:
                strategy = "turbo"
            search_options: dict[str, Any] = {
                "search_strategy": strategy,
                # 返回搜索来源：响应 search_info.search_results 携带结果列表
                # （index / title / url / site_name / icon）。
                "enable_source": True,
            }
            # 角标标注（enable_citation）按官方文档仅 DashScope 协议支持，
            # OpenAI 兼容协议不支持（角标需要 DashScope）。另外 agent /
            # agent_max 策略（多模态模型）只支持返回搜索来源，其他联网搜索
            # 功能不可用，因此仅对 turbo / max 策略下发角标参数。
            if strategy in {"turbo", "max"}:
                search_options["enable_citation"] = True
                search_options["citation_format"] = str(
                    self.capabilities.get("chat_search_citation_format")
                    or "[ref_<number>]"
                )
            payload.setdefault("search_options", search_options)
        # ``preserve_thinking`` only controls how reasoning state is carried
        # across turns.  Sending it during a fast call is contradictory to the
        # explicit ``enable_thinking=false`` override and can make DashScope
        # continue a previous thinking turn.  Keep fast mode unambiguous.
        # Like ``enable_search`` it is DashScope-only wire dialect; relays
        # reject it as an unknown field, so only DashScope origins emit it.
        if (
            not responses
            and self.preserve_thinking
            and self.call_options is not None
            and self.call_options.thinking_mode != "off"
            and is_dashscope_origin(self.base_url)
        ):
            payload["preserve_thinking"] = True
        return payload

    # --- DashScope 原生协议通道（搜索来源 + 角标） --------------------------
    # 官方协议差异表：返回搜索来源（enable_source）与角标标注（enable_citation）
    # 仅 DashScope 原生协议支持；OpenAI 兼容协议（compatible-mode 与
    # Responses）不返回 search_info。QwenChatProvider 的默认 base_url 是
    # compatible-mode，因此在启用原生联网搜索（native_web_search）时切换到
    # 原生 /api/v1/services/aigc/text-generation/generation 流式通道，从而
    # 真正获得 search_info（URL 来源列表）与模型文本里的 [ref_N] 角标。

    def _dashscope_native_base_url(self) -> str | None:
        """Return the DashScope native API origin (scheme://host) or None."""
        if not is_dashscope_origin(self.base_url):
            return None
        try:
            parsed = urlsplit(self.base_url.strip())
        except ValueError:
            return None
        host = parsed.hostname
        if not host:
            return None
        return f"{parsed.scheme or 'https'}://{host}"

    def _use_native_dashscope(self, messages: list[ProviderChatMessage]) -> bool:
        if self.call_options is None or not self.call_options.native_web_search:
            return False
        if not is_dashscope_origin(self.base_url):
            return False
        # Native search is an optional transport optimization, not permission
        # to discard a user's wire controls. Effort and state preservation use
        # the compatible endpoint unless a native mapping is verified.
        if self.preserve_thinking or (
            self.call_options.actual_reasoning_effort is not None
            and self.call_options.reasoning_parameter in {"reasoning_effort", "reasoning.effort", "thinking"}
        ):
            return False
        # 原生工具调用使用参数化 tools（与 OpenAI 兼容结构不同）；Agent 回合
        # 总是携带函数工具，保持兼容模式。多模态 content_parts 同样保持兼容。
        if any(getattr(message, "content_parts", None) for message in messages):
            return False
        return True

    def _native_dashscope_body(
        self, messages: list[ProviderChatMessage]
    ) -> dict[str, Any]:
        wire_messages: list[dict[str, Any]] = []
        for message in messages:
            content = message.content
            wire_messages.append(
                {
                    "role": message.role,
                    "content": content if isinstance(content, str) else str(content),
                }
            )
        # 复用兼容适配器的参数组装：enable_search / search_options（含
        # enable_source、enable_citation、citation_format）/ enable_thinking。
        wire = self._apply_call_options(
            {"model": self.model_id, "messages": wire_messages, "stream": True},
            responses=False,
        )
        wire = self._apply_output_budget(wire, responses=False)
        if "reasoning_effort" in wire or "reasoning" in wire or "preserve_thinking" in wire:
            raise ProviderResponseError(
                "These thinking controls require the DashScope compatible endpoint"
            )
        search_options = wire.get("search_options")
        parameters: dict[str, Any] = {
            "enable_search": True,
            "search_options": (
                search_options
                if isinstance(search_options, dict)
                else {"enable_source": True}
            ),
            "result_format": "message",
            "incremental_output": True,
            "stream": True,
        }
        for key in ("enable_thinking", "thinking_budget", "max_tokens"):
            if key in wire:
                parameters[key] = wire[key]
        return {
            "model": self.model_id,
            "input": {"messages": wire_messages},
            "parameters": parameters,
        }

    def _usage_from_native_dashscope(self, usage: dict[str, Any]) -> None:
        normalized = OpenAIResponsesProvider._usage_from_response({"usage": usage})
        if "output_tokens_details" not in usage:
            normalized.pop("reasoning_tokens", None)
        if normalized:
            self.last_usage = {**self.last_usage, **normalized}

    def _stream_native_dashscope(
        self, messages: list[ProviderChatMessage]
    ) -> Iterable[ProviderStreamEvent]:
        native_base = self._dashscope_native_base_url()
        if native_base is None:
            raise ProviderHTTPError("DashScope native base URL is unavailable")
        body = self._native_dashscope_body(messages)
        self._check_request_bytes(body)
        completed = False
        finish_reason: str | None = None
        with self._client() as client:
            with client.stream(
                "POST",
                f"{native_base}/api/v1/services/aigc/text-generation/generation",
                json=body,
                headers={"X-DashScope-SSE": "enable"},
            ) as response:
                self._raise_for_status(response)
                self.last_request_id = response.headers.get("x-request-id")
                for chunk in self._sse_events(response):
                    if chunk is None:
                        completed = True
                        break
                    if chunk.get("code") or chunk.get("message"):
                        # 原生协议业务错误以 HTTP 200 + code/message 返回。
                        raise ProviderHTTPError(
                            self._chat_stream_error_message(chunk)
                        )
                    usage = chunk.get("usage")
                    if isinstance(usage, dict):
                        self._usage_from_native_dashscope(usage)
                    output = chunk.get("output")
                    if not isinstance(output, dict):
                        continue
                    search_info = output.get("search_info")
                    if isinstance(search_info, dict):
                        # 复用兼容适配器的来源提取（url/title/index 去重）。
                        self._capture_chat_sources({"search_info": search_info})
                        if self.last_sources:
                            yield ProviderStreamEvent("web_activity", web_activity={
                                "id": "hosted-search", "status": "completed", "operation": "search",
                                "provider_label": "百炼", "provider_id": self.provider_id, "native": True,
                            })
                    choices = output.get("choices")
                    if not isinstance(choices, list) or not choices:
                        continue
                    choice = choices[0]
                    if not isinstance(choice, dict):
                        continue
                    raw_finish = choice.get("finish_reason")
                    if isinstance(raw_finish, str) and raw_finish and raw_finish != "null":
                        finish_reason = raw_finish
                        completed = True
                    message = choice.get("message")
                    if not isinstance(message, dict):
                        continue
                    content = message.get("content")
                    if isinstance(content, str) and content:
                        for text_delta in self._text_deltas(content):
                            yield ProviderStreamEvent("text_delta", content=text_delta)
                    reasoning = message.get("reasoning_content")
                    if isinstance(reasoning, str) and reasoning:
                        for reasoning_delta in self._text_deltas(reasoning):
                            yield ProviderStreamEvent(
                                "reasoning_delta",
                                content=reasoning_delta,
                                reasoning_kind="summary",
                            )
        if not completed and not finish_reason:
            raise ProviderHTTPError(
                "DashScope native stream ended before completion"
            )
        yield ProviderStreamEvent("completed", finish_reason=finish_reason)

    def stream_chat(
        self,
        messages: list[ProviderChatMessage],
        *,
        tools: list[dict[str, Any]] | None = None,
    ) -> Iterable[ProviderStreamEvent]:
        if tools is None and self._use_native_dashscope(messages):
            self.last_usage = {}
            self.last_request_id = None
            self.last_sources = []
            try:
                yield from self._stream_native_dashscope(messages)
            except httpx.TimeoutException as exc:
                raise ProviderTimeoutError("DashScope native stream timed out") from exc
            except httpx.HTTPError as exc:
                raise ProviderHTTPError(
                    f"DashScope native stream transport failed ({type(exc).__name__})"
                ) from exc
            return
        yield from super().stream_chat(messages, tools=tools)

    def generate_json(
        self,
        prompt: str,
        schema_name: str,
        schema: dict[str, Any],
    ) -> dict[str, Any]:
        # DashScope JSON mode rejects enable_thinking=true. Models that require
        # thinking must therefore use an ordinary chat completion whose prompt
        # carries the schema instead of being rejected before the HTTP call.
        if self.capabilities.get("thinking_required") is True:
            return self._generate_prompted_json(
                prompt,
                schema_name,
                _strict_json_schema(schema),
                schema,
            )
        original_options = self.call_options
        if original_options is not None:
            self.call_options = ModelCallOptions(
                thinking_mode="off",
                actual_reasoning_effort=None,
                reasoning_parameter=original_options.reasoning_parameter,
                search_route="disabled",
                native_web_search=False,
                provider_options={"enable_thinking": False},
            )
        try:
            return super().generate_json(prompt, schema_name, schema)
        finally:
            self.call_options = original_options
