from __future__ import annotations

import logging
import threading
import time
from functools import partial
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.secret_store import SecretStoreUnavailable, secret_store_from_settings
from app.domain.models import (
    ProviderConfig,
    ProviderSecret,
    Workspace,
)
from app.domain.settings import FUNCTIONAL_MODEL_DEFAULTS_SETTING_KEY
from app.providers.local.memory import LocalWorkspaceMemoryProvider
from app.providers.local.model import LocalDemoModelProvider, UnavailableModelProvider
from app.providers.catalog import (
    FETCH_PROVIDER_TYPES,
    IMAGE_GENERATION_PROVIDER_TYPES,
    IMAGE_SEARCH_PROVIDER_TYPES,
    MEMORY_PROVIDER_TYPES,
    MODEL_PROVIDER_TYPES,
    REST_IMAGE_SEARCH_PROVIDER_TYPES,
    SEARCH_PROVIDER_TYPES,
    TRANSCRIPTION_PROVIDER_TYPES,
    TTS_PROVIDER_TYPES,
    VISION_PROVIDER_TYPES,
    provider_type_spec,
)
from app.providers.host_service_resolver import (
    HOST_BRIDGE_TOKEN_HEADER,
    is_loopback_url,
    read_bridge_token,
    resolve_host_service_url,
)

from app.providers.ports.fetch import FetchProviderPort
from app.providers.ports.image_generation import ImageGenerationProviderPort
from app.providers.ports.model import ModelProviderPort
from app.providers.ports.memory import MemoryProviderPort
from app.providers.ports.search import SearchProviderPort
from app.providers.ports.transcription import TranscriptionProviderPort
from app.providers.ports.tts import TTSProviderPort
from app.providers.remote.dashscope_realtime import DashScopeRealtimeASRProvider
from app.providers.remote.volcengine_tts import (
    DEFAULT_ENDPOINT as VOLCENGINE_TTS_DEFAULT_ENDPOINT,
    SUPPORTED_MODELS,
    VolcengineBidirectionalTTSProvider,
)


def _resolve_provider_base_url(
    settings: Settings,
    provider_type: str,
    base_url: str | None,
) -> str | None:
    """Apply the Host Service Resolver to ANY user-configured provider base URL.

    Loopback URLs are rewritten per the host-access strategy (Host Service
    Bridge / trusted-desktop direct) so real-machine services stay reachable
    from inside the whole-app Docker deployment — covering model, embedding,
    image, transcription, search (SearXNG), fetch (Crawl4AI/Firecrawl), deep
    search and memory lanes alike. Non-loopback remote URLs, fixed-origin
    providers and source installs (``npm run dev`` / personal_desktop) pass
    through unchanged: zero impact outside Docker.
    """
    if not base_url:
        return base_url
    return resolve_host_service_url(
        provider_type=provider_type,
        base_url=base_url,
        host_bridge_url=settings.effective_host_bridge_url,
        deployment_profile=settings.deployment_profile,
        host_access_mode=settings.effective_host_access_mode,
    )
from app.providers.remote.transcription import (
    DashScopeAsyncTranscriptionProvider,
    OpenAICompatibleTranscriptionProvider,
    is_async_transcription_model,
)
from app.providers.remote.anysearch import AnySearchSearchProvider
from app.providers.model_options import (
    ModelCapabilityError,
    chat_adapter_capabilities,
    clamp_max_output_tokens,
    model_capabilities_for_model,
    resolve_model_call_options,
    runtime_context_limits,
)
from app.providers.dialects import uses_deepseek_native_adapter
from app.providers.model_catalog import unified_model_defaults
from app.providers.qwen_catalog import dashscope_base_url, is_dashscope_api_base_url, is_dashscope_origin, protocol_family_for
from app.providers.remote.dashscope import DashScopeNativeProvider
from app.providers.remote.deepseek import (
    DeepSeekChatProvider,
)
from app.providers.remote.openai import (
    OpenAICompatibleChatProvider,
    OpenAIResponsesProvider,
    QwenChatProvider,
    normalize_openai_api_base_url,
)
from app.providers.remote.anthropic import AnthropicMessagesProvider, normalize_anthropic_api_base_url
from app.providers.remote.gemini import GeminiProvider
from app.providers.remote.copilot import COPILOT_BASE_URL, GitHubCopilotChatProvider, GitHubCopilotResponsesProvider
from app.providers.remote.codex import (
    CODEX_BASE_URL,
    CodexAuthError,
    ensure_fresh_codex_credentials,
    needs_codex_refresh,
    parse_codex_credentials,
)
from app.providers.remote.codex_provider import CodexResponsesProvider
from app.providers.remote.images import (
    OpenAIImagesProvider,
    UnavailableImageGenerationProvider,
)
from app.providers.remote.image_search import ImageSearchProvider, ImageSearchRouter
from app.providers.remote.ollama import (
    OllamaChatProvider,
    OllamaEmbeddingProvider,
    OllamaResponsesProvider,
    _ollama_transport,
    is_ollama_provider_type,
    normalize_ollama_api_base_url,
    resolve_ollama_api_key,
)
from app.providers.remote.ollama_cloud import (
    OllamaCloudChatProvider,
    OllamaCloudSearchProvider,
)
from app.providers.remote.fetch import (
    Crawl4AIHTTPFetchProvider,
    FetchProviderError,
    FirecrawlFetchProvider,
    UnavailableFetchProvider,
)
from app.providers.sandbox_fetch import SandboxFetchProvider
from app.providers.remote.qwen_tools import QwenResponsesToolProvider
from app.providers.remote.search import (
    SearXNGSearchProvider,
    UnavailableSearchProvider,
    normalize_domain,
)
from app.providers.remote.memory import (
    Mem0PlatformAdapter,
    UnavailableMemoryProvider,
    mem0_entity_id,
)
from app.providers.provider_plan_cache import (
    ProviderRowSnapshot,
    cached_first_provider_row,
    cached_provider_rows,
    cached_secret_for_provider,
    cached_workspace_setting_value,
    invalidate_provider_plan_cache as invalidate_provider_plan_cache,
)
from app.services.provider_secrets import (
    ProviderSecretRevoked,
    decrypt_secret_fields,
)

logger = logging.getLogger(__name__)


def _provider_priority_order():
    return (
        func.coalesce(
            ProviderConfig.capabilities["provider_priority"].as_integer(), 0
        ).desc(),
        ProviderConfig.updated_at.desc(),
    )


def _secret_for_provider(
    db: Session,
    workspace_id: str,
    provider: ProviderConfig | ProviderRowSnapshot,
    settings: Settings,
) -> str | None:
    snapshot = cached_secret_for_provider(db, workspace_id, provider.id)
    if snapshot is None:
        return None
    if snapshot.revoked_at is not None or not snapshot.ciphertext:
        raise ProviderSecretRevoked("The Provider secret has been revoked")
    return decrypt_secret_fields(
        settings,
        ciphertext=snapshot.ciphertext,
        algorithm=snapshot.algorithm,
        key_provider=snapshot.key_provider,
        key_version=snapshot.key_version,
    )


def _log_secret_failure(
    workspace_id: str,
    provider: ProviderConfig | ProviderRowSnapshot,
    exc: Exception,
) -> None:
    """Log why a provider's secret lookup failed before it is skipped.

    A revoked secret is an expected, operator-driven state, so it is skipped
    quietly at debug level. Any other failure — ciphertext corruption, key-ring
    change, decrypt error — is an operational anomaly worth a warning, so a
    "provider unavailable" result stays debuggable from logs instead of silent.
    """
    if isinstance(exc, ProviderSecretRevoked):
        logger.debug(
            "Provider %s (workspace %s): secret revoked, skipping",
            provider.id,
            workspace_id,
        )
        return
    logger.warning(
        "Provider %s (workspace %s): secret lookup failed, skipping: %s",
        provider.id,
        workspace_id,
        exc,
        exc_info=True,
    )


def _web_fetch_policy_domains(db: Session, workspace_id: str) -> frozenset[str]:
    """Load the fetch allowlist (unified ``access.allowlist`` when persisted).

    An empty result means the workspace has no persistent web-fetch allowlist,
    so the sandbox fetch path stays disabled and the caller falls back to the
    explicit remote / Qwen provider (unless ``access_allow_all`` is on).
    """
    if access_allowlist_persisted(db, workspace_id):
        return access_allowlist_domains(db, workspace_id)
    return _workspace_policy_domains(db, workspace_id, "web_fetch.policy")


def research_policy_domains(db: Session, workspace_id: str) -> frozenset[str]:
    """Load the workspace source allowlist used by search.

    Uses the unified ``access.allowlist`` once persisted; before that, falls
    back to the legacy ``research.policy`` list so existing workspaces keep
    their behavior until the unified list is saved.
    """

    if access_allowlist_persisted(db, workspace_id):
        return access_allowlist_domains(db, workspace_id)
    return _workspace_policy_domains(db, workspace_id, "research.policy")


ACCESS_ALLOWLIST_SETTING_KEY = "access.allowlist"


def access_allowlist_persisted(db: Session, workspace_id: str) -> bool:
    """Whether the workspace has an explicit unified allowlist setting."""
    from app.providers.provider_plan_cache import cached_workspace_setting_value

    return (
        cached_workspace_setting_value(db, workspace_id, ACCESS_ALLOWLIST_SETTING_KEY)
        is not None
    )


def access_allowlist_domains(db: Session, workspace_id: str) -> frozenset[str]:
    """Normalized exact hosts from the unified ``access.allowlist``."""
    from app.providers.provider_plan_cache import cached_workspace_setting_value

    raw = cached_workspace_setting_value(
        db, workspace_id, ACCESS_ALLOWLIST_SETTING_KEY
    )
    if not isinstance(raw, dict):
        return frozenset()
    domains = raw.get("allowed_domains")
    if not isinstance(domains, list):
        return frozenset()
    return frozenset(
        {
            domain
            for item in domains
            if isinstance(item, str) and (domain := normalize_domain(item))
        }
    )


def access_allow_all(db: Session, workspace_id: str) -> bool:
    """Whether the workspace opted into no-interception mode (allow_all)."""
    from app.providers.provider_plan_cache import cached_workspace_setting_value

    raw = cached_workspace_setting_value(
        db, workspace_id, ACCESS_ALLOWLIST_SETTING_KEY
    )
    if not isinstance(raw, dict):
        return True
    return raw.get("allow_all", True) is True


SANDBOX_EGRESS_SETTING_KEY = "sandbox.egress"


def sandbox_egress_allow_public(db: Session, workspace_id: str) -> bool:
    """Whether the workspace enabled public sandbox outbound networking.

    A sandbox-only switch (distinct from the unified ``access.allowlist``
    ``allow_all`` that also disables search/fetch interception): when true, the
    generic Agent egress policy is derived with ``allow_all_public`` so sandbox
    containers may reach any public host through the egress proxy.
    Private/loopback/link-local/metadata targets stay denied at CONNECT time.
    """
    from app.providers.provider_plan_cache import cached_workspace_setting_value

    raw = cached_workspace_setting_value(
        db, workspace_id, SANDBOX_EGRESS_SETTING_KEY
    )
    if not isinstance(raw, dict):
        return True
    return raw.get("allow_public_network", True) is True


def _workspace_policy_domains(
    db: Session, workspace_id: str, key: str
) -> frozenset[str]:
    value = cached_workspace_setting_value(db, workspace_id, key) or {}
    raw = value.get("allowed_domains")
    if not isinstance(raw, list):
        return frozenset()
    return frozenset(
        {
            domain
            for item in raw
            if isinstance(item, str) and (domain := normalize_domain(item))
        }
    )


def _functional_model_target(
    db: Session,
    workspace_id: str,
    capability: str,
) -> tuple[str | None, str | None]:
    raw = (
        cached_workspace_setting_value(
            db, workspace_id, FUNCTIONAL_MODEL_DEFAULTS_SETTING_KEY
        )
        or {}
    )
    target = raw.get(capability) if isinstance(raw, dict) else None
    if not isinstance(target, dict):
        return None, None
    provider_id = str(target.get("provider_id") or "").strip() or None
    model_id = str(target.get("model_id") or "").strip() or None
    if (provider_id is None) != (model_id is None):
        return None, None
    return provider_id, model_id


def feature_model_target(
    db: Session,
    workspace_id: str,
    setting_key: str,
) -> dict[str, str]:
    """Resolve a per-feature model setting into factory keyword arguments.

    Feature models (``chat.auto_title_model``, ``practice.exercise_model``, ...)
    all share the same paired ``{provider_id, model_id}`` setting shape, so the
    result can be splatted straight into :func:`model_provider_for_workspace`.
    An unset, half-set or unreadable setting resolves to ``{}`` so the caller
    keeps falling back to the workspace default model instead of failing.
    """

    value = cached_workspace_setting_value(db, workspace_id, setting_key) or {}
    if not isinstance(value, dict):
        return {}
    provider_id = str(value.get("provider_id") or "").strip()
    model_id = str(value.get("model_id") or "").strip()
    if not provider_id or not model_id:
        return {}
    return {"provider_id": provider_id, "model_id": model_id}


def _pinned_model_rejection(capabilities: dict, model_id: str) -> str | None:
    """Why an explicitly pinned model id must be treated as unusable.

    Only covers the two facts the workspace actually owns: the model was deleted
    from this Provider's list, or a discovery snapshot exists and does not
    contain it any more. An empty catalog means "never discovered", so nothing
    is asserted there.
    """

    states = capabilities.get("model_states")
    if isinstance(states, dict) and states.get(model_id) is False:
        return "The selected model is disabled for this Provider"
    hidden = {
        str(item).strip()
        for item in capabilities.get("hidden_model_ids") or []
        if str(item).strip()
    }
    if model_id in hidden:
        return (
            "The selected model was removed from this Provider's model list; "
            "pick another model or discover models again"
        )
    if model_id in (capabilities.get("retired_model_ids") or []):
        return "This model was removed from the current Provider directory"
    known = {
        str(item).strip()
        for item in capabilities.get("discovered_model_ids") or []
        if str(item).strip()
    }
    known |= {
        str(key).strip() for key in (capabilities.get("models") or {}) if str(key).strip()
    }
    if known and model_id not in known:
        return (
            "The selected model is no longer in this Provider's model list; "
            "discover models again and pick one that still exists"
        )
    return None


_codex_refresh_locks = tuple(threading.Lock() for _ in range(64))


def _inference_credentials(engine, workspace_id, provider_id, settings, credentials):
    now = time.time()
    if not needs_codex_refresh(credentials, now):
        return ensure_fresh_codex_credentials(credentials, now=now)[0]
    from app.providers.provider_plan_cache import invalidate_provider_plan_cache
    from app.services.provider_secrets import decrypt_provider_secret, encrypt_provider_secret
    from app.core.database_routing import bind_workspace_writer_scope

    # Rotating tokens must be re-read after joining a concurrent refresh. No
    # transaction or DB connection is held by this helper across the HTTP call.
    lock = _codex_refresh_locks[hash((workspace_id, provider_id)) % len(_codex_refresh_locks)]
    with lock:
        filters = (ProviderSecret.workspace_id == workspace_id, ProviderSecret.provider_id == provider_id,
                   ProviderSecret.revoked_at.is_(None))
        with Session(engine) as read:
            record = read.scalar(select(ProviderSecret).where(*filters))
            if record is None:
                raise CodexAuthError("Codex credentials are no longer active")
            previous = record.ciphertext
            current = parse_codex_credentials(decrypt_provider_secret(settings, record))
        if credentials.account_id and current.account_id != credentials.account_id:
            raise CodexAuthError("Codex account changed before inference")
        fresh, changed = ensure_fresh_codex_credentials(current)
        if current.account_id and fresh.account_id != current.account_id:
            raise CodexAuthError("Codex account changed during refresh")
        if changed:
            encrypted = encrypt_provider_secret(settings, fresh.to_secret())
            with Session(engine) as write:
                bind_workspace_writer_scope(write, workspace_id)
                result = write.execute(update(ProviderSecret).where(*filters, ProviderSecret.ciphertext == previous).values(
                    ciphertext=encrypted.ciphertext, algorithm=encrypted.algorithm,
                    key_provider=encrypted.key_provider, key_version=encrypted.key_version,
                ))
                if result.rowcount != 1:
                    raise CodexAuthError("Codex credentials changed during refresh")
                write.commit()
            invalidate_provider_plan_cache(workspace_id, provider_id)
        return fresh


def model_provider_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
    model_id: str | None = None,
    thinking_mode: str | None = None,
    search_route: str | None = None,
    provider_id: str | None = None,
    disable_thinking_fallback: bool = False,
    prefer_fast: bool = False,
) -> ModelProviderPort:
    if provider_id is None and model_id is None:
        provider_id, model_id = _functional_model_target(
            db, workspace_id, "chat"
        )
    provider = cached_first_provider_row(
        db, workspace_id, MODEL_PROVIDER_TYPES, provider_id=provider_id,
        priority_order=() if provider_id else _provider_priority_order(),
    )
    if provider_id and provider is None:
        return UnavailableModelProvider(
            "The selected model provider is not enabled in this workspace",
            provider_id=provider_id,
            model_id=model_id or "unavailable",
        )
    if provider is not None:
        selected_model_id = model_id.strip() if model_id else ""
        capabilities = dict(provider.capabilities or {})
        # Recompute protocol facts from the current endpoint; an old discovery
        # snapshot or a model brand must never grant another gateway's dialect.
        capabilities["provider_family"] = provider.provider_type
        capabilities["protocol_family"] = protocol_family_for(provider.provider_type, provider.base_url)
        configured_model_id = str(capabilities.get("default_model") or "").strip()
        resolved_model_id = selected_model_id or configured_model_id
        if resolved_model_id:
            # Image-only models (qwen-image-edit-max, gpt-image-2) answer on a
            # generation endpoint, never /chat/completions.  Reject them as
            # text chat models up front instead of failing the stream mid-turn.
            defaults = unified_model_defaults(
                resolved_model_id, provider_type=provider.provider_type
            )
            if defaults.get("supports_text_output", True) is False:
                return UnavailableModelProvider(
                    "This model only outputs images and cannot be used as a "
                    "text chat model",
                    provider_id=provider.id,
                    model_id=resolved_model_id,
                )
        model_states = capabilities.get("model_states")
        if (
            isinstance(model_states, dict)
            and model_states.get(resolved_model_id) is False
        ):
            return UnavailableModelProvider(
                "The selected model is disabled for this Provider",
                provider_id=provider.id,
                model_id=resolved_model_id or "unavailable",
            )
        if selected_model_id:
            # A caller-pinned model id is a claim about this Provider's catalog,
            # so check it against the catalog we already have: a model the vendor
            # dropped or the workspace deleted would otherwise only surface as an
            # opaque upstream 404 minutes later, mid-generation.
            rejection = _pinned_model_rejection(capabilities, selected_model_id)
            if rejection:
                return UnavailableModelProvider(
                    rejection,
                    provider_id=provider.id,
                    model_id=selected_model_id,
                )
        # A model identifier is not a protocol declaration.  Compatible
        # gateways (for example DashScope) can expose hosted DeepSeek models,
        # but still require their own OpenAI-compatible request shape.  Routing
        # those models through ``DeepSeekChatProvider`` adds DeepSeek-only
        # fields such as ``thinking`` and breaks Agent tool calls at the
        # gateway.  Use the native adapter only for the legacy explicit type, a
        # declared DeepSeek identity, or the official DeepSeek API origin.
        #
        # 判定只有一处（``providers.dialects.provider_dialect``）：声明优先、域名兜底，
        # 且**认 ``/v1``**。以前这里用的是 ``is_deepseek_chat_configuration``——那是给
        # 带凭据的余额接口用的**严格**信任边界（path 必须为空或 ``/``），于是
        # ``https://api.deepseek.com/v1`` 这样的官方行被判成"通用网关"，
        # 请求体里发的是 ``enable_thinking``（DeepSeek 不认）而不是原生 ``thinking``，
        # 真机上表现为"文字链路关得掉思考、语音链路关不掉"（见 dialects 模块注释）。
        is_deepseek = (
            provider.provider_type == "deepseek_chat"
            or uses_deepseek_native_adapter(
                provider.provider_type,
                provider.base_url,
                capabilities,
            )
        )
        # Qwen was historically created through the generic
        # ``openai_compatible_chat`` preset.  Keep those existing rows on the
        # DashScope-aware adapter too; otherwise fast mode never gets Qwen's
        # explicit ``enable_thinking=false`` request field.  The endpoint is the
        # decisive signal: DashScope also hosts DeepSeek, GLM, Kimi and MiniMax
        # weights, and those models still need DashScope's request shape — a
        # model-name test alone leaves them on the generic adapter, where the
        # hosted search switch silently does nothing.
        is_qwen = (
            provider.provider_type == "qwen"
            or is_dashscope_origin(provider.base_url)
        )
        if is_deepseek:
            # Provider-level defaults are protocol facts, not a hard-coded
            # model catalogue. Individual discovered models may still override
            # these values through their versioned capability snapshot.
            # DeepSeek 官方直连（api.deepseek.com）的 reasoning_effort 档位语义
            # 直通（low/medium 档真正发 low/medium），区别于 DashScope 托管模型
            # 仅 high/max 两档的旧映射。
            capabilities = {
                "reasoning_efforts": ["low", "high", "max"],
                "thinking_mapping": {
                    "off": None,
                    "low": "low",
                    "high": "high",
                    "max": "max",
                },
                "default_thinking_mode": "off",
                "reasoning_parameter": "reasoning_effort",
                "hosted_web_search": True,
                "default_search_route": "auto",
                **capabilities,
            }
        if not provider.remote_capability:
            return UnavailableModelProvider(
                "The enabled remote model provider has not declared remote capability",
                provider_id=provider.id,
                model_id=resolved_model_id or "unavailable",
            )
        if not provider.base_url:
            return UnavailableModelProvider(
                "The enabled model provider has no base URL",
                provider_id=provider.id,
                model_id=resolved_model_id or "unavailable",
            )
        if not resolved_model_id:
            return UnavailableModelProvider(
                "The enabled model provider has no default model",
                provider_id=provider.id,
            )
        try:
            api_key = _secret_for_provider(db, workspace_id, provider, settings)
        except Exception as exc:  # intentional log-and-skip
            _log_secret_failure(workspace_id, provider, exc)
            return UnavailableModelProvider(
                "The enabled model provider secret cannot be decrypted",
                provider_id=provider.id,
                model_id=resolved_model_id,
            )
        # Ollama is local by default and does not require a real secret; the
        # adapter substitutes the conventional ``ollama`` bearer when empty.
        if not api_key and not is_ollama_provider_type(provider.provider_type):
            return UnavailableModelProvider(
                "The enabled model provider has no usable encrypted secret",
                provider_id=provider.id,
                model_id=resolved_model_id,
            )
        # Host Service Resolver: a containerized deployment keeps the logical
        # loopback URL in the provider row and rewrites it per the host-access
        # strategy (bridge / trusted-desktop direct) so real-machine services
        # stay reachable from inside Docker. Applies to EVERY provider type
        # with a user-configured base_url (Ollama, OpenAI-compatible local
        # gateways like Sub2API, local MCP-style APIs, ...); non-loopback
        # remote URLs and fixed-origin providers pass through unchanged.
        resolved_base_url = (
            resolve_host_service_url(
                provider_type=provider.provider_type,
                base_url=provider.base_url,
                host_bridge_url=settings.effective_host_bridge_url,
                deployment_profile=settings.deployment_profile,
                host_access_mode=settings.effective_host_access_mode,
            )
            if provider.base_url
            else None
        )
        if provider.provider_type == "codex_chatgpt":
            # The Codex backend is the only origin these OAuth tokens are
            # accepted by, so the row's URL never redirects the credential.
            effective_base_url = CODEX_BASE_URL
        elif provider.provider_type == "openai_responses":
            effective_base_url = normalize_openai_api_base_url(resolved_base_url)
        elif provider.provider_type == "github_copilot":
            effective_base_url = COPILOT_BASE_URL
        elif provider.provider_type == "anthropic_messages":
            effective_base_url = normalize_anthropic_api_base_url(resolved_base_url)
        elif is_ollama_provider_type(provider.provider_type) or provider.provider_type == "ollama_cloud":
            effective_base_url = normalize_ollama_api_base_url(resolved_base_url)
        else:
            effective_base_url = resolved_base_url
        extra_headers = _extra_headers_from_capabilities(capabilities)
        # Authenticate the outbound bridge hop when a loopback provider URL
        # was rewritten to the Host Service Bridge (token file is mounted by
        # compose; missing token simply means the bridge will deny — the
        # frontend surfaces that with an actionable hint). Direct mode has no
        # bridge URL, so no token is sent.
        if (
            effective_base_url
            and settings.effective_host_bridge_url
            and provider.base_url
            and is_loopback_url(provider.base_url)
        ):
            bridge_token = read_bridge_token(settings.host_bridge_token_file)
            if bridge_token:
                extra_headers = {
                    **(extra_headers or {}),
                    HOST_BRIDGE_TOKEN_HEADER: bridge_token,
                }
        effective_model_capabilities = model_capabilities_for_model(
            capabilities,
            resolved_model_id,
            base_url=effective_base_url,
        )
        snapshot = chat_adapter_capabilities(
            effective_model_capabilities,
            connection_revision=capabilities.get("connection_revision", ""),
        )
        common = {
            "provider_id": provider.id,
            # Keep the persisted provider type unchanged for legacy workspaces,
            # but make the adapter trace the effective protocol truth.
            "provider_type": provider.provider_type,
            "model_id": resolved_model_id,
            "base_url": effective_base_url,
            "api_key": api_key,
            "context_window_tokens": snapshot["context_limit_tokens"],
            "max_output_tokens": snapshot["max_output_tokens"],
            "extra_headers": extra_headers,
            "supports_image_input": snapshot["supports_image_input"],
            "image_input_mode": snapshot["image_input_mode"],
            "capabilities": snapshot,
        }
        try:
            common["call_options"] = resolve_model_call_options(
                capabilities,
                resolved_model_id,
                thinking_mode=thinking_mode,
                search_route=search_route,
                disable_thinking_fallback=disable_thinking_fallback,
                prefer_fast=prefer_fast,
            )
        except ModelCapabilityError as exc:
            return UnavailableModelProvider(
                str(exc),
                provider_id=provider.id,
                model_id=resolved_model_id,
            )
        if provider.provider_type == "codex_chatgpt":
            try:
                credentials = parse_codex_credentials(api_key)
            except CodexAuthError as exc:
                return UnavailableModelProvider(
                    str(exc),
                    provider_id=provider.id,
                    model_id=resolved_model_id,
                )
            common["capabilities"]["codex_plan_type"] = credentials.plan_type
            return CodexResponsesProvider(**common, credentials=credentials, credential_loader=partial(
                _inference_credentials, db.get_bind().engine, workspace_id, provider.id, settings,
            ))
        if provider.provider_type == "openai_responses":
            return OpenAIResponsesProvider(**common)
        if provider.provider_type == "github_copilot":
            routes = capabilities.get("copilot_endpoints")
            if isinstance(routes, dict):
                route = routes.get(resolved_model_id)
                if route not in ("chat", "responses"):
                    return UnavailableModelProvider(
                        "当前 Copilot 目录未提供此模型的可用端点，请刷新模型列表。",
                        provider_id=provider.id, model_id=resolved_model_id,
                    )
                common["capabilities"]["copilot_endpoint"] = route
                if route == "responses":
                    return GitHubCopilotResponsesProvider(**common)
            return GitHubCopilotChatProvider(
                **common,
                structured_output_mode="json_schema",
                supports_structured_chat=True,
            )
        if provider.provider_type == "anthropic_messages":
            return AnthropicMessagesProvider(**common)
        if provider.provider_type == "gemini_native":
            return GeminiProvider(**common)
        if provider.provider_type in {"ollama", "ollama_cloud"}:
            local = provider.provider_type == "ollama"
            if local:
                common["api_key"] = resolve_ollama_api_key(api_key)
            protocol = capabilities.get("model_protocol")
            if protocol in ("openai_responses", "anthropic_messages"):
                # Keep Ollama credentials, host bridge and proxy policy independent
                # of the format. Never negotiate OpenAI-only cache extensions here.
                common["capabilities"]["prompt_cache_key"] = False
                if local:
                    common["transport"] = _ollama_transport(None)
                if protocol == "openai_responses":
                    return OllamaResponsesProvider(**common)
                return AnthropicMessagesProvider(**common, authorization_scheme="bearer")
            if not local and protocol != "openai_compatible_chat":
                return OllamaCloudChatProvider(**common)
            return OllamaChatProvider(
                **common,
                structured_output_mode="json_object",
                supports_structured_chat=True,
            )
        if provider.provider_type == "deepseek_chat" or (
            provider.provider_type == "openai_compatible_chat" and is_deepseek
        ):
            return DeepSeekChatProvider(**common)
        if provider.provider_type in {"openai_compatible_chat", "qwen", "dashscope_native"}:
            structured_output_mode = capabilities.get("structured_output_mode") or "json_object"
            if structured_output_mode not in {None, "json_object", "json_schema"}:
                return UnavailableModelProvider(
                    "The enabled model provider has an unsupported structured output mode",
                    provider_id=provider.id,
                    model_id=resolved_model_id,
                )
            adapter = QwenChatProvider if is_qwen else OpenAICompatibleChatProvider
            if provider.provider_type == "dashscope_native":
                try:
                    common["base_url"] = dashscope_base_url(effective_base_url, native=True)
                except ValueError as exc:
                    return UnavailableModelProvider(str(exc), provider_id=provider.id, model_id=resolved_model_id)
                adapter = DashScopeNativeProvider
            qwen_options = {}
            if is_qwen:
                qwen_options["preserve_thinking"] = (
                    effective_model_capabilities.get("preserve_thinking") is True
                )
            return adapter(
                **common,
                structured_output_mode=structured_output_mode,
                supports_structured_chat=True,
                **qwen_options,
            )

    local_provider = db.scalar(
        select(ProviderConfig).where(
            ProviderConfig.workspace_id == workspace_id,
            ProviderConfig.enabled.is_(True),
            ProviderConfig.provider_type == "local_mock",
        ).order_by(*_provider_priority_order())
    )
    if local_provider is not None and settings.enable_local_demo_provider:
        selected_model_id = model_id.strip() if model_id else ""
        if selected_model_id and selected_model_id != LocalDemoModelProvider.model_id:
            return UnavailableModelProvider(
                "The requested model is not available because no remote model provider is enabled",
                model_id=selected_model_id,
            )
        return LocalDemoModelProvider()
    return UnavailableModelProvider(
        "No model provider is enabled for this workspace"
    )


def _extra_headers_from_capabilities(capabilities: dict) -> dict[str, str]:
    raw = capabilities.get("extra_headers") or capabilities.get("request_headers")
    if not isinstance(raw, dict):
        return {}
    headers: dict[str, str] = {}
    for key, value in raw.items():
        name = str(key).strip()
        text = str(value).strip() if value is not None else ""
        if not name or not text:
            continue
        if name.casefold() in {
            "authorization",
            "x-api-key",
            "api-key",
            "proxy-authorization",
        }:
            continue
        headers[name] = text
    return headers


def _qwen_model_candidates(
    capabilities: dict,
    *preferred_model_ids: str | None,
) -> list[str]:
    """Return enabled Qwen model IDs in explicit-to-discovered priority order."""

    raw_states = capabilities.get("model_states")
    states = raw_states if isinstance(raw_states, dict) else {}
    raw_discovered = capabilities.get("discovered_model_ids")
    discovered = raw_discovered if isinstance(raw_discovered, list) else []
    raw_models = capabilities.get("models")
    configured = raw_models.keys() if isinstance(raw_models, dict) else []
    candidates = [
        *preferred_model_ids,
        str(capabilities.get("default_model") or ""),
        *discovered,
        *configured,
    ]
    return [
        model_id
        for value in candidates
        if (model_id := str(value or "").strip())
        and states.get(model_id, True) is not False
        and _pinned_model_rejection(capabilities, model_id) is None
    ]


def image_provider_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
    model_id: str | None = None,
    provider_id: str | None = None,
) -> ImageGenerationProviderPort:
    if provider_id is None and model_id is None:
        provider_id, model_id = _functional_model_target(
            db, workspace_id, "image_generation"
        )
    provider = cached_first_provider_row(
        db, workspace_id, IMAGE_GENERATION_PROVIDER_TYPES, provider_id=provider_id
    )
    selected_model_id = model_id.strip() if model_id else ""
    if provider is None:
        return UnavailableImageGenerationProvider(
            (
                "The selected image generation provider is not enabled in this workspace"
                if provider_id
                else "No image generation provider is enabled for this workspace"
            ),
            provider_id=provider_id or "unavailable",
            model_id=selected_model_id or "unavailable",
        )

    capabilities = dict(provider.capabilities or {})
    configured_model_id = str(
        capabilities.get("default_image_generation_model_id") or ""
    ).strip()
    resolved_model_id = selected_model_id or configured_model_id

    def unavailable(reason: str) -> UnavailableImageGenerationProvider:
        return UnavailableImageGenerationProvider(
            reason,
            provider_id=provider.id,
            model_id=resolved_model_id or "unavailable",
        )

    configured_model_ids = {
        str(item).strip()
        for item in capabilities.get("discovered_model_ids", [])
        if isinstance(item, str) and item.strip()
    }
    if configured_model_id:
        configured_model_ids.add(configured_model_id)
    raw_model_states = capabilities.get("model_states")
    model_states = (
        raw_model_states
        if isinstance(raw_model_states, dict)
        else {}
    )
    enabled_model_ids = {
        item for item in configured_model_ids if model_states.get(item, True) is not False
    }
    if resolved_model_id and resolved_model_id not in enabled_model_ids:
        return unavailable(
            "The selected image generation model is not configured and enabled "
            "for this workspace Provider"
        )
    if not provider.remote_capability:
        return unavailable(
            "The enabled image generation provider has not declared remote capability"
        )
    if not provider.base_url:
        return unavailable("The enabled image generation provider has no base URL")
    if not resolved_model_id:
        return unavailable(
            "The enabled image generation provider has no default image generation model"
        )
    try:
        api_key = _secret_for_provider(db, workspace_id, provider, settings)
    except Exception as exc:  # intentional log-and-skip
        _log_secret_failure(workspace_id, provider, exc)
        return unavailable(
            "The enabled image generation provider secret cannot be decrypted"
        )
    if not api_key:
        return unavailable(
            "The enabled image generation provider has no usable encrypted secret"
        )
    output_format = str(capabilities.get("image_output_format") or "png").strip()
    try:
        timeout_seconds = float(
            capabilities.get("image_generation_timeout_seconds") or 180.0
        )
    except (TypeError, ValueError):
        return unavailable(
            "The enabled image generation provider has an invalid timeout configuration"
        )
    if not 1.0 <= timeout_seconds <= 600.0:
        return unavailable(
            "The enabled image generation provider timeout must be between 1 and 600 seconds"
        )
    try:
        return OpenAIImagesProvider(
            provider_id=provider.id,
            model_id=resolved_model_id,
            base_url=_resolve_provider_base_url(settings, provider.provider_type, provider.base_url),
            api_key=api_key,
            output_format=output_format,
            timeout_seconds=timeout_seconds,
        )
    except ValueError as exc:
        return unavailable(str(exc))


def vision_provider_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
    model_id: str | None = None,
    provider_id: str | None = None,
) -> ModelProviderPort:
    """Resolve an enabled vision companion for describe-then-answer turns.

    Vision Providers reuse the chat adapters with ``supports_image_input=True``
    forced.  They are never a silent fallback for ordinary text chat — only
    ChatService image orchestration may call this helper.
    """

    if provider_id is None and model_id is None:
        provider_id, model_id = _functional_model_target(
            db, workspace_id, "vision"
        )
    provider = cached_first_provider_row(
        db, workspace_id, VISION_PROVIDER_TYPES, provider_id=provider_id
    )
    selected_model_id = model_id.strip() if model_id else ""
    if provider is None:
        if provider_id is None:
            qwen_vision = _qwen_vision_companion_for_workspace(
                db,
                workspace_id,
                settings,
                model_id=selected_model_id or None,
            )
            if qwen_vision is not None:
                return qwen_vision
        return UnavailableModelProvider(
            (
                "The selected vision provider is not enabled in this workspace"
                if provider_id
                else "No vision provider is enabled for this workspace"
            ),
            provider_id=provider_id or "unavailable",
            model_id=selected_model_id or "unavailable",
        )

    capabilities = dict(provider.capabilities or {})
    capabilities["provider_family"] = "openai_responses" if provider.provider_type == "openai_responses_vision" else "openai_compatible_chat"
    capabilities["protocol_family"] = protocol_family_for(provider.provider_type, provider.base_url)
    configured_model_id = str(
        capabilities.get("default_vision_model_id")
        or capabilities.get("default_model")
        or ""
    ).strip()
    resolved_model_id = selected_model_id or configured_model_id

    def unavailable(reason: str) -> UnavailableModelProvider:
        return UnavailableModelProvider(
            reason,
            provider_id=provider.id,
            model_id=resolved_model_id or "unavailable",
        )

    if not provider.remote_capability:
        return unavailable(
            "The enabled vision provider has not declared remote capability"
        )
    if not provider.base_url:
        return unavailable("The enabled vision provider has no base URL")
    if not resolved_model_id:
        return unavailable(
            "The enabled vision provider has no default vision model"
        )
    rejection = _pinned_model_rejection(capabilities, resolved_model_id)
    if rejection:
        return unavailable(rejection)
    try:
        api_key = _secret_for_provider(db, workspace_id, provider, settings)
    except Exception as exc:  # intentional log-and-skip
        _log_secret_failure(workspace_id, provider, exc)
        return unavailable("The enabled vision provider secret cannot be decrypted")
    if not api_key:
        return unavailable(
            "The enabled vision provider has no usable encrypted secret"
        )

    if provider.provider_type == "openai_responses_vision":
        effective_base_url = normalize_openai_api_base_url(
            _resolve_provider_base_url(settings, provider.provider_type, provider.base_url)
        )
    else:
        effective_base_url = _resolve_provider_base_url(settings, provider.provider_type, provider.base_url)
    extra_headers = _extra_headers_from_capabilities(capabilities)
    effective = model_capabilities_for_model(capabilities, resolved_model_id)
    window, limit = runtime_context_limits(effective, default_window=128_000)
    if effective.get("supports_image_input") is False and (
        effective.get("models_dev_known") is True or effective.get("capability_source") in {"user_declared", "provider_probe"}
    ):
        return unavailable("The selected vision model does not support image input")
    common = {
        "provider_id": provider.id,
        "provider_type": provider.provider_type,
        "model_id": resolved_model_id,
        "base_url": effective_base_url,
        "api_key": api_key,
        "context_window_tokens": limit,
        "max_output_tokens": clamp_max_output_tokens(int(effective.get("max_output_tokens") or 2_048), limit),
        "extra_headers": extra_headers,
        # Vision companions always accept image parts; the catalog role is the
        # capability source, not a per-model user toggle on the primary LLM.
        "supports_image_input": True,
        "image_input_mode": "native",
        "capabilities": {
            **effective,
            "context_window_tokens": window,
            "context_limit_tokens": limit,
            "supports_image_input": True,
            "supports_video_input": effective.get("supports_video_input") is True,
            "image_input_mode": "native",
        },
    }
    try:
        common["call_options"] = resolve_model_call_options(
            capabilities,
            resolved_model_id,
            thinking_mode="medium" if effective.get("thinking_required") is True else "off",
            search_route="disabled",
        )
    except ModelCapabilityError as exc:
        return unavailable(str(exc))

    if provider.provider_type == "openai_responses_vision":
        return OpenAIResponsesProvider(**common)
    if provider.provider_type == "openai_compatible_vision":
        structured_output_mode = capabilities.get("structured_output_mode")
        if structured_output_mode not in {None, "json_object", "json_schema"}:
            return unavailable(
                "The enabled vision provider has an unsupported structured output mode"
            )
        return OpenAICompatibleChatProvider(
            **common,
            structured_output_mode=structured_output_mode,
            supports_structured_chat=True,
        )
    return unavailable(
        f"Unsupported vision provider type: {provider.provider_type}"
    )


def _qwen_vision_companion_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
    *,
    model_id: str | None = None,
) -> ModelProviderPort | None:
    providers = list(
        db.scalars(
            select(ProviderConfig)
            .where(
                ProviderConfig.workspace_id == workspace_id,
                ProviderConfig.enabled.is_(True),
                ProviderConfig.remote_capability.is_(True),
                ProviderConfig.provider_type.in_(("qwen", "dashscope_native")),
            )
            .order_by(*_provider_priority_order())
        ).all()
    )
    for provider in providers:
        capabilities = dict(provider.capabilities or {})
        capabilities["provider_family"] = provider.provider_type
        capabilities["protocol_family"] = protocol_family_for(provider.provider_type, provider.base_url)
        if not provider.base_url:
            continue
        selected = next(
            (
                (candidate, effective)
                for candidate in _qwen_model_candidates(
                    capabilities,
                    model_id,
                    str(capabilities.get("vision_companion_model_id") or ""),
                )
                if (
                    effective := model_capabilities_for_model(
                        capabilities,
                        candidate,
                    )
                ).get("supports_image_input")
                is True
            ),
            None,
        )
        if selected is None:
            continue
        resolved_model_id, effective = selected
        try:
            api_key = _secret_for_provider(db, workspace_id, provider, settings)
        except Exception as exc:  # intentional log-and-skip
            _log_secret_failure(workspace_id, provider, exc)
            continue
        if not api_key:
            continue
        try:
            call_options = resolve_model_call_options(
                capabilities,
                resolved_model_id,
                thinking_mode=(
                    "medium" if effective.get("thinking_required") is True else "off"
                ),
                search_route="disabled",
            )
        except ModelCapabilityError:
            continue
        adapter = DashScopeNativeProvider if provider.provider_type == "dashscope_native" else QwenChatProvider
        return adapter(
            provider_id=provider.id,
            provider_type=provider.provider_type,
            model_id=resolved_model_id,
            base_url=_resolve_provider_base_url(settings, provider.provider_type, provider.base_url),
            api_key=api_key,
            context_window_tokens=int(
                effective.get("context_limit_tokens")
                or effective.get("context_window_tokens")
                or 256_000
            ),
            max_output_tokens=min(
                int(effective.get("max_output_tokens") or 4_096),
                4_096,
            ),
            call_options=call_options,
            supports_image_input=True,
            image_input_mode="native",
            capabilities=effective,
            extra_headers=_extra_headers_from_capabilities(capabilities),
            structured_output_mode="json_object",
            supports_structured_chat=True,
            preserve_thinking=effective.get("preserve_thinking") is True,
        )
    return None


def search_provider_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
    route: str | None = None,
) -> SearchProviderPort | None:
    default_provider_id, _ = _functional_model_target(
        db, workspace_id, "search"
    )
    if route == "disabled":
        return None
    if route == "model_native":
        # The model normally runs this search inside its own invocation, so no
        # external SearchProvider is required.  DashScope is the exception: its
        # hosted ``enable_search`` switch is a whole-turn alternative to
        # function calling and is dropped whenever a request carries ``tools``
        # (see QwenChatProvider._apply_call_options).  An Agent turn always
        # carries tools, so offer the Qwen Responses companion as an explicit
        # tool lane instead — otherwise Agent mode on a Qwen model would have no
        # way to reach the web at all.  Callers on the hosted path ignore this
        # provider by short-circuiting on the route before they use it.
        return _qwen_companion_for_workspace(
            db,
            workspace_id,
            settings,
            capability="hosted_web_search",
        )
    provider_types = SEARCH_PROVIDER_TYPES
    if route == "local":
        provider_types = {"searxng"}
    elif route == "external":
        provider_types = SEARCH_PROVIDER_TYPES - {"searxng"}
    providers = list(db.scalars(
        select(ProviderConfig)
        .where(
            ProviderConfig.workspace_id == workspace_id,
            ProviderConfig.enabled.is_(True),
            ProviderConfig.remote_capability.is_(True),
            ProviderConfig.provider_type.in_(provider_types),
            *(
                [ProviderConfig.id == default_provider_id]
                if default_provider_id
                else []
            ),
        )
        .order_by(*_provider_priority_order())
    ).all())
    provider = providers[0] if providers else None
    if route == "auto" and len(providers) > 1:
        explicit = [
            item
            for item in providers
            if (item.capabilities or {}).get("auto_search_enabled") is True
        ]
        if explicit:
            provider = sorted(
                explicit,
                key=lambda item: int((item.capabilities or {}).get("auto_search_order") or 100),
            )[0]
        else:
            # Adding the optional keyless provider must preserve an existing
            # Auto route. Explicit selections above still take precedence.
            existing = [item for item in providers if item.provider_type != "webrouter"]
            if existing:
                providers = existing
                provider = providers[0]
            boundaries = {
                "local" if item.provider_type == "searxng" else "cloud"
                for item in providers
            }
            if len(boundaries) > 1:
                return UnavailableSearchProvider(
                    "route_unconfigured",
                    "Auto search crosses local/cloud boundaries and requires an explicit authorized chain",
                )
    if (
        provider is None
        and default_provider_id is None
        and route in {None, "external", "auto"}
    ):
        qwen_tool = _qwen_companion_for_workspace(
            db,
            workspace_id,
            settings,
            capability="hosted_web_search",
            # 专用文搜图/图搜图 provider 同样通过 Responses API 提供联网搜索，
            # 在只配置了该 provider 的工作区中可作为搜索通道兜底。
            provider_types=("qwen_image_search", "qwen", "dashscope_native"),
        )
        if qwen_tool is not None:
            return qwen_tool
    if provider is None:
        if default_provider_id:
            return UnavailableSearchProvider(
                default_provider_id,
                "The configured default SearchProvider is unavailable",
            )
        return UnavailableSearchProvider(
            "unconfigured",
            f"No enabled SearchProvider matches route '{route or 'configured'}'",
        )
    if provider.provider_type == "webrouter":
        from app.providers.remote.search import WebRouterSearchProvider

        return WebRouterSearchProvider(provider_id=provider.id)
    if not provider.base_url:
        return UnavailableSearchProvider(provider.id, "Configured SearchProvider has no base URL")
    try:
        api_key = _secret_for_provider(db, workspace_id, provider, settings)
    except Exception as exc:  # intentional log-and-skip
        _log_secret_failure(workspace_id, provider, exc)
        return UnavailableSearchProvider(provider.id, "Configured SearchProvider secret cannot be decrypted")
    from app.providers.remote.search import CloudSearchProvider

    if provider.provider_type == "searxng":
        try:
            return SearXNGSearchProvider(
                provider_id=provider.id,
                base_url=_resolve_provider_base_url(settings, provider.provider_type, provider.base_url),
                api_key=api_key,
                allow_private_bridge_urls=settings.allow_private_bridge_urls,
            )
        except (ValueError, FetchProviderError) as exc:
            return UnavailableSearchProvider(provider.id, f"Configured SearchProvider is unavailable: {exc}")
    if not api_key:
        return UnavailableSearchProvider(provider.id, "Configured cloud SearchProvider has no encrypted secret")
    if provider.provider_type == "anysearch":
        try:
            return AnySearchSearchProvider(
                provider_id=provider.id,
                base_url=_resolve_provider_base_url(settings, provider.provider_type, provider.base_url),
                api_key=api_key,
            )
        except ValueError as exc:
            return UnavailableSearchProvider(provider.id, str(exc))
    if provider.provider_type == "ollama_cloud_search":
        try:
            return OllamaCloudSearchProvider(
                provider_id=provider.id,
                base_url=_resolve_provider_base_url(settings, provider.provider_type, provider.base_url),
                api_key=api_key,
            )
        except ValueError as exc:
            return UnavailableSearchProvider(provider.id, str(exc))
    try:
        return CloudSearchProvider(
            provider_id=provider.id,
            provider_type=provider.provider_type,
            base_url=_resolve_provider_base_url(settings, provider.provider_type, provider.base_url),
            api_key=api_key,
            allow_private_bridge_urls=settings.allow_private_bridge_urls,
        )
    except (ValueError, FetchProviderError) as exc:
        return UnavailableSearchProvider(provider.id, f"Configured SearchProvider is unavailable: {exc}")


# DashScope 系 Provider（qwen / qwen_image_search / openai_compatible_chat 指向
# DashScope 网关）没有专门的 transcription 角色，但共用同一把 DashScope key，
# 可作为转写通道兜底，避免用户为 ASR 重复配置一个 Provider 行。
DASHSCOPE_TRANSCRIPTION_FALLBACK_TYPES: frozenset[str] = frozenset(
    {"qwen", "dashscope_native", "qwen_image_search", "openai_compatible_chat", "openai_responses"}
)

# 兜底默认模型：文件转写 / 实时 / 异步录音识别。均已在 DashScope 网关验证可用。
DEFAULT_DASHSCOPE_STORED_ASR_MODEL = "qwen3-asr-flash"
DEFAULT_DASHSCOPE_REALTIME_ASR_MODEL = "qwen3-asr-flash-realtime"
DEFAULT_DASHSCOPE_ASYNC_ASR_MODEL = "paraformer-v2"


def _is_dashscope_provider_row(provider: ProviderConfig) -> bool:
    base_url = (provider.base_url or "").strip()
    if is_dashscope_api_base_url(base_url):
        return True
    # base_url 常带 /compatible-mode/v1 路径，必须解析 host 后再判断
    # （*.maas.aliyuncs.com 租户也讲同一套 DashScope 兼容方言）。
    try:
        host = (urlsplit(base_url).hostname or "").casefold()
    except ValueError:
        return False
    return host.endswith(".maas.aliyuncs.com")


def transcription_provider_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
    *,
    provider_id: str | None = None,
    model_id: str | None = None,
    purpose: str = "stored",
) -> TranscriptionProviderPort | None:
    if purpose not in {"stored", "realtime", "stored_async"}:
        raise ValueError(f"Unsupported transcription purpose: {purpose}")
    if purpose == "stored" and provider_id is None and model_id is None:
        provider_id, model_id = _functional_model_target(
            db, workspace_id, "transcription"
        )
    explicit_model = (model_id or "").strip()
    base_query = select(ProviderConfig).where(
        ProviderConfig.workspace_id == workspace_id,
        ProviderConfig.enabled.is_(True),
        ProviderConfig.remote_capability.is_(True),
    )
    if provider_id:
        base_query = base_query.where(ProviderConfig.id == provider_id)

    transcription_rows = list(
        db.scalars(
            base_query.where(
                ProviderConfig.provider_type.in_(TRANSCRIPTION_PROVIDER_TYPES)
            ).order_by(*_provider_priority_order())
        ).all()
    )
    # 没有专门转写角色时，复用已启用的 DashScope 系 Provider 及其密钥。
    fallback_rows: list[ProviderConfig] = []
    if not transcription_rows:
        fallback_rows = list(
            db.scalars(
                base_query.where(
                    ProviderConfig.provider_type.in_(
                        DASHSCOPE_TRANSCRIPTION_FALLBACK_TYPES
                    )
                ).order_by(*_provider_priority_order())
            ).all()
        )

    for provider in [*transcription_rows, *fallback_rows]:
        if provider is None or not provider.base_url:
            continue
        capabilities = dict(provider.capabilities or {})
        stored_model = str(
            capabilities.get("default_transcription_model_id") or ""
        ).strip()
        realtime_model = str(
            capabilities.get("default_realtime_transcription_model_id") or ""
        ).strip()
        async_model = str(
            capabilities.get("default_async_transcription_model_id") or ""
        ).strip()
        dashscope_row = _is_dashscope_provider_row(provider)
        # 兜底默认模型只作用于「非转写角色」的 DashScope 系行；显式配置了
        # transcription 角色的行保持旧语义（能力里没有就跳过）。
        fallback_default = (
            provider.provider_type in DASHSCOPE_TRANSCRIPTION_FALLBACK_TYPES
            and dashscope_row
        )
        if purpose == "realtime":
            resolved_model = explicit_model or realtime_model
            if not resolved_model and "realtime" in stored_model.casefold():
                # Legacy rows overloaded the stored key with the realtime model.
                resolved_model = stored_model
            if not resolved_model and fallback_default:
                resolved_model = DEFAULT_DASHSCOPE_REALTIME_ASR_MODEL
        elif purpose == "stored_async":
            resolved_model = explicit_model or async_model
            if not resolved_model and fallback_default:
                resolved_model = DEFAULT_DASHSCOPE_ASYNC_ASR_MODEL
            if not is_async_transcription_model(resolved_model):
                continue
        else:
            resolved_model = explicit_model or stored_model
            if not resolved_model and fallback_default:
                resolved_model = DEFAULT_DASHSCOPE_STORED_ASR_MODEL
        if not resolved_model:
            continue
        is_realtime = "realtime" in resolved_model.casefold()
        if (purpose == "realtime") != is_realtime:
            continue
        try:
            api_key = _secret_for_provider(db, workspace_id, provider, settings)
        except Exception as exc:  # intentional log-and-skip
            _log_secret_failure(workspace_id, provider, exc)
            continue
        if not api_key:
            continue
        if purpose == "stored_async":
            if not dashscope_row:
                continue
            return DashScopeAsyncTranscriptionProvider(
                provider_id=provider.id,
                model_id=resolved_model,
                base_url=_resolve_provider_base_url(settings, provider.provider_type, provider.base_url),
                api_key=api_key,
            )
        return OpenAICompatibleTranscriptionProvider(
            provider_id=provider.id,
            model_id=resolved_model,
            base_url=(dashscope_base_url(provider.base_url, native=False) if provider.provider_type == "dashscope_native"
                      else _resolve_provider_base_url(settings, provider.provider_type, provider.base_url)),
            api_key=api_key,
            timeout_seconds=float(capabilities.get("transcription_timeout_seconds") or 180),
            media_cache_root=Path(settings.storage_root) / ".prepared-media" / str(workspace_id),
            max_audio_bytes=capabilities.get("max_audio_bytes"),
            max_audio_seconds=capabilities.get("max_audio_seconds"),
        )
    return None


def realtime_asr_provider_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
    *,
    provider_id: str | None = None,
    model_id: str | None = None,
) -> DashScopeRealtimeASRProvider | None:
    """Build the native DashScope realtime ASR adapter for voice runtimes.

    The legacy browser dictation proxy still owns its WebSocket bridge.  This
    selector is for Pipecat/voice runtimes that need to feed PCM frames and
    consume normalized partial/final events directly.
    """
    # 语音服务专用绑定优先。实时 ASR 与文件/分段转写是两条独立链路，
    # 通用 `transcription` 绑定仍然由文件转写路径消费；没有专用绑定时
    # 才回落到旧语义。
    if provider_id is None and model_id is None:
        provider_id, model_id = _functional_model_target(
            db, workspace_id, "realtime_transcription"
        )
    if provider_id is None and model_id is None:
        provider_id, model_id = _functional_model_target(db, workspace_id, "transcription")
    rows = cached_provider_rows(
        db,
        workspace_id,
        TRANSCRIPTION_PROVIDER_TYPES | DASHSCOPE_TRANSCRIPTION_FALLBACK_TYPES,
        provider_id=provider_id,
        remote_capability=True,
        priority_order=_provider_priority_order(),
    )
    for provider in rows:
        # Only DashScope origins speak the realtime WebSocket protocol.  A
        # generic OpenAI-compatible relay may expose an ASR model name but it
        # must not be selected as a DashScope realtime transport.
        if (
            provider.provider_type in DASHSCOPE_TRANSCRIPTION_FALLBACK_TYPES
            and not _is_dashscope_provider_row(provider)
        ):
            continue
        if not provider.base_url:
            continue
        capabilities = dict(provider.capabilities or {})
        configured_model = str(
            model_id
            or capabilities.get("default_realtime_transcription_model_id")
            or ""
        ).strip()
        resolved_model = configured_model or DEFAULT_DASHSCOPE_REALTIME_ASR_MODEL
        # Runtime ASR is model-driven. The selected model determines the
        # protocol; unsupported realtime models must be skipped so the next
        # eligible DashScope row can be tried.
        if resolved_model != DEFAULT_DASHSCOPE_REALTIME_ASR_MODEL:
            # A DashScope transcription row may have been created for the
            # file-ASR model (for example ``paraformer-realtime-v2``) while
            # the same endpoint advertises Qwen's WebSocket model.  Reuse it
            # only when the advertised catalog confirms that the compatible
            # realtime model exists; never reinterpret an explicit caller
            # selection or a non-DashScope relay.
            discovered = set(capabilities.get("discovered_model_ids") or [])
            discovered.update((capabilities.get("model_states") or {}).keys())
            if model_id or DEFAULT_DASHSCOPE_REALTIME_ASR_MODEL not in discovered:
                continue
            resolved_model = DEFAULT_DASHSCOPE_REALTIME_ASR_MODEL
        try:
            api_key = _secret_for_provider(db, workspace_id, provider, settings)
        except Exception as exc:
            _log_secret_failure(workspace_id, provider, exc)
            continue
        if not api_key:
            continue
        return DashScopeRealtimeASRProvider(
            provider_id=provider.id,
            model_id=resolved_model,
            base_url=str(capabilities.get("realtime_ws_url") or provider.base_url),
            api_key=api_key,
            sample_rate=int(capabilities.get("realtime_sample_rate") or 16_000),
            silence_ms=int(capabilities.get("realtime_silence_ms") or 400),
            language=str(capabilities.get("realtime_language") or "zh"),
        )
    return None


def tts_provider_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
    *,
    provider_id: str | None = None,
    model_id: str | None = None,
) -> TTSProviderPort | None:
    """Resolve the workspace's enabled streaming TTS provider."""
    if provider_id is None and model_id is None:
        provider_id, model_id = _functional_model_target(db, workspace_id, "tts")
    provider = cached_first_provider_row(
        db,
        workspace_id,
        TTS_PROVIDER_TYPES,
        provider_id=provider_id,
        remote_capability=True,
        priority_order=_provider_priority_order(),
    )
    if provider is None:
        return None
    capabilities = dict(provider.capabilities or {})
    endpoint = str(provider.base_url or capabilities.get("endpoint") or VOLCENGINE_TTS_DEFAULT_ENDPOINT).strip()
    resolved_model = str(
        model_id or capabilities.get("default_tts_model_id") or capabilities.get("default_model") or "seed-tts-2.0-standard"
    ).strip()
    if resolved_model not in SUPPORTED_MODELS:
        return None
    try:
        api_key = _secret_for_provider(db, workspace_id, provider, settings)
    except Exception as exc:
        _log_secret_failure(workspace_id, provider, exc)
        return None
    if not api_key:
        return None
    try:
        return VolcengineBidirectionalTTSProvider(
            provider_id=provider.id,
            model_id=resolved_model,
            base_url=endpoint,
            api_key=api_key,
            voice_type=str(capabilities.get("voice_type") or "ICL_uranus_zh_female_heainainai_tob"),
            resource_id=str(capabilities.get("resource_id") or ""),
            sample_rate=int(capabilities.get("sample_rate") or 24_000),
            emotion=str(capabilities.get("emotion") or "") or None,
            speech_rate=int(capabilities["speech_rate"]) if capabilities.get("speech_rate") is not None else None,
        )
    except (TypeError, ValueError):
        return None


def embedding_provider_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
    *,
    provider_id: str,
    model_id: str,
):
    """Build the optional memory-embedding adapter from an explicit selection.

    Embeddings ride on any enabled OpenAI-compatible provider row (OpenAI,
    DashScope/Qwen, SiliconFlow, relays): the workspace picks the provider and
    the embedding model id in the memory enhancement settings. Returns None
    when the selection cannot produce a usable adapter — recall then stays on
    the heuristic (no-embedding) pipeline by design.
    """

    from app.providers.embedding_profiles import capabilities_instruction_overrides
    from app.providers.remote.embedding import OpenAICompatibleEmbeddingProvider

    resolved_model = (model_id or "").strip()
    if not provider_id or not resolved_model:
        return None
    provider = db.scalar(
        select(ProviderConfig).where(
            ProviderConfig.workspace_id == workspace_id,
            ProviderConfig.id == provider_id,
            ProviderConfig.enabled.is_(True),
        )
    )
    if provider is None or not provider.base_url:
        return None
    try:
        api_key = _secret_for_provider(db, workspace_id, provider, settings)
    except Exception as exc:  # intentional log-and-skip
        _log_secret_failure(workspace_id, provider, exc)
        return None
    is_ollama = is_ollama_provider_type(provider.provider_type) or (
        str((provider.capabilities or {}).get("brand_id") or "").casefold() == "ollama"
    )
    if not api_key and not is_ollama:
        return None
    capabilities = dict(provider.capabilities or {})
    extra_headers = _extra_headers_from_capabilities(capabilities)
    raw_dimensions = capabilities.get("embedding_dimensions")
    dimensions = (
        int(raw_dimensions)
        if isinstance(raw_dimensions, int)
        and not isinstance(raw_dimensions, bool)
        and 1 <= raw_dimensions <= 16384
        else None
    )
    query_instruction, document_instruction = capabilities_instruction_overrides(capabilities)
    if is_ollama:
        return OllamaEmbeddingProvider(
            provider_id=provider.id,
            model_id=resolved_model,
            base_url=_resolve_provider_base_url(settings, provider.provider_type, provider.base_url),
            api_key=api_key,
            extra_headers=extra_headers,
            dimensions=dimensions,
            query_instruction=query_instruction,
            document_instruction=document_instruction,
            provider_type=provider.provider_type,
            remote_capability=not (
                is_ollama_provider_type(provider.provider_type) and is_loopback_url(provider.base_url)
                and not resolved_model.casefold().endswith(("-cloud", ":cloud"))
            ),
        )
    return OpenAICompatibleEmbeddingProvider(
        provider_id=provider.id,
        model_id=resolved_model,
        base_url=_resolve_provider_base_url(settings, provider.provider_type, provider.base_url),
        api_key=api_key,
        extra_headers=extra_headers,
        dimensions=dimensions,
        query_instruction=query_instruction,
        document_instruction=document_instruction,
        provider_type=provider.provider_type,
    )




def _sandbox_fetch_unavailable_reason(
    db: Session, workspace_id: str, settings: Settings
) -> str | None:
    """Why the sandbox-isolated fetch lane cannot run, or ``None`` when usable.

    The runtime image check is relaxed under the sandboxd backend: the daemon
    owns its active runtime (``state.db`` runtime_records), so a missing
    app-side ``sandbox-runtime.json`` does NOT mean the runner is unavailable —
    an actually missing runtime surfaces as a clear backend error at fetch
    time. The legacy in-process docker backend still requires a locally
    resolved image.
    """
    if not (settings.sandbox_web_fetch_enabled and settings.sandbox_egress_enabled):
        return (
            "sandbox web fetch is disabled by deployment configuration "
            "(sandbox_web_fetch_enabled / sandbox_egress_enabled)"
        )
    if not _web_fetch_policy_domains(db, workspace_id) and not access_allow_all(
        db, workspace_id
    ):
        return (
            "workspace has no web fetch allowlist "
            "(web_fetch.policy / access.allowlist)"
        )
    if settings.sandbox_backend != "sandboxd":
        from app.services.sandbox_runtime import resolve_sandbox_image

        if not resolve_sandbox_image(settings):
            return "sandbox runtime image is not resolved"
    return None


def _sandbox_fetch_available(
    db: Session, workspace_id: str, settings: Settings
) -> bool:
    """Whether the sandbox-isolated fetch lane can run for this workspace.

    Requires the global env gate, egress, and a non-empty unified allowlist
    (or allow-all mode) — exactly the conditions that previously selected
    ``SandboxFetchProvider`` as the hard-coded primary path.
    """
    return _sandbox_fetch_unavailable_reason(db, workspace_id, settings) is None


def _sandbox_fetch_provider(
    db: Session, workspace_id: str, settings: Settings
) -> FetchProviderPort | None:
    if not _sandbox_fetch_available(db, workspace_id, settings):
        return UnavailableFetchProvider(
            "sandbox_web_fetch",
            _sandbox_fetch_unavailable_reason(db, workspace_id, settings)
            or "sandbox web fetch is unavailable",
        )
    return SandboxFetchProvider(
        provider_id="sandbox_web_fetch",
        settings=settings,
        workspace_id=workspace_id,
        allowed_domains=_web_fetch_policy_domains(db, workspace_id),
        allow_all=access_allow_all(db, workspace_id),
    )


def _remote_fetch_provider(
    db: Session, workspace_id: str, settings: Settings
) -> FetchProviderPort | None:
    """The explicit remote FetchProvider lane (Crawl4AI bridge / Firecrawl).

    Returns ``None`` when no usable provider row exists (the hosted Qwen lane
    may take over), or an ``UnavailableFetchProvider`` carrying the reason when
    a configured row cannot be used.
    """
    default_provider_id, _ = _functional_model_target(
        db, workspace_id, "fetch"
    )
    statement = (
        select(ProviderConfig)
        .where(
            ProviderConfig.workspace_id == workspace_id,
            ProviderConfig.enabled.is_(True),
            ProviderConfig.remote_capability.is_(True),
            ProviderConfig.provider_type.in_(FETCH_PROVIDER_TYPES),
        )
    )
    if default_provider_id:
        statement = statement.where(ProviderConfig.id == default_provider_id)
    provider = db.scalar(statement.order_by(*_provider_priority_order()))
    if provider is None:
        if default_provider_id:
            return UnavailableFetchProvider(
                default_provider_id,
                "The configured default FetchProvider is unavailable",
            )
        return None
    if not provider.base_url:
        return UnavailableFetchProvider(
            provider.id, f"Configured {provider.provider_type} has no base URL"
        )
    try:
        api_key = _secret_for_provider(db, workspace_id, provider, settings)
    except Exception as exc:  # intentional log-and-skip
        _log_secret_failure(workspace_id, provider, exc)
        return UnavailableFetchProvider(
            provider.id,
            f"Configured {provider.provider_type} secret cannot be decrypted",
        )
    if provider.provider_type == "firecrawl_fetch":
        if not api_key:
            return UnavailableFetchProvider(
                provider.id,
                "Configured Firecrawl provider has no encrypted secret",
            )
        try:
            return FirecrawlFetchProvider(
                provider_id=provider.id,
                base_url=_resolve_provider_base_url(settings, provider.provider_type, provider.base_url),
                api_key=api_key,
                allow_private_bridge_urls=settings.allow_private_bridge_urls,
            )
        except FetchProviderError as exc:
            return UnavailableFetchProvider(
                provider.id,
                f"Configured {provider.provider_type} is unavailable: {exc}",
            )
    try:
        return Crawl4AIHTTPFetchProvider(
            provider_id=provider.id,
            base_url=_resolve_provider_base_url(settings, provider.provider_type, provider.base_url),
            api_key=api_key,
            allow_private_bridge_urls=settings.allow_private_bridge_urls,
        )
    except FetchProviderError as exc:
        return UnavailableFetchProvider(
            provider.id,
            f"Configured {provider.provider_type} is unavailable: {exc}",
        )


def _hosted_fetch_provider(
    db: Session, workspace_id: str, settings: Settings
) -> FetchProviderPort | None:
    """The hosted Qwen web-extractor lane (Responses ``web_extractor`` tool)."""
    return _qwen_companion_for_workspace(
        db,
        workspace_id,
        settings,
        capability="hosted_web_fetch",
    )


def resolve_fetch_channel(
    db: Session,
    workspace_id: str,
    settings: Settings,
    priority: list[str],
) -> tuple[str | None, FetchProviderPort | None]:
    """Resolve a fetch provider by channel priority.

    ``priority`` is the workspace-level channel order (``sandbox`` /
    ``remote`` / ``hosted``) from ``web_fetch.runtime``. The first channel that
    yields a usable provider wins; an unavailable channel (missing allowlist,
    unconfigured provider row, disabled global gate, …) falls through to the
    next one. When nothing is usable, the last non-empty provider is returned
    (it carries the reason) so callers keep failing with a precise error.
    """
    from app.services.desktop_shell import is_native_host
    if is_native_host(settings):
        from app.providers.desktop_fetch import DesktopFetchProvider

        return "native", DesktopFetchProvider(
            allowed_domains=_web_fetch_policy_domains(db, workspace_id),
            allow_all=access_allow_all(db, workspace_id),
            timeout_seconds=settings.sandbox_web_fetch_timeout_seconds,
            max_bytes=settings.sandbox_web_fetch_max_bytes,
        )
    lane: dict[str, FetchProviderPort | None] = {}
    for channel in priority:
        if channel == "sandbox":
            lane[channel] = _sandbox_fetch_provider(db, workspace_id, settings)
        elif channel == "remote":
            lane[channel] = _remote_fetch_provider(db, workspace_id, settings)
        elif channel == "hosted":
            lane[channel] = _hosted_fetch_provider(db, workspace_id, settings)
        provider = lane[channel]
        if provider is not None and not getattr(provider, "reason", None):
            return channel, provider
    last: FetchProviderPort | None = None
    for channel in priority:
        provider = lane.get(channel)
        if provider is not None:
            last = provider
    return None, last


def fetch_provider_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
) -> FetchProviderPort | None:
    # Channel order comes from the workspace-level 网页抓取 preferences
    # (``web_fetch.runtime``); the default is sandbox -> remote -> hosted.
    # Lazy import keeps the factory free of a service import cycle.
    from app.services.web_fetch_runtime import get_web_fetch_runtime

    runtime = get_web_fetch_runtime(db, workspace_id)
    _, provider = resolve_fetch_channel(
        db, workspace_id, settings, runtime["priority"]
    )
    return provider


def _qwen_companion_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
    *,
    capability: str,
    provider_types: tuple[str, ...] = ("qwen", "dashscope_native", "openai_compatible_chat", "openai_responses"),
    timeout_seconds: float | None = None,
) -> QwenResponsesToolProvider | None:
    """Resolve an explicitly enabled Qwen model as a mixed-model tool lane.

    ``QwenResponsesToolProvider`` calls ``POST /responses``, so declaring the
    capability is not sufficient: the model must also speak that protocol.
    DashScope exposes hosted search on plain Chat Completions too (via
    ``enable_search``) for families such as ``qwen-plus``, ``qwq-plus`` and the
    hosted DeepSeek models, and those would fail against the Responses route.

    ``provider_types`` lets dedicated companion roles (for example the
    ``qwen_image_search`` 文搜图/图搜图 lane) reuse the same resolution while
    keeping the general ``qwen`` model rows as the default.
    """

    candidates = list(
        db.scalars(
            select(ProviderConfig)
            .where(
                ProviderConfig.workspace_id == workspace_id,
                ProviderConfig.enabled.is_(True),
                ProviderConfig.remote_capability.is_(True),
                ProviderConfig.provider_type.in_(provider_types),
            )
            .order_by(*_provider_priority_order())
        ).all()
    )
    for provider in candidates:
        capabilities = dict(provider.capabilities or {})
        if not provider.base_url:
            continue
        if provider.provider_type in {"openai_compatible_chat", "openai_responses"} and not is_dashscope_origin(provider.base_url):
            continue
        capabilities["protocol_family"] = protocol_family_for(provider.provider_type, provider.base_url)
        capabilities["provider_family"] = provider.provider_type
        selected = next(
            (
                candidate
                for candidate in _qwen_model_candidates(
                    capabilities,
                    str(capabilities.get(f"{capability}_model_id") or ""),
                )
                if (
                    effective := model_capabilities_for_model(
                        capabilities,
                        candidate,
                    )
                ).get(capability)
                is True
                and effective.get("native_tool_protocol") == "responses"
            ),
            None,
        )
        if selected is None:
            continue
        model_id = selected
        try:
            api_key = _secret_for_provider(db, workspace_id, provider, settings)
        except Exception as exc:  # intentional log-and-skip
            _log_secret_failure(workspace_id, provider, exc)
            continue
        if not api_key:
            continue
        kwargs: dict[str, Any] = dict(
            provider_id=provider.id,
            model_id=model_id,
            base_url=(dashscope_base_url(provider.base_url, native=False) if provider.provider_type == "dashscope_native"
                      else _resolve_provider_base_url(settings, provider.provider_type, provider.base_url)),
            api_key=api_key,
            extra_headers=_extra_headers_from_capabilities(capabilities),
        )
        if timeout_seconds is not None:
            kwargs["timeout_seconds"] = float(timeout_seconds)
        return QwenResponsesToolProvider(**kwargs)
    return None


def _rest_image_search_providers_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
) -> list[ImageSearchProvider]:
    """Resolve all enabled lightweight REST 文搜图 lanes in configured priority order."""

    candidates = list(
        db.scalars(
            select(ProviderConfig)
            .where(
                ProviderConfig.workspace_id == workspace_id,
                ProviderConfig.enabled.is_(True),
                ProviderConfig.remote_capability.is_(True),
                ProviderConfig.provider_type.in_(REST_IMAGE_SEARCH_PROVIDER_TYPES),
            )
            .order_by(*_provider_priority_order())
        ).all()
    )
    resolved: list[ImageSearchProvider] = []
    for provider in candidates:
        spec = provider_type_spec(provider.provider_type)
        if spec is None:
            continue
        api_key: str | None = None
        if spec.requires_secret:
            try:
                api_key = _secret_for_provider(db, workspace_id, provider, settings)
            except Exception as exc:  # intentional log-and-skip
                _log_secret_failure(workspace_id, provider, exc)
                continue
            if not api_key:
                continue
        else:
            try:
                api_key = _secret_for_provider(db, workspace_id, provider, settings)
            except Exception:
                api_key = None
        base_url = _resolve_provider_base_url(
            settings, provider.provider_type, provider.base_url or spec.default_base_url
        )
        if not base_url:
            continue
        try:
            resolved.append(
                ImageSearchProvider(
                    provider_id=provider.id,
                    provider_type=provider.provider_type,
                    base_url=base_url,
                    api_key=api_key,
                    extra_headers=_extra_headers_from_capabilities(dict(provider.capabilities or {})),
                    timeout_seconds=float(settings.hosted_image_search_timeout_seconds),
                    allow_private_bridge_urls=settings.allow_private_bridge_urls,
                )
            )
        except (ValueError, FetchProviderError):
            continue
    return resolved


def _rest_image_search_provider_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
) -> ImageSearchProvider | None:
    providers = _rest_image_search_providers_for_workspace(db, workspace_id, settings)
    return providers[0] if providers else None


def _searxng_reused_image_lanes(
    db: Session,
    workspace_id: str,
    settings: Settings,
) -> list[SearXNGSearchProvider]:
    """Reuse an already-enabled workspace SearXNG search provider for free image search."""
    candidates = list(
        db.scalars(
            select(ProviderConfig)
            .where(
                ProviderConfig.workspace_id == workspace_id,
                ProviderConfig.enabled.is_(True),
                ProviderConfig.remote_capability.is_(True),
                ProviderConfig.provider_type == "searxng",
            )
            .order_by(*_provider_priority_order())
        ).all()
    )
    lanes: list[SearXNGSearchProvider] = []
    for provider in candidates:
        if not provider.base_url:
            continue
        try:
            api_key = _secret_for_provider(db, workspace_id, provider, settings)
        except Exception:
            api_key = None
        base_url = _resolve_provider_base_url(settings, provider.provider_type, provider.base_url)
        if not base_url:
            continue
        try:
            lanes.append(
                SearXNGSearchProvider(
                    provider_id=provider.id,
                    base_url=base_url,
                    api_key=api_key,
                    timeout_seconds=float(settings.hosted_image_search_timeout_seconds),
                    allow_private_bridge_urls=settings.allow_private_bridge_urls,
                )
            )
        except (ValueError, FetchProviderError):
            continue
    return lanes


def image_search_provider_for_workspace(
    db: Session,
    workspace_id: str,
    settings: Settings,
) -> SearchProviderPort | None:
    """Resolve the unified image search lane/router for Agent tools and ImageBlock.

    Preserves explicit ``qwen_image_search`` priority, automatically reuses an
    enabled SearXNG search provider as the default free image search lane
    without needing a separate container or duplicate config, and chains
    additional enabled lanes (e.g. Wikimedia Commons, Openverse, Tavily,
    Pexels, Pixabay) through ``ImageSearchRouter``.
    """

    lanes: list[Any] = []
    dedicated = _qwen_companion_for_workspace(
        db,
        workspace_id,
        settings,
        capability="hosted_image_search",
        provider_types=tuple(
            IMAGE_SEARCH_PROVIDER_TYPES - REST_IMAGE_SEARCH_PROVIDER_TYPES
        ),
        timeout_seconds=settings.hosted_image_search_timeout_seconds,
    )
    rest_lanes = _rest_image_search_providers_for_workspace(db, workspace_id, settings)
    has_explicit_searxng = any(
        getattr(item, "provider_type", "") == "searxng_image_search" for item in rest_lanes
    )
    reused_searxng = [] if has_explicit_searxng else _searxng_reused_image_lanes(db, workspace_id, settings)

    # Free SearXNG is the default text-to-image route. A dedicated reverse
    # image provider is still selected for image-to-image requests.
    searxng_first = [
        item for item in rest_lanes if getattr(item, "provider_type", "") == "searxng_image_search"
    ] + reused_searxng
    other_rest = [
        item for item in rest_lanes if getattr(item, "provider_type", "") != "searxng_image_search"
    ]

    lanes.extend(searxng_first)
    if dedicated is not None:
        lanes.append(dedicated)
    else:
        fallback = _qwen_companion_for_workspace(
            db,
            workspace_id,
            settings,
            capability="hosted_image_search",
            timeout_seconds=settings.hosted_image_search_timeout_seconds,
        )
        if fallback is not None:
            lanes.append(fallback)
    lanes.extend(other_rest)

    if not lanes:
        return None
    if len(lanes) == 1:
        return lanes[0]
    return ImageSearchRouter(lanes)


def memory_provider_for_workspace(
    db: Session,
    workspace: Workspace,
    user_id: str,
    settings: Settings,
) -> MemoryProviderPort:
    provider = cached_first_provider_row(
        db, workspace.id, MEMORY_PROVIDER_TYPES
    )
    if provider is None:
        return LocalWorkspaceMemoryProvider(settings.memory_root, workspace.id)
    if not provider.remote_capability:
        return UnavailableMemoryProvider(
            provider.id,
            "The enabled Mem0 Platform provider has not declared remote capability",
        )
    if not provider.base_url:
        return UnavailableMemoryProvider(
            provider.id,
            "The enabled Mem0 Platform provider has no base URL",
        )
    try:
        api_key = _secret_for_provider(db, workspace.id, provider, settings)
    except Exception as exc:  # intentional log-and-skip
        _log_secret_failure(workspace.id, provider, exc)
        return UnavailableMemoryProvider(
            provider.id,
            "The enabled Mem0 Platform secret cannot be decrypted",
        )
    if not api_key:
        return UnavailableMemoryProvider(
            provider.id,
            "The enabled Mem0 Platform provider has no encrypted secret",
        )
    try:
        identity_key = secret_store_from_settings(settings).identity_key(create=True)
    except SecretStoreUnavailable as exc:
        logger.warning(
            "Provider %s (workspace %s): Mem0 identity key unavailable: %s",
            provider.id,
            workspace.id,
            exc,
            exc_info=True,
        )
        return UnavailableMemoryProvider(
            provider.id,
            "The Mem0 Platform secret store identity key is unavailable",
        )
    return Mem0PlatformAdapter(
        provider_id=provider.id,
        base_url=_resolve_provider_base_url(settings, provider.provider_type, provider.base_url),
        api_key=api_key,
        workspace_entity=mem0_entity_id(
            tenant_id=workspace.tenant_id,
            user_id=user_id,
            workspace_id=workspace.id,
            secret=identity_key,
        ),
    )
