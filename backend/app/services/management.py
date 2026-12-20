from __future__ import annotations

import logging
from datetime import datetime
import json
from urllib.parse import urlsplit
from uuid import uuid4

from pydantic import SecretStr, ValidationError
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

from app.core.config import Settings
from app.core.database import retry_sqlite_locked
from app.core.errors import AppError
from app.services.experimental_features import LIVING_AGENT_EXPERIMENT_KEY
from app.core.secret_store import SecretStoreUnavailable, secret_store_from_settings
from app.core.security import SecretCipher, mask_secret
from app.providers.provider_plan_cache import invalidate_provider_plan_cache
from app.domain.models import (
    AuditEvent,
    MigrationJob,
    PluginRecord,
    ProviderConfig,
    ProviderSecret,
    UsageEvent,
    Workspace,
    WorkspaceSetting,
    utc_now,
)
from app.domain.settings import (
    CHAT_AUTO_TITLE_MODEL_SETTING_KEY,
    CHAT_CONTEXT_USAGE_SETTING_KEY,
    CHAT_DEFAULT_RESPONSE_MODE_SETTING_KEY,
    CHAT_DICTATION_CLEANUP_MODEL_SETTING_KEY,
    CHAT_DICTATION_CLEANUP_SETTING_KEY,
    CHAT_RESPONSE_STYLE_SETTING_KEY,
    CHAT_SUGGESTED_PROMPTS_MODEL_SETTING_KEY,
    CHAT_SUGGESTED_PROMPTS_SETTING_KEY,
    FUNCTIONAL_MODEL_DEFAULTS_SETTING_KEY,
    GRAPH_COVER_ENGINE_SETTING_KEY,
    GRAPH_COVER_MODEL_SETTING_KEY,
    LEARNING_PACKAGE_MODEL_SETTING_KEY,
    PRACTICE_EXERCISE_MODEL_SETTING_KEY,
)
from app.domain.schemas.management import (
    AccessAllowlistSettingValue,
    ChatContextUsageSettingValue,
    ChatDefaultResponseModeSettingValue,
    ChatDictationCleanupSettingValue,
    ChatFeatureModelSettingValue,
    ChatResponseStyleSettingValue,
    ChatSuggestedPromptsSettingValue,
    FunctionalModelDefaultsSettingValue,
    ResearchPolicySettingValue,
    SandboxEgressSettingValue,
    WebFetchPolicySettingValue,
    MigrationPreflightRequest,
    PluginToggleRequest,
    ProviderBalanceQueryConfig,
    ProviderBalanceQueryExecuteRequest,
    ProviderBalanceQueryResultRequest,
    CcSwitchImportRequest,
    DiscoveredProviderImportRequest,
    ProviderCreateRequest,
    ProviderImportBatchRequest,
    ProviderImportRequest,
    ProviderSecretRotateRequest,
    ProviderUpdateRequest,
    ProviderModelCapabilityUpdateRequest,
    SettingUpdateRequest,
    UsageSummary,
)
from app.repositories.audit import AuditRepository
from app.repositories.domain import (
    MigrationRepository,
    PluginRepository,
    ProviderRepository,
    SettingRepository,
    UsageRepository,
)
from app.providers.catalog import (
    EMBEDDING_PROVIDER_TYPES,
    FETCH_PROVIDER_TYPES,
    IMAGE_GENERATION_PROVIDER_TYPES,
    IMAGE_SEARCH_PROVIDER_TYPES,
    IMPORT_MODEL_FILTERS,
    MEMORY_PROVIDER_TYPES,
    MODEL_PROVIDER_TYPES,
    PROVIDER_IMPORT_TARGETS,
    REST_IMAGE_SEARCH_PROVIDER_TYPES,
    SEARCH_PROVIDER_TYPES,
    TRANSCRIPTION_PROVIDER_TYPES,
    TTS_PROVIDER_TYPES,
    VISION_PROVIDER_TYPES,
    provider_catalog,
    provider_type_spec,
)
from app.providers.speech_models import speech_model_spec
from app.providers.model_catalog import unified_model_defaults
from app.providers.remote.fetch import (
    Crawl4AIHTTPFetchProvider,
    FetchProviderError,
    FetchProviderTimeout,
    FirecrawlFetchProvider,
)
from app.providers.remote.openai import (
    ProviderHTTPError,
    ProviderInvalidUrlError,
    ProviderResponseError,
    ProviderTimeoutError,
    discover_remote_models,
)
from app.providers.remote.deepseek import (
    DeepSeekBalanceError,
    fetch_deepseek_balance,
    is_deepseek_chat_configuration,
    is_official_deepseek_api_base_url,
)
from app.providers.remote.copilot import (
    ProviderHTTPError as CopilotProviderHTTPError,
    ProviderResponseError as CopilotProviderResponseError,
    ProviderTimeoutError as CopilotProviderTimeoutError,
    discover_copilot_catalog,
    poll_copilot_device_login,
    start_copilot_device_login,
)
from app.providers.remote.codex import (
    discover_codex_models,
    CodexAuthError,
    ensure_fresh_codex_credentials,
    fetch_codex_usage,
    parse_codex_credentials,
    poll_codex_device_login,
    start_codex_device_login,
)
from app.providers.remote.custom_balance import (
    API_KEY_PLACEHOLDER as CUSTOM_BALANCE_API_KEY_PLACEHOLDER,
    BASE_URL_PLACEHOLDER as CUSTOM_BALANCE_BASE_URL_PLACEHOLDER,
    CustomBalanceQueryError,
    execute_custom_balance_request,
)
from app.providers.remote.balance import (
    BalanceInfo,
    BalanceReport,
    ProviderBalanceError,
    detect_balance_vendor,
    fetch_dashscope_balance,
    fetch_gateway_billing_balance,
    fetch_moonshot_balance,
    fetch_openrouter_balance,
    fetch_siliconflow_balance,
    official_no_balance_notice,
    supports_gateway_billing,
)
from app.providers.remote.memory import Mem0PlatformAdapter, mem0_entity_id
from app.providers.remote.anysearch import AnySearchSearchProvider
from app.providers.remote.search import (
    CloudSearchProvider,
    SearchProviderError,
    SearchProviderResponseError,
    SearchProviderTimeout,
    SearXNGSearchProvider,
)
from app.providers.model_options import (
    ModelCapabilityError,
    catalog_capability_snapshot,
    model_capabilities_for_model,
    validate_model_capability_update,
)
from app.providers.qwen_catalog import (
    PROTOCOL_FAMILY_OPENAI_COMPATIBLE,
    protocol_family_for,
)
from app.providers.model_catalog import unified_model_defaults
from app.services.provider_secrets import (
    PROVIDER_SECRET_ALGORITHM,
    ProviderSecretUnavailable,
    decrypt_provider_secret,
    encrypt_provider_secret,
)

# Roles whose models are manageable through the discovery snapshot.  This is
# exactly the set ``models()`` supports, so model enablement, capability
# snapshots, catalog sync, and default-model fallbacks stay coherent for
# image / vision / ASR / embedding Providers — not just
# chat-model Providers.
_MODEL_MANAGEMENT_PROVIDER_TYPES = frozenset(
    {
        *MODEL_PROVIDER_TYPES,
        *IMAGE_GENERATION_PROVIDER_TYPES,
        *IMAGE_SEARCH_PROVIDER_TYPES,
        *VISION_PROVIDER_TYPES,
        *TRANSCRIPTION_PROVIDER_TYPES,
        *EMBEDDING_PROVIDER_TYPES,
    }
)

# ASR 行的「用途」由能力快照里的用途键决定，与 app/providers/factory.py
# 的解析分支一一对应：文件/分段转写、实时听写（全双工）、异步文件识别是
# 三条彼此独立的链路，可以各自有一个生效的 Provider 行。
_ASR_PURPOSE_KEYS: tuple[tuple[str, str], ...] = (
    ("stored", "default_transcription_model_id"),
    ("realtime", "default_realtime_transcription_model_id"),
    ("stored_async", "default_async_transcription_model_id"),
)


def _asr_purposes(capabilities: dict[str, object]) -> set[str]:
    """Purposes an ASR Provider row is actually wired to serve."""

    return {
        purpose
        for purpose, key in _ASR_PURPOSE_KEYS
        if str(capabilities.get(key) or "").strip()
    }


# DashScope official hosts.  API keys cannot read account balance there; a
# workspace-configured Aliyun AccessKey (secret reference, purpose
# ``aliyun_access_key``) is required for the BSS RPC.
_DASHSCOPE_BALANCE_HOSTS = frozenset(
    {"dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"}
)


def _is_dashscope_host(base_url: str | None) -> bool:
    if not base_url:
        return False
    try:
        host = (urlsplit(base_url.strip()).hostname or "").casefold()
    except ValueError:
        return False
    return host in _DASHSCOPE_BALANCE_HOSTS or host.endswith(".maas.aliyuncs.com")


def _tcp_reachable(url: str, *, timeout_seconds: float = 2.0) -> bool:
    """Probe whether a host:port accepts TCP connections (no auth needed)."""
    import socket as _socket

    try:
        parsed = urlsplit(url)
        host = parsed.hostname
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        if not host:
            return False
        with _socket.create_connection((host, port), timeout=timeout_seconds):
            return True
    except (OSError, ValueError):
        return False


def _host_gateway_reachable() -> bool:
    """Direct-mode probe: the Docker gateway alias resolves inside the container.

    Docker Desktop injects ``host.docker.internal``; compose additionally
    wires ``extra_hosts: host.docker.internal:host-gateway`` for native Linux.
    Resolution succeeding is the practical signal that direct rewrites can
    reach the real machine (Windows/macOS Desktop) or at least the gateway.
    """
    import socket as _socket

    try:
        _socket.gethostbyname("host.docker.internal")
        return True
    except OSError:
        return False


def _host_bridge_guidance(
    *,
    host_access_mode: str,
    effective: str | None,
    reachable: bool | None,
    token_ready: bool,
    host_gateway_reachable: bool | None,
) -> str:
    """Compose the frontend hint for the host-service access state."""
    if host_access_mode == "direct":
        if host_gateway_reachable is False:
            return (
                "可信桌面直连已启用，但容器内无法解析 host.docker.internal。"
                "请确认 compose 已配置 extra_hosts: host.docker.internal:host-gateway。"
            )
        return (
            "可信桌面直连已启用：本机服务（Ollama、LM Studio、本地 HTTP MCP 等）"
            "经 host.docker.internal:同端口 直接访问，无需 Host Service Bridge。"
        )
    if not effective:
        return ""
    if reachable is False:
        return (
            "宿主机 Host Service Bridge 未运行。请在宿主机执行 "
            "`node scripts/host-bridge.mjs`（自动生成 token 与服务注册表），"
            "然后重启容器：`docker compose restart app preview`。"
        )
    if not token_ready:
        return (
            "宿主机 Host Service Bridge 已运行，但容器尚未挂载其 token。"
            "请确认已在宿主机执行 `node scripts/host-bridge.mjs`，"
            "然后重启容器：`docker compose restart app preview`。"
        )
    return "宿主机 Host Service Bridge 已就绪，本机模型服务（Ollama 等）可正常使用。"


class ProviderService:
    def __init__(self, db: Session, workspace_id: str, actor_id: str, settings: Settings) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.settings = settings
        self.providers = ProviderRepository(db, workspace_id)
        self.audit = AuditRepository(db, workspace_id)

    def list(self) -> list[ProviderConfig]:
        providers = [
            item for item in self.providers.list()
            if provider_type_spec(item.provider_type) is not None
        ]

        def priority(provider: ProviderConfig) -> int:
            raw = (provider.capabilities or {}).get("provider_priority", 0)
            try:
                return max(0, int(raw))
            except (TypeError, ValueError):
                return 0

        return sorted(
            providers,
            key=lambda provider: (-priority(provider), -provider.created_at.timestamp()),
        )

    def catalog(self) -> list[dict[str, object]]:
        return provider_catalog()

    def secret_metadata(self) -> dict[str, dict]:
        records = self.db.scalars(
            select(ProviderSecret).where(
                ProviderSecret.workspace_id == self.workspace_id
            )
        )
        return {
            record.provider_id: {
                "secret_status": (
                    "revoked"
                    if record.revoked_at is not None or not record.ciphertext
                    else "active"
                ),
                "secret_version": record.secret_version,
                "secret_key_provider": record.key_provider,
                "secret_key_version": record.key_version,
            }
            for record in records
        }

    def create(self, payload: ProviderCreateRequest, *, auto_probe: bool = True, commit: bool = True) -> ProviderConfig:
        spec = provider_type_spec(payload.provider_type)
        if spec is None or not spec.create_allowed:
            raise AppError(
                422,
                "unsupported_provider_type",
                "This Provider type cannot be created by the current backend",
                {"provider_type": payload.provider_type},
            )
        if (
            payload.provider_type in TTS_PROVIDER_TYPES
            and payload.base_url
            and not payload.base_url.strip().lower().startswith(("ws://", "wss://"))
        ):
            raise AppError(
                422,
                "provider_websocket_url_required",
                "A TTS Provider base URL must use ws:// or wss://",
            )
        existing = self.db.scalar(
            self.providers.query().where(ProviderConfig.display_name == payload.display_name)
        )
        if existing is not None:
            raise AppError(409, "provider_name_conflict", "Provider display name already exists")
        configured_base_url = payload.base_url
        secret = payload.api_key.get_secret_value() if payload.api_key else None
        encrypted = None
        if secret:
            try:
                encrypted = encrypt_provider_secret(self.settings, secret)
            except (SecretStoreUnavailable, ValueError) as exc:
                raise AppError(
                    503,
                    "secret_store_unavailable",
                    "Provider secrets are rejected because the configured secret store is unavailable",
                ) from exc
        masked: str | None = None
        fingerprint: str | None = None
        if secret:
            masked, fingerprint = mask_secret(secret)
        deepseek_defaults: dict[str, object] = {}
        if payload.provider_type == "deepseek_chat" or (
            payload.provider_type == "openai_compatible_chat"
            and (
                (payload.capabilities or {}).get("model_family") == "deepseek"
                or (payload.capabilities or {}).get("brand_id") == "deepseek"
            )
        ):
            deepseek_defaults = {
                "reasoning_efforts": [],
                "thinking_mapping": {"off": None},
                "default_thinking_mode": "off",
                "reasoning_parameter": "reasoning_effort",
                "hosted_web_search": True,
                "default_search_route": "auto",
                "capability_source": "official_catalog",
                "supports_agent_tools": True,
                "model_family": "deepseek",
                "brand_id": "deepseek",
            }
        anthropic_defaults: dict[str, object] = {}
        if payload.provider_type == "anthropic_messages":
            anthropic_defaults = {
                "reasoning_efforts": [],
                "thinking_mapping": {"off": None},
                "default_thinking_mode": "off",
                "reasoning_parameter": "reasoning_effort",
                "hosted_web_search": True,
                "default_search_route": "auto",
                "capability_source": "official_catalog",
                "supports_agent_tools": True,
                "model_family": "anthropic",
                "brand_id": "anthropic",
            }
        qwen_defaults: dict[str, object] = {}
        if payload.provider_type == "qwen":
            qwen_defaults = {
                "provider_family": "qwen",
                "brand_id": "qwen",
                "structured_output_mode": "json_object",
                "supports_agent_tools": True,
                "capability_source": "official_catalog",
                # Per-model hosted tools and modalities are filled by the
                # unified defaults interface after discovery.
                "companion_capabilities": [
                    "web_search",
                    "web_fetch",
                    "image_search",
                    "image_understanding",
                    "video_understanding",
                ],
            }
        codex_defaults: dict[str, object] = {}
        if payload.provider_type == "codex_chatgpt":
            codex_defaults = {
                "brand_id": "openai",
                "model_family": "codex",
                "capability_source": "official_catalog",
                "supports_agent_tools": True,
            }
        ollama_defaults: dict[str, object] = {}
        if payload.provider_type == "ollama":
            ollama_defaults = {
                "brand_id": "ollama",
                "model_family": "ollama",
                "provider_family": "ollama",
                "capability_source": "official_catalog",
                "supports_agent_tools": True,
                "structured_output_mode": "json_object",
                # Thinking models (DeepSeek-R1, Qwen3, GPT-OSS, …) can opt in via
                # the capability editor; default keeps fast mode available.
                "reasoning_efforts": [],
                "thinking_mapping": {"off": False},
                "default_thinking_mode": "off",
                "reasoning_parameter": "thinking",
                "hosted_web_search": False,
                "default_search_route": "external",
            }
        if payload.provider_type == "ollama_embedding":
            ollama_defaults = {
                "brand_id": "ollama",
                "model_family": "ollama",
                "provider_family": "ollama",
                "capability_source": "official_catalog",
                "provider_role": "embedding",
            }
        if payload.provider_type == "ollama_cloud":
            ollama_defaults = {
                "brand_id": "ollama",
                "model_family": "ollama",
                "provider_family": "ollama",
                "capability_source": "official_catalog",
                "supports_agent_tools": True,
                # Ollama Cloud currently does not support structured outputs.
                "supports_structured_output": False,
                "reasoning_efforts": [],
                "thinking_mapping": {"off": False},
                "default_thinking_mode": "off",
                "reasoning_parameter": "thinking",
                "hosted_web_search": False,
                "default_search_route": "external",
            }
        copilot_defaults: dict[str, object] = {}
        if payload.provider_type == "github_copilot":
            copilot_defaults = {
                "brand_id": "github",
                "model_family": "github_copilot",
                "provider_family": "github_copilot",
                "capability_source": "official_catalog",
                "supports_agent_tools": True,
                "structured_output_mode": "json_schema",
                "reasoning_efforts": [],
                "thinking_mapping": {"off": None},
                "default_thinking_mode": "off",
                "reasoning_parameter": "reasoning_effort",
                "hosted_web_search": False,
                "default_search_route": "external",
            }
        # Sanitize optional custom headers used by proxy / relay stations.
        incoming_capabilities = dict(payload.capabilities or {})
        if payload.provider_type in {"github_copilot", "codex_chatgpt"}:
            configured_base_url = spec.default_base_url
            for field in ("brand_id", "model_family", "provider_family", "protocol_family",
                          "default_model", "discovered_model_ids", "discovered_model_count",
                          "models", "model_states", "manual_model_ids", "new_model_ids",
                          "copilot_endpoints", "remote_model_ids", "retired_model_ids",
                          "hidden_model_ids", "retired_model_overrides", "connection_revision"):
                incoming_capabilities.pop(field, None)
        selected_speech_model_id = str(
            incoming_capabilities.get("speech_model_id") or ""
        ).strip()
        if selected_speech_model_id:
            selected_speech_model = speech_model_spec(selected_speech_model_id)
            if (
                selected_speech_model is None
                or selected_speech_model.provider_type != payload.provider_type
            ):
                raise AppError(
                    422,
                    "unsupported_speech_model",
                    "The selected speech model is not supported by this Provider type",
                    {
                        "speech_model_id": selected_speech_model_id,
                        "provider_type": payload.provider_type,
                    },
                )
            # Model defaults are authoritative for transport selection, while
            # explicit form values (voice, sample rate, etc.) override them.
            incoming_capabilities = {
                **selected_speech_model.default_capabilities,
                **incoming_capabilities,
                "speech_model_id": selected_speech_model.id,
            }
            purpose_field = {
                "realtime": "default_realtime_transcription_model_id",
                "stored": "default_transcription_model_id",
                "stored_async": "default_async_transcription_model_id",
                "tts": "default_tts_model_id",
            }[selected_speech_model.purpose]
            for field_name in (purpose_field, "default_model"):
                selected_value = str(incoming_capabilities.get(field_name) or "").strip()
                if selected_value and selected_value != selected_speech_model.id:
                    raise AppError(
                        422,
                        "unsupported_speech_model",
                        "The selected speech model must match its purpose-specific default model",
                        {
                            "speech_model_id": selected_speech_model.id,
                            "field": field_name,
                            "value": selected_value,
                        },
                    )
            incoming_capabilities[purpose_field] = selected_speech_model.id
            if not configured_base_url:
                configured_base_url = selected_speech_model.default_base_url
        if "extra_headers" in incoming_capabilities:
            incoming_capabilities["extra_headers"] = self._sanitize_extra_headers(
                incoming_capabilities.get("extra_headers")
            )
        capabilities = {
            **deepseek_defaults,
            **anthropic_defaults,
            **qwen_defaults,
            **codex_defaults,
            **ollama_defaults,
            **copilot_defaults,
            **incoming_capabilities,
            "provider_role": spec.role,
            "declaration_status": "unverified_user_input",
            "remote_calls_enabled": False,
        }
        # All currently supported model protocols implement the structured
        # function-call loop used by Agent mode.  Persist the declaration for
        # the client as well; otherwise generic OpenAI-compatible providers
        # depend on an implicit missing-key fallback and can be incorrectly
        # presented as unavailable by consumers of the provider API.
        if payload.provider_type in MODEL_PROVIDER_TYPES:
            capabilities.setdefault("supports_agent_tools", True)
        if (
            payload.provider_type in _MODEL_MANAGEMENT_PROVIDER_TYPES
            and "model_states" not in capabilities
        ):
            initial_default = str(
                capabilities.get("default_model")
                or capabilities.get("default_embedding_model_id")
                or capabilities.get("default_image_generation_model_id")
                or capabilities.get("default_vision_model_id")
                or ""
            ).strip()
            initial_discovered = [
                str(item).strip()
                for item in capabilities.get("discovered_model_ids") or []
                if str(item).strip()
            ]
            if initial_default or initial_discovered:
                initial_states = {model_id: False for model_id in initial_discovered}
                if initial_default:
                    initial_states[initial_default] = True
                capabilities["model_states"] = initial_states
        # Local providers (Ollama) are fully configured with only a base URL.
        configured_without_secret = (
            not secret
            and not spec.requires_secret
            and bool(payload.base_url)
        )
        # 免费且无需 Key / Base URL 的供应商（如 Openverse 匿名文搜图）创建即启用，
        # 用户可随时在 Provider 管理里关闭。
        auto_enable_keyless_free = (
            spec.is_free and not spec.requires_secret and not spec.requires_base_url
        )
        if auto_enable_keyless_free:
            capabilities["remote_calls_enabled"] = True
        provider = self.providers.add(
            ProviderConfig(
                workspace_id=self.workspace_id,
                display_name=payload.display_name,
                provider_type=payload.provider_type,
                base_url=configured_base_url,
                api_key_masked=masked,
                secret_fingerprint=fingerprint,
                enabled=auto_enable_keyless_free,
                remote_capability=auto_enable_keyless_free,
                capabilities=capabilities,
                status=(
                    "enabled_unverified"
                    if auto_enable_keyless_free
                    else (
                        "configured_disabled"
                        if secret or configured_without_secret
                        else "unconfigured"
                    )
                ),
            )
        )
        self.db.flush()
        if secret and encrypted is not None:
            self.db.add(
                ProviderSecret(
                    workspace_id=self.workspace_id,
                    provider_id=provider.id,
                    ciphertext=encrypted.ciphertext,
                    algorithm=encrypted.algorithm,
                    key_provider=encrypted.key_provider,
                    key_version=encrypted.key_version,
                    secret_version=1,
                )
            )
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.create_metadata",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "provider_type": provider.provider_type,
                "secret_received": bool(secret),
                "secret_persisted_encrypted": bool(secret),
            },
        )
        from app.services.provider_balance_lifecycle import enqueue_initial
        enqueue_initial(self, provider)
        if not commit:
            self.db.flush()
            return provider
        self.db.commit()
        self.db.refresh(provider)
        if provider.provider_type in _MODEL_MANAGEMENT_PROVIDER_TYPES:
            known_model_ids = [
                str(item).strip()
                for item in (provider.capabilities or {}).get("discovered_model_ids")
                or []
                if str(item).strip()
            ]
            if known_model_ids:
                self.sync_model_catalog_defaults(provider.id, known_model_ids)
                provider = self.providers.require(provider.id, "provider")
                self.db.refresh(provider)
        if (
            auto_probe
            and secret
            and spec.supports_probe
            and provider.provider_type in MODEL_PROVIDER_TYPES
        ):
            self._probe_after_configuration(provider.id)
            provider = self.providers.require(provider.id, "provider")
            self.db.refresh(provider)
        elif (
            auto_probe
            and not secret
            and spec.supports_probe
            and provider.provider_type == "ollama"
            and provider.base_url
        ):
            # Local Ollama needs no API key; still auto-probe so discovery runs.
            self._probe_after_configuration(provider.id)
            provider = self.providers.require(provider.id, "provider")
            self.db.refresh(provider)
        return provider

    def import_candidates(self) -> list[dict]:
        """列出可从已配置供应商导入的能力候选（便捷导入，不重构）。

        仅返回「已启用 + 可用凭据」的源 provider，并按导入兼容矩阵给出其
        可导入的目标能力；已导入的能力标记 already_imported 供前端置灰。
        """
        providers = self.list()
        configured_types = {p.provider_type for p in providers}
        result: list[dict] = []
        for provider in providers:
            targets = PROVIDER_IMPORT_TARGETS.get(provider.provider_type)
            if not targets:
                continue
            if not provider.enabled or not provider.remote_capability:
                continue
            # 目标能力需要密钥时，源必须持有可用密钥（本地 Ollama 无需真实 key）。
            if (
                provider.provider_type != "ollama"
                and self._active_secret_record(provider.id) is None
            ):
                continue
            target_list: list[dict] = []
            for target_type, base_url_hint in targets:
                spec = provider_type_spec(target_type)
                if spec is None or not spec.create_allowed:
                    continue
                target_list.append(
                    {
                        "provider_type": target_type,
                        "role": spec.role,
                        "label": spec.label,
                        "base_url": base_url_hint or spec.default_base_url,
                        "already_imported": target_type in configured_types,
                    }
                )
            if not target_list:
                continue
            result.append(
                {
                    "source_provider_id": provider.id,
                    "display_name": provider.display_name,
                    "provider_type": provider.provider_type,
                    "brand_id": (provider.capabilities or {}).get("brand_id"),
                    "targets": target_list,
                }
            )
        return result

    def import_from(self, payload: ProviderImportRequest) -> ProviderConfig:
        """复用已配置供应商的凭据，为目标能力新建一个 Provider（支持平台内 A ⇄ B 双向流转）。

        便捷导入：读源 provider 的密钥与网关，按目标 provider_type 建新行并
        复制（重加密）密钥，再按目标角色生成默认能力。源 provider 与其密钥
        记录保持不变；新行独立发现模型、独立启用。兼容矩阵之外的组合在密钥可
        复用时也允许流转（base_url 按目标默认值 / 源值兜底），仅拒绝不支持创建的目标类型。
        """
        source = self.providers.require(payload.source_provider_id, "provider")
        targets = PROVIDER_IMPORT_TARGETS.get(source.provider_type) or ()
        target_entry = next(
            (t for t in targets if t[0] == payload.target_provider_type), None
        )
        spec = provider_type_spec(payload.target_provider_type)
        if spec is None or not spec.create_allowed:
            raise AppError(
                422,
                "unsupported_provider_type",
                "This provider type cannot be created by the current backend",
            )

        # 复用源密钥：后端解密后重加密到新 provider 下，密钥不出后端。
        secret_plaintext: str | None = None
        if spec.requires_secret and source.provider_type != "ollama":
            secret_plaintext = self._decrypt_secret(source.id)

        target_base_url_override = target_entry[1] if target_entry else None
        resolved_base_url = (
            (payload.base_url or "").strip()
            or (source.base_url or "").strip()
            or target_base_url_override
            or spec.default_base_url
        )
        resolved_name = (
            (payload.display_name or "").strip()
            or self._import_default_name(source, spec)
        )

        provider = self.create(
            ProviderCreateRequest(
                display_name=resolved_name,
                provider_type=payload.target_provider_type,
                base_url=resolved_base_url,
                api_key=SecretStr(secret_plaintext) if secret_plaintext else None,
            )
        )
        # create() 已对 supports_probe 的目标自动 probe。仅对 A 类（非转写/
        # Embedding）目标自动发现并启用；B 类的 /models 返回供应商全部模型，
        # 自动取第一个可能选错默认模型，保持现状由用户手动发现/选择。
        if (
            spec.supports_model_discovery
            and payload.target_provider_type not in IMPORT_MODEL_FILTERS
        ):
            provider = self._import_discover(provider)
        return provider

    def import_batch(self, payload: ProviderImportBatchRequest) -> dict:
        """批量流转：将同一源 Provider 的 base_url 与密钥一次性流转到多个目标能力。

        每个目标独立走 import_from（协议由 target_provider_type 决定，base_url 与
        key 随源流转），单项失败不阻断其它目标，逐项返回 created / skipped。
        """
        created: list[dict] = []
        skipped: list[dict] = []
        for target in payload.targets:
            try:
                provider = self.import_from(
                    ProviderImportRequest(
                        source_provider_id=payload.source_provider_id,
                        target_provider_type=target.target_provider_type,
                        display_name=target.display_name,
                    )
                )
                created.append(
                    {
                        "provider_id": provider.id,
                        "display_name": provider.display_name,
                        "provider_type": provider.provider_type,
                        "enabled": provider.enabled,
                    }
                )
            except AppError as exc:
                skipped.append(
                    {
                        "target_provider_type": target.target_provider_type,
                        "reason": exc.code,
                    }
                )
        return {"created": created, "skipped": skipped}

    def discover_environment_providers(self) -> list[dict]:
        """无感自动探测当前环境中的本地运行服务（Ollama / LM Studio）与系统凭据。

        探测项统一返回标准化结构；环境凭据仅回传脱敏摘要与 env 变量名，明文
        密钥绝不进入返回体，由 ``import_from_discovered`` 在后端读取并注入。
        """
        import os

        import httpx

        discovered: list[dict] = []
        configured_types = {p.provider_type for p in self.list() if p.enabled}

        # 1. 本地 Ollama (11434)
        try:
            with httpx.Client(timeout=1.0) as client:
                res = client.get("http://127.0.0.1:11434/api/tags")
                if res.status_code == 200:
                    models = [m.get("name") for m in res.json().get("models", []) if m.get("name")]
                    discovered.append({
                        "id": "discovered-ollama",
                        "display_name": "本地 Ollama 服务",
                        "provider_type": "ollama",
                        "brand_id": "ollama",
                        "base_url": "http://127.0.0.1:11434/v1",
                        "role": "model",
                        "requires_secret": False,
                        "status": "online",
                        "status_text": f"服务运行中 · 发现 {len(models)} 个模型" if models else "服务在线",
                        "detected_models": models[:6],
                        "already_imported": "ollama" in configured_types,
                        "suggested_roles": [
                            {"role": "model", "label": "主对话与推理", "provider_type": "ollama"},
                            {"role": "embedding", "label": "向量嵌入", "provider_type": "ollama_embedding"},
                        ],
                    })
        except Exception:
            pass

        # 2. 本地 LM Studio (1234)
        try:
            with httpx.Client(timeout=1.0) as client:
                res = client.get("http://127.0.0.1:1234/v1/models")
                if res.status_code == 200:
                    models = [m.get("id") for m in res.json().get("data", []) if m.get("id")]
                    discovered.append({
                        "id": "discovered-lmstudio",
                        "display_name": "本地 LM Studio",
                        "provider_type": "openai_compatible_chat",
                        "brand_id": "openai_compatible",
                        "base_url": "http://127.0.0.1:1234/v1",
                        "role": "model",
                        "requires_secret": False,
                        "status": "online",
                        "status_text": f"服务运行中 · 发现 {len(models)} 个模型" if models else "服务在线",
                        "detected_models": models[:6],
                        "already_imported": any(p.base_url and "1234" in p.base_url for p in self.list()),
                        "suggested_roles": [
                            {"role": "model", "label": "主对话与推理", "provider_type": "openai_compatible_chat"},
                            {"role": "vision", "label": "多模态视觉", "provider_type": "openai_compatible_vision"},
                        ],
                    })
        except Exception:
            pass

        # 3. 系统环境变量凭据（只读白名单，脱敏展示）
        env_mappings = [
            ("DASHSCOPE_API_KEY", "qwen", "通义千问 (环境变量)", "qwen", "https://dashscope.aliyuncs.com/compatible-mode/v1", [
                {"role": "model", "label": "主对话与推理", "provider_type": "qwen"},
                {"role": "image_search", "label": "文搜图/图搜图", "provider_type": "qwen_image_search"},
                {"role": "transcription", "label": "语音转写 (SenseVoice)", "provider_type": "openai_compatible_transcription"},
                {"role": "embedding", "label": "向量嵌入", "provider_type": "openai_compatible_embedding"},
            ]),
            ("DEEPSEEK_API_KEY", "openai_compatible_chat", "DeepSeek (环境变量)", "deepseek", "https://api.deepseek.com", [
                {"role": "model", "label": "主对话与深度思考", "provider_type": "openai_compatible_chat"},
            ]),
            ("OPENAI_API_KEY", "openai_responses", "OpenAI (环境变量)", "openai", "https://api.openai.com/v1", [
                {"role": "model", "label": "主对话 Responses", "provider_type": "openai_responses"},
                {"role": "image_generation", "label": "DALL·E 生图", "provider_type": "openai_images"},
                {"role": "embedding", "label": "向量嵌入", "provider_type": "openai_compatible_embedding"},
            ]),
        ]
        for env_var, p_type, name, brand, default_url, roles in env_mappings:
            val = os.environ.get(env_var)
            if val and len(val.strip()) > 8:
                masked = val[:4] + "****" + val[-4:] if len(val) >= 12 else "****"
                role_types = {r["provider_type"] for r in roles}
                discovered.append({
                    "id": f"env-{env_var}",
                    "display_name": name,
                    "provider_type": p_type,
                    "brand_id": brand,
                    "base_url": default_url,
                    "role": "model",
                    "requires_secret": True,
                    "status": "ready",
                    "status_text": f"系统环境发现凭据 ({masked})",
                    "detected_models": [],
                    "env_key_name": env_var,
                    "already_imported": bool(configured_types & role_types),
                    "suggested_roles": roles,
                })
        return discovered

    def import_from_discovered(self, payload: DiscoveredProviderImportRequest) -> ProviderConfig:
        from app.services.provider_environment_import import import_discovered
        return import_discovered(self, payload)

    def import_from_ccswitch(self, payload: CcSwitchImportRequest) -> dict:
        """从 cc-switch 配置导入供应商（批量创建 model 角色 Provider）。

        解析 ``~/.cc-switch/config.json``，从每个 provider 的 settingsConfig.env
        提取 base_url 与 api_key，推断协议后复用 create() 建行；同 base_url 已
        存在的跳过，避免重复。
        """
        parsed = self._parse_ccswitch_providers(payload.config_json)
        created: list[dict] = []
        skipped: list[dict] = []
        for item in parsed:
            provider_type = payload.provider_type or item["provider_type"]
            spec = provider_type_spec(provider_type)
            if spec is None or not spec.create_allowed or spec.role != "model":
                skipped.append(
                    {"name": item["name"], "reason": "unsupported_provider_type"}
                )
                continue
            from app.services.provider_config_import import _existing
            existing = _existing(self, {**item, "provider_type": provider_type})
            if existing is not None:
                skipped.append(
                    {
                        "name": item["name"],
                        "reason": "duplicate",
                        "provider_id": existing.id,
                    }
                )
                continue
            try:
                provider = self.create(
                    ProviderCreateRequest(
                        display_name=self._unique_display_name(item["name"]),
                        provider_type=provider_type,
                        base_url=item["base_url"],
                        api_key=SecretStr(item["api_key"]) if item["api_key"] else None,
                        capabilities={"discovered_model_ids": item.get("model_ids", [])},
                    ), auto_probe=False,
                )
                # 探测真机模型：调用 /models 端点列出该供应商实际可用的模型并
                # 自动挑选默认模型；探测失败不阻断导入（凭据与地址已写入）。
                provider = self._import_discover(provider)
                created.append(
                    {
                        "name": item["name"],
                        "provider_id": provider.id,
                        "enabled": provider.enabled,
                        "models": list(
                            (provider.capabilities or {}).get("discovered_model_ids") or []
                        ),
                    }
                )
            except AppError as exc:
                skipped.append({"name": item["name"], "reason": exc.code})
        return {"created": created, "skipped": skipped}

    def _parse_ccswitch_providers(self, config_json: str) -> list[dict]:
        from app.services.provider_config_sources import parse_document
        try:
            data = json.loads(config_json)
            items, warnings = parse_document(data, "ccswitch")
        except (ValueError, TypeError):
            raise AppError(422, "ccswitch_config_invalid", "配置JSON格式不支持，未导入任何凭据") from None
        if not items:
            raise AppError(422, "ccswitch_config_invalid", "未找到可导入的URL和API Key，请使用部署机器配置预览查看逐项原因")
        return items

    def _infer_ccswitch_type(self, env: dict) -> str:
        """按 env 字段推断协议：OPENAI_API_KEY → openai_compatible_chat，否则 anthropic。"""
        if env.get("OPENAI_API_KEY"):
            return "openai_compatible_chat"
        return "anthropic_messages"

    def _find_provider_by_base_url(
        self, base_url: str, provider_type: str
    ) -> ProviderConfig | None:
        return self.db.scalar(
            select(ProviderConfig)
            .where(
                ProviderConfig.workspace_id == self.workspace_id,
                ProviderConfig.base_url == base_url,
                ProviderConfig.provider_type == provider_type,
            )
            .order_by(ProviderConfig.created_at.desc())
        )

    def _import_default_name(self, source: ProviderConfig, spec: object) -> str:
        base = source.display_name.strip()
        role = getattr(spec, "role", None)
        if role == "model":
            return self._unique_display_name(base)
        suffix = {
            "vision": "视觉",
            "image_generation": "生图",
            "image_search": "图搜",
            "search": "搜索",
            "fetch": "抓取",
            "transcription": "转写",
            "embedding": "Embedding",
            "memory": "记忆",
        }.get(role, str(role))
        return self._unique_display_name(f"{base}-{suffix}")

    def _unique_display_name(self, base: str) -> str:
        existing = {
            name
            for (name,) in self.db.execute(
                select(ProviderConfig.display_name).where(
                    ProviderConfig.workspace_id == self.workspace_id
                )
            ).all()
        }
        if base not in existing:
            return base
        i = 2
        while f"{base}-{i}" in existing:
            i += 1
        return f"{base}-{i}"

    def _import_discover(self, provider: ProviderConfig) -> ProviderConfig:
        """导入后自动发现模型，发现成功且可选默认模型则自动启用。"""
        try:
            self.models(provider.id, mark_new_models=False)
            provider = self.providers.require(provider.id, "provider")
            self.db.refresh(provider)
        except AppError:
            # 发现失败不阻断导入：新行已建、凭据已复制，用户可手动发现。
            return provider
        if self._import_default_model_id(provider):
            try:
                return self.update(provider.id, ProviderUpdateRequest(enabled=True))
            except AppError:
                return provider
        return provider

    def _import_default_model_id(self, provider: ProviderConfig) -> str:
        caps = provider.capabilities or {}
        if provider.provider_type in IMAGE_GENERATION_PROVIDER_TYPES:
            return str(caps.get("default_image_generation_model_id") or "").strip()
        if provider.provider_type in EMBEDDING_PROVIDER_TYPES:
            return str(
                caps.get("default_embedding_model_id") or caps.get("default_model") or ""
            ).strip()
        if provider.provider_type in VISION_PROVIDER_TYPES:
            return str(
                caps.get("default_vision_model_id") or caps.get("default_model") or ""
            ).strip()
        return str(caps.get("default_model") or "").strip()

    def default_model_capabilities(
        self,
        model_id: str,
        *,
        provider_type: str | None = None,
    ) -> dict:
        """Expose the same defaults interface used by request resolution."""

        return {
            "model_id": model_id,
            "provider_type": provider_type,
            "capabilities": unified_model_defaults(
                model_id,
                provider_type=provider_type,
            ),
        }

    def secret_store_status(self) -> dict:
        store = secret_store_from_settings(self.settings)
        try:
            current = store.status()
            return {
                "provider": current.provider,
                "available": current.available,
                "secure_backend": current.secure_backend,
                "backend_name": current.backend_name,
                "active_key_version": current.active_key_version,
            }
        except SecretStoreUnavailable:
            return {
                "provider": self.settings.secret_provider,
                "available": False,
                "secure_backend": False,
                "backend_name": "unavailable",
                "active_key_version": None,
            }

    def host_bridge_status(self) -> dict:
        """Frontend guidance for the host-service access state (whole-app Docker).

        Reports the effective host-access strategy (``bridge`` / ``direct`` /
        ``off``), bridge endpoint reachability and token mount state, or the
        Docker gateway alias reachability for trusted-desktop direct mode, and
        whether this workspace configures loopback local providers (Ollama)
        that depend on host access. Guidance is a ready-to-show Chinese hint
        with the exact host-side commands.
        """
        from app.providers.host_service_resolver import is_loopback_url, read_bridge_token

        host_access_mode = self.settings.effective_host_access_mode
        effective = self.settings.effective_host_bridge_url
        auto_derived = bool(effective) and not self.settings.host_bridge_url
        bridge_reachable: bool | None = None
        host_gateway_reachable: bool | None = None
        if host_access_mode == "direct":
            host_gateway_reachable = _host_gateway_reachable()
        elif effective:
            bridge_reachable = _tcp_reachable(effective, timeout_seconds=2.0)
        token_ready = read_bridge_token(self.settings.host_bridge_token_file) is not None
        local_loopback = [
            p
            for p in self.list()
            if p.provider_type in {"ollama", "ollama_embedding"}
            and p.base_url
            and is_loopback_url(p.base_url)
        ]
        guidance = _host_bridge_guidance(
            host_access_mode=host_access_mode,
            effective=effective,
            reachable=bridge_reachable,
            token_ready=token_ready,
            host_gateway_reachable=host_gateway_reachable,
        )
        return {
            "deployment_profile": self.settings.deployment_profile,
            "host_access_mode": host_access_mode,
            "host_bridge_url": effective,
            "auto_derived": auto_derived,
            "bridge_reachable": bridge_reachable,
            "host_gateway_reachable": host_gateway_reachable,
            "bridge_token_ready": token_ready,
            "has_local_loopback_providers": bool(local_loopback),
            "guidance": guidance,
        }

    def rotate_secret(
        self, provider_id: str, payload: ProviderSecretRotateRequest
    ) -> dict:
        provider = self.providers.require(provider_id, "provider")
        record = self._stage_secret(provider, payload.api_key)
        provider.capabilities = {**(provider.capabilities or {}), "connection_revision": uuid4().hex}
        self.db.commit()
        invalidate_provider_plan_cache(self.workspace_id, provider_id=provider_id)
        self.db.refresh(record)
        spec = provider_type_spec(provider.provider_type)
        if spec and spec.supports_probe and provider.provider_type in MODEL_PROVIDER_TYPES:
            self._probe_after_configuration(provider.id)
        return self._secret_lifecycle(provider, record)

    def _stage_secret(self, provider: ProviderConfig, secret: SecretStr) -> ProviderSecret:
        plaintext = secret.get_secret_value()
        if not plaintext.strip():
            raise AppError(422, "invalid_provider_secret", "Provider secret cannot be blank")
        try:
            encrypted = encrypt_provider_secret(self.settings, plaintext)
        except (SecretStoreUnavailable, ValueError) as exc:
            raise AppError(
                503,
                "secret_store_unavailable",
                "The Provider secret cannot be rotated because the configured secret store is unavailable",
            ) from exc
        masked, fingerprint = mask_secret(plaintext)
        record = self._secret_record(provider.id)
        now = utc_now()
        if record is None:
            record = ProviderSecret(
                workspace_id=self.workspace_id,
                provider_id=provider.id,
                ciphertext=encrypted.ciphertext,
                algorithm=encrypted.algorithm,
                key_provider=encrypted.key_provider,
                key_version=encrypted.key_version,
                secret_version=1,
                rotated_at=now,
            )
            self.db.add(record)
        else:
            record.ciphertext = encrypted.ciphertext
            record.algorithm = encrypted.algorithm
            record.key_provider = encrypted.key_provider
            record.key_version = encrypted.key_version
            record.secret_version += 1
            record.rotated_at = now
            record.revoked_at = None
            record.revoked_by = None
        provider.api_key_masked = masked
        provider.secret_fingerprint = fingerprint
        if provider.enabled:
            provider.status = "enabled_unverified"
        else:
            provider.status = "configured_disabled"
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.secret.rotate",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "secret_version": record.secret_version,
                "key_version": record.key_version,
            },
        )
        self.db.flush()
        return record

    def rotate_master_key(self) -> dict:
        store = secret_store_from_settings(self.settings)
        if self.settings.secret_provider != "keyring":
            raise AppError(
                409,
                "master_key_rotation_unsupported",
                "In-application master-key rotation requires the keyring secret provider",
            )
        try:
            previous, current = store.rotate_key()
            records = list(
                self.db.scalars(
                    select(ProviderSecret).where(
                        ProviderSecret.workspace_id == self.workspace_id,
                        ProviderSecret.revoked_at.is_(None),
                    )
                )
            )
            replacements: list[tuple[ProviderSecret, str]] = []
            for record in records:
                plaintext = decrypt_provider_secret(self.settings, record)
                replacements.append(
                    (record, SecretCipher(current.secret).encrypt(plaintext))
                )
        except (SecretStoreUnavailable, ProviderSecretUnavailable, ValueError) as exc:
            self.db.rollback()
            raise AppError(
                503,
                "master_key_rotation_failed",
                "The workspace Provider secrets could not be re-encrypted with a new master key",
            ) from exc
        now = utc_now()
        for record, ciphertext in replacements:
            record.ciphertext = ciphertext
            record.algorithm = PROVIDER_SECRET_ALGORITHM
            record.key_provider = self.settings.secret_provider
            record.key_version = current.version
            record.rotated_at = now
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.master_key.rotate",
            resource_type="secret_store",
            resource_id=self.workspace_id,
            details={
                "previous_key_version": previous.version,
                "active_key_version": current.version,
                "reencrypted_secrets": len(replacements),
            },
        )
        self.db.commit()
        return {
            "provider": self.settings.secret_provider,
            "previous_key_version": previous.version,
            "active_key_version": current.version,
            "reencrypted_secrets": len(replacements),
        }

    def update(self, provider_id: str, payload: ProviderUpdateRequest) -> ProviderConfig:
        provider = self.providers.require(provider_id, "provider")
        was_enabled = provider.enabled
        capabilities = dict(provider.capabilities or {})
        fields_set = payload.model_fields_set
        connection_before = (provider.provider_type, provider.base_url, capabilities.get("extra_headers") or {})
        if payload.api_key is not None:
            self._stage_secret(provider, payload.api_key)
        if payload.model_states is not None:
            self._stage_model_states(provider, payload.model_states)
            capabilities = dict(provider.capabilities or {})
        if "billing_currency" in fields_set:
            if payload.billing_currency is None:
                capabilities.pop("billing_currency", None)
            else:
                capabilities["billing_currency"] = payload.billing_currency
        if payload.provider_type is not None and payload.provider_type != provider.provider_type:
            next_spec = provider_type_spec(payload.provider_type)
            current_spec = provider_type_spec(provider.provider_type)
            if (
                next_spec is None
                or not next_spec.create_allowed
                or current_spec is None
                or next_spec.role != current_spec.role
            ):
                raise AppError(
                    422,
                    "provider_protocol_incompatible",
                    "Provider protocol changes must use a supported type with the same role",
                )
            if {payload.provider_type, provider.provider_type} & {"codex_chatgpt", "github_copilot"}:
                raise AppError(
                    409,
                    "provider_protocol_requires_device_login",
                    "Switch to this protocol by creating a Provider through its device-login flow",
                )
            provider.provider_type = payload.provider_type
            for key in ("model_family", "brand_id", "structured_output_mode", "companion_capabilities"):
                capabilities.pop(key, None)
        if "base_url" in fields_set:
            updated_base_url = (
                payload.base_url.strip().rstrip("/")
                if isinstance(payload.base_url, str) and payload.base_url.strip()
                else None
            )
            spec = provider_type_spec(provider.provider_type)
            if spec is not None and spec.requires_base_url and not updated_base_url:
                raise AppError(
                    422,
                    "provider_base_url_required",
                    "This Provider requires a base URL",
                )
            if (
                provider.provider_type in TTS_PROVIDER_TYPES
                and updated_base_url
                and not updated_base_url.lower().startswith(("ws://", "wss://"))
            ):
                raise AppError(
                    422,
                    "provider_websocket_url_required",
                    "A TTS Provider base URL must use ws:// or wss://",
                )
            provider.base_url = updated_base_url
        if "extra_headers" in fields_set:
            capabilities["extra_headers"] = self._sanitize_extra_headers(
                payload.extra_headers
            )
        if provider.provider_type in {"github_copilot", "codex_chatgpt"}:
            provider.base_url = provider_type_spec(provider.provider_type).default_base_url
        if payload.api_key is not None or connection_before != (
            provider.provider_type, provider.base_url, capabilities.get("extra_headers") or {}
        ):
            capabilities["connection_revision"] = uuid4().hex
            if payload.api_key is not None and provider.provider_type == "github_copilot":
                capabilities["copilot_endpoints"] = {}
            capabilities["provider_family"] = provider.provider_type
            capabilities["protocol_family"] = protocol_family_for(provider.provider_type, provider.base_url)
            for key in ("last_probe_result", "last_probe_details"):
                capabilities.pop(key, None)
            if provider.provider_type in MODEL_PROVIDER_TYPES:
                provider.remote_capability = was_enabled
                capabilities["remote_calls_enabled"] = was_enabled
                provider.status = "enabled_unverified" if was_enabled else "configured_disabled"
        if payload.default_model is not None:
            if (
                provider.provider_type in MODEL_PROVIDER_TYPES
                and unified_model_defaults(
                    payload.default_model, provider_type=provider.provider_type
                ).get("supports_text_output", True)
                is False
            ):
                raise AppError(
                    422,
                    "provider_model_not_text_capable",
                    "This model only outputs images and cannot be used as a text chat model",
                )
            model_states = dict(capabilities.get("model_states") or {})
            if (
                provider.provider_type in MODEL_PROVIDER_TYPES
                and model_states.get(payload.default_model) is False
            ):
                raise AppError(
                    409,
                    "provider_model_disabled",
                    "A disabled model cannot be selected as the default model",
                )
            capabilities["default_model"] = payload.default_model
            if provider.provider_type in EMBEDDING_PROVIDER_TYPES:
                capabilities["default_embedding_model_id"] = payload.default_model
        if payload.default_image_generation_model_id is not None:
            model_states = dict(capabilities.get("model_states") or {})
            if (
                provider.provider_type in IMAGE_GENERATION_PROVIDER_TYPES
                and model_states.get(payload.default_image_generation_model_id)
                is False
            ):
                raise AppError(
                    409,
                    "provider_model_disabled",
                    "A disabled model cannot be selected as the default image generation model",
                )
            capabilities["default_image_generation_model_id"] = (
                payload.default_image_generation_model_id
            )
        if payload.default_transcription_model_id is not None:
            capabilities["default_transcription_model_id"] = (
                payload.default_transcription_model_id
            )
        if payload.default_realtime_transcription_model_id is not None:
            capabilities["default_realtime_transcription_model_id"] = (
                payload.default_realtime_transcription_model_id
            )
        if payload.realtime_ws_url is not None:
            capabilities["realtime_ws_url"] = payload.realtime_ws_url.strip()
        if payload.tested_modes is not None:
            capabilities["tested_modes"] = payload.tested_modes
        if payload.untested_modes is not None:
            capabilities["untested_modes"] = payload.untested_modes
        if payload.default_vision_model_id is not None:
            capabilities["default_vision_model_id"] = payload.default_vision_model_id
            # Vision companions also expose default_model so discovery UIs and
            # model_provider-shaped adapters can share the same field.
            capabilities.setdefault("default_model", payload.default_vision_model_id)
        if payload.model_defaults_enabled is not None:
            capabilities["model_defaults_enabled"] = payload.model_defaults_enabled
        if payload.provider_priority is not None:
            capabilities["provider_priority"] = payload.provider_priority
        embedding_profile_changed = False
        if payload.embedding_dimensions is not None:
            embedding_profile_changed = True
            if payload.embedding_dimensions <= 0:
                capabilities.pop("embedding_dimensions", None)
            else:
                capabilities["embedding_dimensions"] = int(payload.embedding_dimensions)
        if payload.embedding_query_instruction is not None:
            embedding_profile_changed = True
            cleaned_q = payload.embedding_query_instruction.strip()
            if cleaned_q:
                capabilities["embedding_query_instruction"] = payload.embedding_query_instruction
            else:
                capabilities.pop("embedding_query_instruction", None)
        if payload.embedding_document_instruction is not None:
            embedding_profile_changed = True
            cleaned_d = payload.embedding_document_instruction.strip()
            if cleaned_d:
                capabilities["embedding_document_instruction"] = payload.embedding_document_instruction
            else:
                capabilities.pop("embedding_document_instruction", None)
        if embedding_profile_changed:
            from app.services.memory_enhancement import (
                enqueue_memory_embedding_reindex,
                load_enhancement_config,
                reset_embedding_circuit_breaker,
            )

            reset_embedding_circuit_breaker(workspace_id=self.workspace_id)
            try:
                enh_cfg = load_enhancement_config(self.db, self.workspace_id)["embedding"]
                if enh_cfg.get("enabled") and enh_cfg.get("provider_id") == provider.id:
                    enqueue_memory_embedding_reindex(self.db, self.workspace_id, prune_stale=True)
            except Exception:
                pass
        if "enabled" not in fields_set:
            provider.capabilities = capabilities
            self.audit.record(
                actor_id=self.actor_id,
                action="provider.configuration.update",
                resource_type="provider",
                resource_id=provider.id,
                details={
                    "base_url_changed": "base_url" in fields_set,
                    "provider_type_changed": "provider_type" in fields_set,
                    "extra_headers_changed": "extra_headers" in fields_set,
                    "default_model": capabilities.get("default_model"),
                    "default_image_generation_model_id": capabilities.get(
                        "default_image_generation_model_id"
                    ),
                    "default_transcription_model_id": capabilities.get(
                        "default_transcription_model_id"
                    ),
                    "default_realtime_transcription_model_id": capabilities.get(
                        "default_realtime_transcription_model_id"
                    ),
                    "tested_modes": capabilities.get("tested_modes"),
                    "untested_modes": capabilities.get("untested_modes"),
                    "default_vision_model_id": capabilities.get(
                        "default_vision_model_id"
                    ),
                },
            )
            self.db.commit()
            self.db.refresh(provider)
            invalidate_provider_plan_cache(
                self.workspace_id, provider_id=provider.id
            )
            return provider
        enabled = payload.enabled
        assert isinstance(enabled, bool)
        if enabled and provider.provider_type in MODEL_PROVIDER_TYPES:
            secret = self._active_secret_record(provider.id)
            requires_secret = provider.provider_type != "ollama"
            if (requires_secret and secret is None) or not provider.base_url:
                raise AppError(
                    409,
                    "provider_not_configured",
                    (
                        "Provider requires a base URL"
                        if provider.provider_type == "ollama"
                        else "Provider requires a base URL and encrypted secret"
                    ),
                )
            if not str(capabilities.get("default_model") or "").strip():
                raise AppError(409, "provider_model_required", "A default model is required before enabling")
            provider.remote_capability = True
            capabilities["remote_calls_enabled"] = True
            provider.status = "enabled_unverified"
        elif (
            enabled
            and provider.provider_type in IMAGE_GENERATION_PROVIDER_TYPES
        ):
            secret = self._active_secret_record(provider.id)
            if secret is None or not provider.base_url:
                raise AppError(
                    409,
                    "provider_not_configured",
                    "Image generation Provider requires a base URL and encrypted secret",
                )
            if not str(
                capabilities.get("default_image_generation_model_id") or ""
            ).strip():
                raise AppError(
                    409,
                    "provider_image_model_required",
                    "A default image generation model is required before enabling",
                )
            for current in self.providers.list():
                if (
                    current.id != provider.id
                    and current.provider_type in IMAGE_GENERATION_PROVIDER_TYPES
                ):
                    current.enabled = False
                    current.remote_capability = False
                    current_capabilities = dict(current.capabilities or {})
                    current_capabilities["remote_calls_enabled"] = False
                    current.capabilities = current_capabilities
                    current.status = "disabled"
            provider.remote_capability = True
            capabilities["remote_calls_enabled"] = True
            capabilities["provider_role"] = "image_generation"
            provider.status = "enabled_unverified"
        elif enabled and provider.provider_type in VISION_PROVIDER_TYPES:
            secret = self._active_secret_record(provider.id)
            if secret is None or not provider.base_url:
                raise AppError(
                    409,
                    "provider_not_configured",
                    "Vision Provider requires a base URL and encrypted secret",
                )
            default_vision = str(
                capabilities.get("default_vision_model_id")
                or capabilities.get("default_model")
                or ""
            ).strip()
            if not default_vision:
                raise AppError(
                    409,
                    "provider_vision_model_required",
                    "A default vision model is required before enabling",
                )
            capabilities["default_vision_model_id"] = default_vision
            capabilities.setdefault("default_model", default_vision)
            for current in self.providers.list():
                if (
                    current.id != provider.id
                    and current.provider_type in VISION_PROVIDER_TYPES
                ):
                    current.enabled = False
                    current.remote_capability = False
                    current_capabilities = dict(current.capabilities or {})
                    current_capabilities["remote_calls_enabled"] = False
                    current.capabilities = current_capabilities
                    current.status = "disabled"
            provider.remote_capability = True
            capabilities["remote_calls_enabled"] = True
            capabilities["provider_role"] = "vision"
            capabilities["supports_image_input"] = True
            provider.status = "enabled_unverified"
        elif enabled and provider.provider_type in {
            *SEARCH_PROVIDER_TYPES,
            *FETCH_PROVIDER_TYPES,
        }:
            if not provider.base_url:
                raise AppError(409, "provider_not_configured", "This provider requires a base URL before enabling")
            if provider.provider_type in SEARCH_PROVIDER_TYPES - {"searxng"}:
                if self._active_secret_record(provider.id) is None:
                    raise AppError(
                        409,
                        "provider_not_configured",
                        "This cloud SearchProvider requires an encrypted secret before enabling",
                    )
            if provider.provider_type == "firecrawl_fetch" and self._active_secret_record(provider.id) is None:
                raise AppError(
                    409,
                    "provider_not_configured",
                    "Firecrawl FetchProvider requires an encrypted secret before enabling",
                )
            provider.remote_capability = True
            capabilities["remote_calls_enabled"] = True
            capabilities.setdefault(
                "provider_role",
                "search" if provider.provider_type in SEARCH_PROVIDER_TYPES else "fetch",
            )
            provider.status = "enabled_unverified"
        elif enabled and provider.provider_type in REST_IMAGE_SEARCH_PROVIDER_TYPES:
            # 轻量 REST 文搜图 lane（Tavily / Openverse / Pexels / Pixabay）：
            # 无需模型；需要密钥的供应商启用前必须已配置加密 Secret，
            # 无需密钥的（Openverse 匿名）可直接启用。
            spec = provider_type_spec(provider.provider_type)
            keyless = spec is not None and not spec.requires_secret
            if not keyless and self._active_secret_record(provider.id) is None:
                raise AppError(
                    409,
                    "provider_not_configured",
                    "该文搜图供应商需要先配置 API Key 才能启用",
                )
            provider.remote_capability = True
            capabilities["remote_calls_enabled"] = True
            capabilities["provider_role"] = "image_search"
            provider.status = "enabled_unverified"
        elif (
            enabled
            and provider.provider_type
            in IMAGE_SEARCH_PROVIDER_TYPES - REST_IMAGE_SEARCH_PROVIDER_TYPES
        ):
            # 文搜图/图搜图专用通道（qwen_image_search）：仅通过 DashScope
            # Responses API 提供服务，启用前必须配置 base URL、加密密钥和
            # 默认模型（模型需声明 hosted_image_search 且走 Responses 协议，
            # 由 image_search_provider_for_workspace 在解析时校验）。
            secret = self._active_secret_record(provider.id)
            if secret is None or not provider.base_url:
                raise AppError(
                    409,
                    "provider_not_configured",
                    "文搜图/图搜图 Provider requires a base URL and encrypted secret before enabling",
                )
            if not str(capabilities.get("default_model") or "").strip():
                raise AppError(
                    409,
                    "provider_image_search_model_required",
                    "A default 文搜图/图搜图 model is required before enabling",
                )
            provider.remote_capability = True
            capabilities["remote_calls_enabled"] = True
            capabilities["provider_role"] = "image_search"
            provider.status = "enabled_unverified"
        elif enabled and provider.provider_type in MEMORY_PROVIDER_TYPES:
            secret = self._active_secret_record(provider.id)
            if secret is None or not provider.base_url:
                raise AppError(
                    409,
                    "provider_not_configured",
                    "Mem0 Platform requires a base URL and encrypted secret before enabling",
                )
            for current in self.providers.list():
                if current.id != provider.id and current.provider_type in MEMORY_PROVIDER_TYPES:
                    current.enabled = False
                    current.remote_capability = False
                    current.status = "disabled"
            provider.remote_capability = True
            capabilities["remote_calls_enabled"] = True
            capabilities["provider_role"] = "memory"
            capabilities["api_family"] = "mem0_platform_v3"
            provider.status = "enabled_unverified"
        elif enabled and provider.provider_type in TRANSCRIPTION_PROVIDER_TYPES:
            secret = self._active_secret_record(provider.id)
            if secret is None or not provider.base_url:
                raise AppError(
                    409,
                    "provider_not_configured",
                    "ASR Provider requires a base URL and encrypted secret before enabling",
                )
            stored_model = str(
                capabilities.get("default_transcription_model_id") or ""
            ).strip()
            realtime_model = str(
                capabilities.get("default_realtime_transcription_model_id") or ""
            ).strip()
            async_model = str(
                capabilities.get("default_async_transcription_model_id") or ""
            ).strip()
            if not stored_model and not realtime_model and not async_model:
                raise AppError(
                    409,
                    "provider_transcription_model_required",
                    "A stored-file, asynchronous, or realtime transcription model is required before enabling",
                )
            # 只让「用途重叠」的行互斥。实时听写与文件/分段转写是两条独立
            # 链路，factory 侧按用途键逐行解析并跳过不匹配的行，因此它们
            # 可以各自有一个生效的 Provider；把互斥放宽到整个 transcription
            # 角色会让另一条链路被无故踢下线。
            for current in self.providers.list():
                if (
                    current.id != provider.id
                    and current.provider_type in TRANSCRIPTION_PROVIDER_TYPES
                ):
                    if not (
                        _asr_purposes(dict(current.capabilities or {}))
                        & _asr_purposes(capabilities)
                    ):
                        continue
                    current.enabled = False
                    current.remote_capability = False
                    current.status = "disabled"
            provider.remote_capability = True
            capabilities["remote_calls_enabled"] = True
            capabilities["provider_role"] = "transcription"
            provider.status = "enabled_unverified"
        elif enabled and provider.provider_type in TTS_PROVIDER_TYPES:
            secret = self._active_secret_record(provider.id)
            if secret is None or not provider.base_url:
                raise AppError(
                    409,
                    "provider_not_configured",
                    "TTS Provider requires a WebSocket base URL and encrypted secret before enabling",
                )
            if not provider.base_url.lower().startswith(("ws://", "wss://")):
                raise AppError(
                    409,
                    "provider_websocket_url_required",
                    "A TTS Provider base URL must use ws:// or wss://",
                )
            selected_speech_model_id = str(
                capabilities.get("speech_model_id") or ""
            ).strip()
            selected_speech_model = speech_model_spec(selected_speech_model_id)
            if (
                selected_speech_model is None
                or selected_speech_model.provider_type != provider.provider_type
                or selected_speech_model.purpose != "tts"
            ):
                raise AppError(
                    409,
                    "provider_tts_model_required",
                    "A supported TTS speech model is required before enabling",
                )
            configured_tts_model = str(
                capabilities.get("default_tts_model_id") or selected_speech_model.id
            ).strip()
            if not configured_tts_model:
                raise AppError(
                    409,
                    "provider_tts_model_required",
                    "A default TTS model is required before enabling",
                )
            if configured_tts_model != selected_speech_model.id:
                raise AppError(
                    409,
                    "provider_tts_model_mismatch",
                    "The selected speech model must match default_tts_model_id",
                )
            provider.remote_capability = True
            capabilities["remote_calls_enabled"] = True
            capabilities["provider_role"] = "tts"
            provider.status = "enabled_unverified"
        elif enabled and provider.provider_type in EMBEDDING_PROVIDER_TYPES:
            secret = self._active_secret_record(provider.id)
            requires_secret = provider.provider_type != "ollama_embedding"
            if (requires_secret and secret is None) or not provider.base_url:
                raise AppError(
                    409,
                    "provider_not_configured",
                    (
                        "Embedding Provider requires a base URL"
                        if provider.provider_type == "ollama_embedding"
                        else "Embedding Provider requires a base URL and encrypted secret"
                    ),
                )
            # Multiple embedding providers may stay enabled; the memory
            # enhancement settings pick one explicitly by provider id.
            provider.remote_capability = True
            capabilities["remote_calls_enabled"] = True
            capabilities["provider_role"] = "embedding"
            provider.status = "enabled_unverified"
        elif enabled and provider.provider_type == "local_mock":
            provider.remote_capability = False
            capabilities["remote_calls_enabled"] = False
            provider.status = "healthy_local"
        elif enabled:
            raise AppError(
                422,
                "unsupported_provider_type",
                "This provider type cannot be enabled by the current backend",
                {"provider_type": provider.provider_type},
            )
        else:
            provider.remote_capability = False
            capabilities["remote_calls_enabled"] = False
            provider.status = "disabled"
        provider.enabled = enabled
        provider.capabilities = capabilities
        if provider.provider_type in MEMORY_PROVIDER_TYPES and was_enabled != enabled:
            self._bump_memory_provider_epoch()
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.enable" if enabled else "provider.disable",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "base_url_changed": "base_url" in fields_set,
                "default_model": capabilities.get("default_model"),
                "default_image_generation_model_id": capabilities.get(
                    "default_image_generation_model_id"
                ),
                "default_transcription_model_id": capabilities.get(
                    "default_transcription_model_id"
                ),
                "default_realtime_transcription_model_id": capabilities.get(
                    "default_realtime_transcription_model_id"
                ),
                "default_vision_model_id": capabilities.get(
                    "default_vision_model_id"
                ),
            },
        )
        self.db.commit()
        self.db.refresh(provider)
        # An exclusive role can also disable a previously cached peer.
        invalidate_provider_plan_cache(self.workspace_id)
        return provider

    def update_model_capabilities(
        self,
        provider_id: str,
        model_id: str,
        payload: ProviderModelCapabilityUpdateRequest,
    ) -> dict:
        provider = self.providers.require(provider_id, "provider")
        if provider.provider_type not in _MODEL_MANAGEMENT_PROVIDER_TYPES:
            raise AppError(
                409,
                "provider_has_no_models",
                "Model capabilities can only be configured on a Provider that exposes a model discovery endpoint",
            )
        try:
            raw_payload = payload.model_dump()
            raw_payload.pop("apply_to_all", None)
            if raw_payload.get("capability_source") not in {"provider_probe", "runtime_observation"}:
                raw_payload.update(capability_source="user_declared", context_window_source="user_declared", context_window_confidence="confirmed")
            validated = validate_model_capability_update(raw_payload)
        except ModelCapabilityError as exc:
            raise AppError(422, "invalid_model_capabilities", str(exc)) from exc
        # An edit API save is explicit, even when initialized from the catalog.
        if validated.get("capability_source") not in {"provider_probe", "runtime_observation"}:
            validated["capability_source"] = "user_declared"
        capabilities = dict(provider.capabilities or {})
        models = dict(capabilities.get("models") or {})
        if raw_payload.get("override_fields") is not None:
            fields = sorted((set(raw_payload["override_fields"]) & validated.keys()) - {"capability_source"})
            if fields:
                validated["override_fields"] = fields
            else:
                validated = catalog_capability_snapshot(
                    model_id, provider_type=provider.provider_type,
                    dashscope_hosted=protocol_family_for(provider.provider_type, provider.base_url) == "dashscope",
                )
        models[model_id] = validated
        capabilities["models"] = models
        provider.capabilities = capabilities
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.model_capabilities.update",
            resource_type="provider_model",
            resource_id=f"{provider.id}:{model_id}",
            details={
                "provider_id": provider.id,
                "model_id": model_id,
                "reasoning_efforts": validated["reasoning_efforts"],
                "hosted_web_search": validated["hosted_web_search"],
                "supports_image_input": validated["supports_image_input"],
                "image_input_mode": validated.get("image_input_mode", "auto"),
                "capability_source": validated["capability_source"],
            },
        )
        self.db.commit()
        invalidate_provider_plan_cache(
            self.workspace_id, provider_id=provider.id
        )
        return {
            "provider_id": provider.id,
            "model_id": model_id,
            "capabilities": validated,
        }

    def update_model_group_capabilities(
        self,
        provider_id: str,
        payload: ProviderModelCapabilityUpdateRequest,
    ) -> dict:
        provider = self.providers.require(provider_id, "provider")
        if provider.provider_type not in _MODEL_MANAGEMENT_PROVIDER_TYPES:
            raise AppError(
                409,
                "provider_has_no_models",
                "Model capabilities can only be configured on a Provider that exposes a model discovery endpoint",
            )
        try:
            raw_payload = payload.model_dump()
            apply_to_all = raw_payload.pop("apply_to_all", False)
            raw_payload.update(capability_source="user_declared", context_window_source="user_declared", context_window_confidence="confirmed")
            validated = validate_model_capability_update(raw_payload)
        except ModelCapabilityError as exc:
            raise AppError(422, "invalid_model_capabilities", str(exc)) from exc
        capabilities = dict(provider.capabilities or {})
        capabilities["model_defaults"] = validated
        # Saving a template turns the global override on unless the workspace
        # has explicitly switched it off.
        capabilities.setdefault("model_defaults_enabled", True)
        if apply_to_all:
            # Apply the explicit bulk edit in place; do not delete snapshots.
            models = dict(capabilities.get("models") or {})
            known_ids = set(models) | set(capabilities.get("discovered_model_ids") or [])
            default_model = str(capabilities.get("default_model") or "").strip()
            if default_model:
                known_ids.add(default_model)
            for model_id in known_ids:
                models[model_id] = {**models.get(model_id, {}), **validated, "capability_source": "user_declared"}
            capabilities["models"] = models
        provider.capabilities = capabilities
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.model_defaults.update",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "provider_id": provider.id,
                "context_window_tokens": validated["context_window_tokens"],
                "context_limit_tokens": validated["context_limit_tokens"],
                "capability_source": validated["capability_source"],
            },
        )
        self.db.commit()
        invalidate_provider_plan_cache(
            self.workspace_id, provider_id=provider.id
        )
        return {
            "provider_id": provider.id,
            "model_id": "*",
            "capabilities": validated,
        }

    def sync_model_catalog_defaults(
        self, provider_id: str, model_ids: list[str], *, manual: bool = True
    ) -> dict:
        """Write official catalog defaults as the per-model snapshot of every model."""

        # SQLite allows a single writer; parallel discovery requests or an
        # embedded scheduler sweep can hold the write lock past the busy
        # timeout. The whole snapshot write (capabilities + audit) is
        # idempotent, so re-run it from a fresh transaction when the commit
        # was interrupted by ``database is locked``.
        return retry_sqlite_locked(
            self.db,
            lambda: self._sync_model_catalog_defaults_impl(provider_id, model_ids, manual=manual),
        )

    def _sync_model_catalog_defaults_impl(
        self, provider_id: str, model_ids: list[str], *, manual: bool = True
    ) -> dict:
        provider = self.providers.require(provider_id, "provider")
        if provider.provider_type not in _MODEL_MANAGEMENT_PROVIDER_TYPES:
            raise AppError(
                409,
                "provider_has_no_models",
                "Model capabilities can only be configured on a Provider that exposes a model discovery endpoint",
            )
        capabilities = dict(provider.capabilities or {})
        hidden_model_ids = {
            str(item).strip()
            for item in capabilities.get("hidden_model_ids") or []
            if str(item).strip()
        }
        # Persist the wire-protocol family so runtime capability merging can
        # gate DashScope-private claims even for models without a snapshot.
        capabilities["protocol_family"] = protocol_family_for(
            provider.provider_type, provider.base_url
        )
        models = dict(capabilities.get("models") or {})
        synced: list[dict] = []
        warnings: list[dict[str, object]] = []
        for raw_id in model_ids:
            model_id = raw_id.strip()
            if not model_id:
                continue
            snapshot = catalog_capability_snapshot(
                model_id,
                provider_type=provider.provider_type,
                dashscope_hosted=(
                    capabilities["protocol_family"] == "dashscope"
                ),
            )
            try:
                validated = validate_model_capability_update(snapshot)
            except ModelCapabilityError as exc:
                warnings.append(
                    {
                        "model_id": model_id,
                        "field": "capabilities",
                        "message": f"能力目录无效，已跳过保存：{exc}",
                    }
                )
                continue
            # Discovery is an initializer. Once a user has edited a model's
            # snapshot, a later probe/discovery must not silently restore the
            # models.dev values over that explicit configuration.
            existing = models.get(model_id)
            from app.providers.thinking_metadata import automatic_thinking_metadata
            validated.update(automatic_thinking_metadata(snapshot, existing))
            if not (
                isinstance(existing, dict)
                and existing.get("capability_source")
                in {"user_declared", "provider_probe", "runtime_observation"}
            ):
                models[model_id] = validated
            if validated.get("context_window_source") == "conservative_default":
                warnings.append(
                    {
                        "model_id": model_id,
                        "field": "context_window_tokens",
                        "message": "供应商未提供有效上下文长度，已采用默认 256K，可在模型设置中调整",
                        "fallback_value": validated["context_window_tokens"],
                        "source": "conservative_default",
                    }
                )
            hidden_model_ids.discard(model_id)
            synced.append(
                {
                    "provider_id": provider.id,
                    "model_id": model_id,
                    "capabilities": models[model_id],
                }
            )
        if not synced:
            raise AppError(
                422, "invalid_model_capabilities", "No valid model ids were provided"
            )
        capabilities["models"] = models
        if manual:
            added = {item["model_id"] for item in synced}
            capabilities["manual_model_ids"] = sorted(set(capabilities.get("manual_model_ids") or []) | added)
            capabilities["retired_model_ids"] = sorted(set(capabilities.get("retired_model_ids") or []) - added)
        capabilities["hidden_model_ids"] = sorted(hidden_model_ids)
        discovered = [
            str(item).strip()
            for item in capabilities.get("discovered_model_ids") or []
            if str(item).strip()
        ]
        known_ids = list(
            dict.fromkeys(
                [*discovered, *(model_id for model_id in models if model_id not in hidden_model_ids)]
            )
        )
        capabilities["discovered_model_ids"] = known_ids
        capabilities["discovered_model_count"] = len(known_ids)
        states = {
            str(key): value is not False
            for key, value in dict(capabilities.get("model_states") or {}).items()
            if str(key) in known_ids
        }
        for model_id in known_ids:
            states.setdefault(model_id, False)
        capabilities["model_states"] = states
        for item in synced:
            item["enabled"] = states.get(item["model_id"], False)
        provider.capabilities = capabilities
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.model_capabilities.sync_catalog",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "provider_id": provider.id,
                "model_count": len(synced),
            },
        )
        self.db.commit()
        invalidate_provider_plan_cache(
            self.workspace_id, provider_id=provider.id
        )
        return {"provider_id": provider.id, "models": synced, "warnings": warnings}

    @staticmethod
    def _model_default_field(provider: ProviderConfig) -> str:
        """Return the capability field that holds a Provider's default model.

        Image / vision / transcription / embedding Providers
        keep their default in a role-specific field instead of ``default_model``
        (which stays a mirror only for vision and embedding).
        """
        provider_type = provider.provider_type
        if provider_type in IMAGE_GENERATION_PROVIDER_TYPES:
            return "default_image_generation_model_id"
        if provider_type in VISION_PROVIDER_TYPES:
            return "default_vision_model_id"
        if provider_type in TRANSCRIPTION_PROVIDER_TYPES:
            return "default_transcription_model_id"
        if provider_type in EMBEDDING_PROVIDER_TYPES:
            return "default_embedding_model_id"
        return "default_model"

    @staticmethod
    def _read_model_default(capabilities: dict, default_field: str) -> str:
        return str(
            capabilities.get(default_field)
            or capabilities.get("default_model")
            or ""
        ).strip()

    @staticmethod
    def _write_model_default(
        capabilities: dict, default_field: str, model_id: str
    ) -> None:
        capabilities[default_field] = model_id
        if default_field in {
            "default_vision_model_id",
            "default_embedding_model_id",
        }:
            capabilities["default_model"] = model_id

    @staticmethod
    def _reconcile_directory(capabilities: dict, discovered: list[str] | dict[str, str]) -> list[str]:
        """Keep local pins separate from a successful, nonempty vendor snapshot."""
        if isinstance(discovered, dict):
            previous_routes = capabilities.get("copilot_endpoints") or {}
            if any(previous_routes.get(key, "chat") != route for key, route in discovered.items()):
                capabilities["connection_revision"] = uuid4().hex
            capabilities["copilot_endpoints"] = discovered
        hidden = set(capabilities.get("hidden_model_ids") or [])
        ids = list(dict.fromkeys(item.strip() for item in discovered if item.strip() and item.strip() not in hidden))
        if not discovered:
            # An empty response is not enough evidence to discard saved overrides.
            return []
        models = dict(capabilities.get("models") or {})
        previous = set(capabilities.get("remote_model_ids") or [])
        pins = set(capabilities.get("manual_model_ids") or [])
        retired = (set(capabilities.get("retired_model_ids") or []) | previous) - set(ids) - pins
        archived = dict(capabilities.get("retired_model_overrides") or {})
        for key in retired:
            saved = models.pop(key, None)
            if saved and saved.get("capability_source") != "official_catalog":
                archived[key] = saved
        for key in ids:
            if key in archived:
                models.setdefault(key, archived.pop(key))
        capabilities.update(models=models, remote_model_ids=ids, retired_model_ids=sorted(retired),
                            retired_model_overrides=archived)
        for field in ("default_model", "default_embedding_model_id", "default_vision_model_id",
                      "default_image_generation_model_id"):
            if capabilities.get(field) in retired:
                capabilities.pop(field)
        return ids

    @staticmethod
    def _known_model_ids(capabilities: dict, discovered: list[str]) -> list[str]:
        """Every model id a workspace may toggle or configure.

        The discovery snapshot is authoritative for what the vendor reported,
        but workspaces also pin models manually through a catalog-defaults sync
        (``capabilities.models`` keys) or a typed default model.  Those must
        stay toggleable even though the vendor never listed them.
        """
        snapshot_keys = [
            str(item).strip()
            for item in (dict(capabilities.get("models") or {}))
            if str(item).strip()
        ]
        default_id = str(capabilities.get("default_model") or "").strip()
        return [
            item
            for item in dict.fromkeys([*discovered, default_id, *snapshot_keys])
            if item
        ]

    @classmethod
    def _merge_discovered_model_states(
        cls, capabilities: dict, model_ids: list[str], *, mark_new_models: bool,
    ) -> tuple[dict[str, bool], list[str]]:
        previous_discovered = [
            str(item).strip() for item in capabilities.get("discovered_model_ids") or [] if str(item).strip()
        ]
        previous_states = {
            str(key).strip(): value is not False
            for key, value in dict(capabilities.get("model_states") or {}).items()
            if str(key).strip()
        }
        previous_models = dict(capabilities.get("models") or {})
        previous_known = set(cls._known_model_ids(capabilities, previous_discovered)) | set(previous_states.keys())
        had_prior_catalog = bool(previous_discovered or previous_states or previous_models)
        known_ids = cls._known_model_ids(capabilities, model_ids)
        known_set = set(known_ids)
        newly_discovered = (
            [model_id for model_id in model_ids if model_id not in previous_known]
            if mark_new_models and had_prior_catalog else []
        )
        states: dict[str, bool] = {}
        for model_id in known_ids:
            if model_id in previous_states:
                states[model_id] = previous_states[model_id]
            elif model_id in previous_known:
                states[model_id] = True
            else:
                states[model_id] = False
        existing_new_ids = [
            str(item).strip() for item in capabilities.get("new_model_ids") or [] if str(item).strip()
        ]
        surviving_new = [
            model_id for model_id in existing_new_ids
            if model_id in known_set and not states.get(model_id, False)
        ]
        new_model_ids = list(dict.fromkeys([*newly_discovered, *surviving_new])) if mark_new_models else surviving_new
        return states, new_model_ids

    @staticmethod
    def _set_new_model_ids(capabilities: dict, new_model_ids: list[str]) -> None:
        cleaned = list(dict.fromkeys(str(item).strip() for item in new_model_ids if str(item).strip()))
        if cleaned:
            capabilities["new_model_ids"] = cleaned
        else:
            capabilities.pop("new_model_ids", None)

    def delete_model(self, provider_id: str, model_id: str) -> dict:
        """Remove a workspace-pinned model from the provider's unified model list."""

        provider = self.providers.require(provider_id, "provider")
        if provider.provider_type not in _MODEL_MANAGEMENT_PROVIDER_TYPES:
            raise AppError(
                409,
                "provider_has_no_models",
                "Models can only be deleted on a Provider that exposes a model discovery endpoint",
            )
        normalized_model_id = model_id.strip()
        if not normalized_model_id:
            raise AppError(422, "invalid_model_id", "A model id is required")
        capabilities = dict(provider.capabilities or {})
        discovered = [
            str(item).strip()
            for item in capabilities.get("discovered_model_ids") or []
            if str(item).strip() and str(item).strip() != normalized_model_id
        ]
        models = dict(capabilities.get("models") or {})
        was_known = (
            normalized_model_id in models
            or normalized_model_id
            in {
                str(item).strip()
                for item in capabilities.get("discovered_model_ids") or []
                if str(item).strip()
            }
        )
        if not was_known:
            raise AppError(404, "provider_model_not_found", "The model is not in this Provider's saved model list")
        models.pop(normalized_model_id, None)
        hidden_model_ids = {
            str(item).strip()
            for item in capabilities.get("hidden_model_ids") or []
            if str(item).strip()
        }
        hidden_model_ids.add(normalized_model_id)
        capabilities["manual_model_ids"] = sorted(set(capabilities.get("manual_model_ids") or []) - hidden_model_ids)
        states = {
            str(key): value is not False
            for key, value in dict(capabilities.get("model_states") or {}).items()
            if str(key).strip() != normalized_model_id
        }
        capabilities["models"] = models
        capabilities["hidden_model_ids"] = sorted(hidden_model_ids)
        capabilities["discovered_model_ids"] = discovered
        capabilities["discovered_model_count"] = len(discovered)
        capabilities["model_states"] = states
        self._set_new_model_ids(
            capabilities,
            [item for item in capabilities.get("new_model_ids") or [] if str(item).strip() != normalized_model_id],
        )
        default_field = self._model_default_field(provider)
        configured_default = self._read_model_default(capabilities, default_field)
        known_ids = self._known_model_ids(capabilities, discovered)
        if configured_default == normalized_model_id:
            next_default = next(
                (item for item in known_ids if states.get(item, False)), ""
            )
            if next_default:
                self._write_model_default(capabilities, default_field, next_default)
            else:
                capabilities.pop(default_field, None)
                if default_field in {
                    "default_vision_model_id",
                    "default_embedding_model_id",
                }:
                    capabilities.pop("default_model", None)
        provider.capabilities = capabilities
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.model.delete",
            resource_type="provider_model",
            resource_id=f"{provider.id}:{normalized_model_id}",
            details={"provider_id": provider.id, "model_id": normalized_model_id},
        )
        self.db.commit()
        invalidate_provider_plan_cache(
            self.workspace_id, provider_id=provider.id
        )
        return {
            "provider_id": provider.id,
            "model_id": normalized_model_id,
            "default_model": self._read_model_default(capabilities, default_field)
            or None,
        }

    def update_model_state(
        self, provider_id: str, model_id: str, enabled: bool
    ) -> dict:
        provider = self.providers.require(provider_id, "provider")
        if provider.provider_type not in _MODEL_MANAGEMENT_PROVIDER_TYPES:
            raise AppError(
                409,
                "provider_has_no_models",
                "Model state can only be configured on a Provider that exposes a model discovery endpoint",
            )
        normalized_model_id = model_id.strip()
        capabilities = dict(provider.capabilities or {})
        discovered = [
            str(item).strip()
            for item in capabilities.get("discovered_model_ids") or []
            if str(item).strip()
        ]
        default_field = self._model_default_field(provider)
        configured_default = self._read_model_default(capabilities, default_field)
        if normalized_model_id not in self._known_model_ids(
            capabilities, discovered
        ):
            raise AppError(
                404,
                "provider_model_not_found",
                "The model is not present in the latest Provider discovery "
                "snapshot or a saved per-model snapshot",
            )
        states = {
            str(key).strip(): value is not False
            for key, value in dict(capabilities.get("model_states") or {}).items()
            if str(key).strip()
        }
        states[normalized_model_id] = enabled
        capabilities["model_states"] = states
        self._set_new_model_ids(
            capabilities,
            [item for item in capabilities.get("new_model_ids") or [] if str(item).strip() != normalized_model_id],
        )
        if enabled and not configured_default:
            self._write_model_default(capabilities, default_field, normalized_model_id)
            configured_default = normalized_model_id
        elif not enabled and configured_default == normalized_model_id:
            next_default = next(
                (
                    item
                    for item in self._known_model_ids(capabilities, discovered)
                    if states.get(item, False)
                ),
                "",
            )
            if next_default:
                self._write_model_default(capabilities, default_field, next_default)
            else:
                capabilities.pop(default_field, None)
                if default_field in {
                    "default_vision_model_id",
                    "default_embedding_model_id",
                }:
                    capabilities.pop("default_model", None)
        provider.capabilities = capabilities
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.model.enable" if enabled else "provider.model.disable",
            resource_type="provider_model",
            resource_id=f"{provider.id}:{normalized_model_id}",
            details={
                "provider_id": provider.id,
                "model_id": normalized_model_id,
                "enabled": enabled,
                "default_model": (
                    capabilities.get(default_field)
                    or capabilities.get("default_model")
                    or None
                ),
            },
        )
        self.db.commit()
        invalidate_provider_plan_cache(
            self.workspace_id, provider_id=provider.id
        )
        return {
            "provider_id": provider.id,
            "model_id": normalized_model_id,
            "enabled": enabled,
            "is_default": (
                capabilities.get(default_field) == normalized_model_id
            ),
        }

    def update_model_states(
        self, provider_id: str, requested_states: dict[str, bool]
    ) -> dict:
        provider = self.providers.require(provider_id, "provider")
        result = self._stage_model_states(provider, requested_states)
        self.db.commit()
        invalidate_provider_plan_cache(self.workspace_id, provider_id=provider.id)
        return result

    def _stage_model_states(self, provider: ProviderConfig, requested_states: dict[str, bool]) -> dict:
        if provider.provider_type not in _MODEL_MANAGEMENT_PROVIDER_TYPES:
            raise AppError(
                409,
                "provider_has_no_models",
                "Model state can only be configured on a Provider that exposes a model discovery endpoint",
            )
        capabilities = dict(provider.capabilities or {})
        discovered = [
            str(item).strip()
            for item in capabilities.get("discovered_model_ids") or []
            if str(item).strip()
        ]
        known_ids = self._known_model_ids(capabilities, discovered)
        unknown = sorted(set(requested_states) - set(known_ids))
        if unknown:
            raise AppError(
                404,
                "provider_model_not_found",
                "One or more models are not present in the latest discovery "
                "snapshot or a saved per-model snapshot",
                {"model_ids": unknown},
            )
        previous_states = {
            str(key).strip(): value is not False
            for key, value in dict(capabilities.get("model_states") or {}).items()
            if str(key).strip()
        }
        states = {
            model_id: bool(
                requested_states.get(
                    model_id, previous_states.get(model_id, False)
                )
            )
            for model_id in known_ids
            if model_id
        }
        capabilities["model_states"] = states
        reviewed_ids = {str(key).strip() for key in requested_states}
        self._set_new_model_ids(
            capabilities,
            [
                item for item in capabilities.get("new_model_ids") or []
                if str(item).strip() in known_ids
                and str(item).strip() not in reviewed_ids
                and not states.get(str(item).strip(), False)
            ],
        )
        default_field = self._model_default_field(provider)
        configured_default = self._read_model_default(capabilities, default_field)
        if not configured_default or not states.get(configured_default, False):
            next_default = next(
                (model_id for model_id in known_ids if states[model_id]), ""
            )
            if next_default:
                self._write_model_default(capabilities, default_field, next_default)
            else:
                capabilities.pop(default_field, None)
                if default_field in {
                    "default_vision_model_id",
                    "default_embedding_model_id",
                }:
                    capabilities.pop("default_model", None)
        provider.capabilities = capabilities
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.model_states.bulk_update",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "provider_id": provider.id,
                "enabled_model_ids": [
                    model_id for model_id, enabled in states.items() if enabled
                ],
                "default_model": (
                    capabilities.get(default_field)
                    or capabilities.get("default_model")
                    or None
                ),
            },
        )
        return {
            "provider_id": provider.id,
            "states": states,
            "default_model": (
                capabilities.get(default_field)
                or capabilities.get("default_model")
                or None
            ),
        }

    def refresh_models(self, provider_id: str) -> dict:
        """Force a fresh discovery snapshot and prune stale model state.

        Stale ``model_states`` entries (models no longer reported) are dropped,
        new models default to enabled, and the role-specific default is moved to
        the first enabled model when the previous default vanished or was
        disabled.  This is the Agent-visible "clear + rediscover" path.
        """
        provider = self.providers.require(provider_id, "provider")
        if provider.provider_type not in _MODEL_MANAGEMENT_PROVIDER_TYPES:
            raise AppError(
                409,
                "provider_has_no_models",
                "This provider does not expose a model discovery endpoint",
            )
        model_ids = self._discover(provider)
        capabilities = dict(provider.capabilities or {})
        previous_states = {
            str(key): value is not False
            for key, value in dict(capabilities.get("model_states") or {}).items()
        }
        model_ids = self._reconcile_directory(capabilities, model_ids)
        known_ids = self._known_model_ids(capabilities, model_ids)
        states, new_model_ids = self._merge_discovered_model_states(
            capabilities, model_ids, mark_new_models=True,
        )
        capabilities["discovered_model_ids"] = list(model_ids)
        capabilities["discovered_model_count"] = len(model_ids)
        capabilities["model_states"] = states
        self._set_new_model_ids(capabilities, new_model_ids)
        default_field = self._model_default_field(provider)
        configured_default = self._read_model_default(capabilities, default_field)
        if (
            not configured_default
            or configured_default not in known_ids
            or states.get(configured_default, False) is False
        ):
            next_default = next(
                (item for item in known_ids if states.get(item, False)), ""
            )
            if next_default:
                self._write_model_default(capabilities, default_field, next_default)
            else:
                capabilities.pop(default_field, None)
                if default_field in {
                    "default_vision_model_id",
                    "default_embedding_model_id",
                }:
                    capabilities.pop("default_model", None)
        provider.capabilities = capabilities
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.models.refresh",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "provider_id": provider.id,
                "discovered_model_count": len(model_ids),
                "removed_stale_models": len(set(previous_states) - set(known_ids)),
                "default_model": (
                    capabilities.get(default_field)
                    or capabilities.get("default_model")
                    or None
                ),
            },
        )
        self.db.commit()
        self.db.refresh(provider)
        invalidate_provider_plan_cache(
            self.workspace_id, provider_id=provider.id
        )
        return {
            "provider_id": provider.id,
            "status": "refreshed",
            "discovered_model_ids": list(model_ids),
            "discovered_model_count": len(model_ids),
            "enabled_model_ids": [
                model_id for model_id in model_ids if states.get(model_id, False)
            ],
            "new_model_ids": new_model_ids,
            "default_model": (
                capabilities.get(default_field)
                or capabilities.get("default_model")
                or None
            ),
        }

    def probe_connectivity(self, provider_id: str) -> dict:
        """Non-destructive connectivity check for one Provider.

        Unlike ``probe()`` this never flips ``enabled``/``status`` and never
        disables same-role peers.  Chat / image / vision Providers are verified
        through model discovery (GET /models — zero-cost); search / fetch /
        memory Providers use their role-specific health probe.
        """
        provider = self.providers.require(provider_id, "provider")
        role = (
            (provider.capabilities or {}).get("provider_role")
            or provider_type_spec(provider.provider_type).role
        )
        details: dict[str, object]
        if provider.provider_type == "local_mock":
            details = {"capability": "development_demo", "remote": False}
            result: dict[str, object] = {
                "provider_id": provider.id,
                "role": "development",
                "status": "healthy_local",
                "zero_cost": True,
                "details": details,
            }
        elif provider.provider_type in {
            *MODEL_PROVIDER_TYPES,
            *IMAGE_GENERATION_PROVIDER_TYPES,
            *IMAGE_SEARCH_PROVIDER_TYPES,
            *VISION_PROVIDER_TYPES,
        }:
            model_ids = self._discover(provider)
            result = {
                "provider_id": provider.id,
                "role": role,
                "status": self._directory_status(provider, model_ids),
                "zero_cost": True,
                "discovered_model_count": len(model_ids),
                "discovered_model_ids": list(model_ids)[:100],
                "details": {
                    "capability": "model_discovery",
                    "discovered_model_count": len(model_ids),
                },
            }
        elif provider.provider_type in SEARCH_PROVIDER_TYPES:
            result = {
                "provider_id": provider.id,
                "role": role,
                "status": "healthy",
                "zero_cost": False,
                "details": self._probe_search(provider),
            }
        elif provider.provider_type in FETCH_PROVIDER_TYPES:
            result = {
                "provider_id": provider.id,
                "role": role,
                "status": "healthy",
                "zero_cost": False,
                "details": self._probe_fetch(provider),
            }
        elif provider.provider_type in MEMORY_PROVIDER_TYPES:
            health = self._mem0_adapter(provider).health()
            result = {
                "provider_id": provider.id,
                "role": role,
                "status": "healthy",
                "zero_cost": False,
                "details": dict(health.details),
            }
        else:
            raise AppError(
                409,
                "provider_probe_not_supported",
                "The provider requires a task-specific probe and cannot be verified by a connectivity check",
            )
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.connectivity.probe",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "role": role,
                "zero_cost": result.get("zero_cost") is True,
                "status": result.get("status"),
            },
        )
        self.db.commit()
        return result

    _DECLARATION_STATUSES = frozenset(
        {"unverified_user_input", "user_confirmed", "verified_by_probe"}
    )

    def update_declaration_status(self, provider_id: str, status: str) -> dict:
        """Confirm or re-flag the Provider's declared capabilities.

        ``user_confirmed`` means the workspace owner reviewed the declared
        role/capabilities; ``verified_by_probe`` records that a live probe
        matched the declaration.
        """
        provider = self.providers.require(provider_id, "provider")
        if status not in self._DECLARATION_STATUSES:
            raise AppError(
                422,
                "invalid_declaration_status",
                "declaration_status must be one of: unverified_user_input, user_confirmed, verified_by_probe",
            )
        capabilities = dict(provider.capabilities or {})
        capabilities["declaration_status"] = status
        provider.capabilities = capabilities
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.declaration.update",
            resource_type="provider",
            resource_id=provider.id,
            details={"declaration_status": status},
        )
        self.db.commit()
        self.db.refresh(provider)
        invalidate_provider_plan_cache(
            self.workspace_id, provider_id=provider.id
        )
        return {"provider_id": provider.id, "declaration_status": status}

    def validate_default_models(
        self,
        provider_id: str | None = None,
        *,
        repair: bool = False,
    ) -> dict:
        """Audit every discovery-capable Provider's default model.

        A default is consistent when it names a model present in the latest
        discovery snapshot and that model is enabled.  ``repair=True`` moves a
        broken default to the first enabled model (no other state changes).
        """
        if provider_id is None:
            providers = [
                item
                for item in self.providers.list()
                if item.provider_type in _MODEL_MANAGEMENT_PROVIDER_TYPES
            ]
        else:
            providers = [self.providers.require(provider_id, "provider")]
        entries: list[dict[str, object]] = []
        repaired_count = 0
        for provider in providers:
            capabilities = dict(provider.capabilities or {})
            discovered = [
                str(item).strip()
                for item in capabilities.get("discovered_model_ids") or []
                if str(item).strip()
            ]
            states = {
                str(key): value is not False
                for key, value in dict(capabilities.get("model_states") or {}).items()
            }
            default_field = self._model_default_field(provider)
            role = str(capabilities.get("provider_role") or "").strip()
            if not role:
                spec = provider_type_spec(provider.provider_type)
                role = spec.role if spec is not None else provider.provider_type
            primary = self._read_model_default(capabilities, default_field)
            issues: list[str] = []
            if not primary:
                issues.append("no_default_configured")
            elif primary not in discovered:
                issues.append("default_not_in_discovery")
            elif states.get(primary, True) is False:
                issues.append("default_model_disabled")
            if default_field in {
                "default_vision_model_id",
                "default_embedding_model_id",
            }:
                alias = str(capabilities.get("default_model") or "").strip()
                if primary and alias and alias != primary:
                    issues.append("alias_mismatch")
            repaired = False
            if repair and issues:
                next_default = next(
                    (model_id for model_id in discovered if states.get(model_id, True)),
                    "",
                )
                if next_default:
                    self._write_model_default(
                        capabilities, default_field, next_default
                    )
                    provider.capabilities = capabilities
                    repaired = True
                    repaired_count += 1
            entries.append(
                {
                    "provider_id": provider.id,
                    "display_name": provider.display_name,
                    "role": role,
                    "default_field": default_field,
                    "default_model": primary,
                    "discovered_model_count": len(discovered),
                    "enabled_model_count": sum(
                        1 for model_id in discovered if states.get(model_id, True)
                    ),
                    "issues": issues,
                    "repaired": repaired,
                }
            )
        if repair and repaired_count:
            self.audit.record(
                actor_id=self.actor_id,
                action="provider.default_models.repaired",
                resource_type="provider",
                resource_id=provider_id or self.workspace_id,
                details={"repaired_count": repaired_count},
            )
            self.db.commit()
            invalidate_provider_plan_cache(
                self.workspace_id, provider_id=provider_id or None
            )
        return {
            "providers": entries,
            "repair_requested": repair,
            "repaired_count": repaired_count,
        }

    def configure_balance_credential(
        self, provider_id: str, secret_label: str
    ) -> dict:
        """Associate an Aliyun AccessKey secret reference with a Provider.

        The label must resolve (purpose ``aliyun_access_key``) to JSON with
        ``access_key_id`` and ``access_key_secret``.  Only the label is stored
        on the Provider; the plaintext never leaves the secret store.
        """
        from app.services.secret_references import SecretReferenceService

        provider = self.providers.require(provider_id, "provider")
        refs = SecretReferenceService(
            self.db, self.workspace_id, self.actor_id, self.settings
        )
        raw = refs.resolve(secret_label, purpose="aliyun_access_key")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise AppError(
                422,
                "invalid_balance_credential",
                "The labelled secret must be JSON containing access_key_id and access_key_secret",
            ) from exc
        if (
            not isinstance(parsed, dict)
            or not parsed.get("access_key_id")
            or not parsed.get("access_key_secret")
        ):
            raise AppError(
                422,
                "invalid_balance_credential",
                "The labelled secret must contain non-empty access_key_id and access_key_secret",
            )
        label = refs.normalize_label(secret_label)
        capabilities = dict(provider.capabilities or {})
        capabilities["balance_access_key_reference"] = label
        provider.capabilities = capabilities
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.balance_credential.configured",
            resource_type="provider",
            resource_id=provider.id,
            details={"reference_label": label},
        )
        self.db.commit()
        self.db.refresh(provider)
        invalidate_provider_plan_cache(
            self.workspace_id, provider_id=provider.id
        )
        return {
            "provider_id": provider.id,
            "balance_credential_configured": True,
            "reference_label": label,
            "secret_masked": True,
        }

    def model_capabilities(self, provider_id: str, model_id: str) -> dict:
        provider = self.providers.require(provider_id, "provider")
        if provider.provider_type not in _MODEL_MANAGEMENT_PROVIDER_TYPES:
            raise AppError(
                409,
                "provider_has_no_models",
                "Model capabilities can only be read from a Provider that exposes a model discovery endpoint",
            )
        capabilities = dict(provider.capabilities or {})
        capabilities["provider_family"] = provider.provider_type
        capabilities["protocol_family"] = protocol_family_for(provider.provider_type, provider.base_url)
        effective = model_capabilities_for_model(capabilities, model_id)
        return {
            "provider_id": provider.id,
            "model_id": model_id,
            "capabilities": effective,
        }

    # Relay stations get configured under any OpenAI/Anthropic-compatible
    # protocol; all of them may implement the one-api billing convention.
    _GATEWAY_BILLING_PROVIDER_TYPES = frozenset(
        {
            "openai_compatible_chat",
            "openai_responses",
            "qwen",
            "deepseek_chat",
            "anthropic_messages",
            "openai_images",
            "openai_compatible_vision",
            "openai_responses_vision",
            "openai_compatible_transcription",
        }
    )

    def _persist_codex_credentials(self, provider_id: str, secret: str) -> None:
        """Store rotated Codex tokens without bumping the rotation lifecycle.

        A refresh is a background housekeeping event, not an operator key
        rotation: the audit trail and the secret version both stay meaningful
        only if automatic rotation is recorded distinctly.
        """

        record = self._active_secret_record(provider_id)
        if record is None:
            return
        try:
            encrypted = encrypt_provider_secret(self.settings, secret)
        except (SecretStoreUnavailable, ValueError) as exc:
            logger.warning(
                "Codex credential refresh for provider %s could not be encrypted, "
                "keeping existing credentials: %s",
                provider_id,
                exc,
                exc_info=True,
            )
            return
        record.ciphertext = encrypted.ciphertext
        record.algorithm = encrypted.algorithm
        record.key_provider = encrypted.key_provider
        record.key_version = encrypted.key_version

    def _codex_usage(self, provider: ProviderConfig, *, transport=None) -> dict:
        secret = self._decrypt_secret(provider.id)
        try:
            credentials, changed = ensure_fresh_codex_credentials(
                parse_codex_credentials(secret), timeout_seconds=5.0, transport=transport
            )
            if changed:
                self._persist_codex_credentials(provider.id, credentials.to_secret())
            usage = fetch_codex_usage(credentials, timeout_seconds=5.0, transport=transport)
        except CodexAuthError as exc:
            raise AppError(
                502,
                "provider_balance_unavailable",
                str(exc),
                {"provider_id": provider.id},
            ) from exc
        balance_infos = []
        if usage.credits_balance and not usage.credits_unlimited:
            balance_infos.append(
                {
                    "currency": "USD",
                    "total_balance": usage.credits_balance,
                    "granted_balance": None,
                    "topped_up_balance": None,
                }
            )
        notices = []
        if usage.plan_type:
            notices.append(f"ChatGPT 计划：{usage.plan_type}")
        if usage.credits_unlimited:
            notices.append("额度类型：不限量")
        notices.append("用量按 ChatGPT 订阅计划结算，不消耗 API 额度。")
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.balance.read",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "provider_type": provider.provider_type,
                "vendor": "codex",
                "is_available": not usage.limit_reached,
            },
        )
        self.db.commit()
        return {
            "provider_id": provider.id,
            "vendor": "codex",
            "vendor_label": "Codex 官方直登",
            "is_available": not usage.limit_reached,
            "balance_infos": balance_infos,
            "usage_windows": [
                {
                    "label": window.label,
                    "used_percent": window.used_percent,
                    "window_minutes": window.window_minutes,
                    "resets_at": window.resets_at,
                }
                for window in usage.windows
            ],
            "notice": "；".join(notices),
            "queried_at": utc_now(),
        }

    def github_copilot_device_login_start(self) -> dict:
        try:
            login = start_copilot_device_login()
        except (CopilotProviderHTTPError, CopilotProviderResponseError, CopilotProviderTimeoutError) as exc:
            raise AppError(502, "github_copilot_login_unavailable", str(exc)) from exc
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.github_copilot.device_login.start",
            resource_type="provider",
            resource_id="github_copilot",
            details={"verification_url": login.verification_url},
        )
        self.db.commit()
        return {"device_auth_id": login.device_auth_id, "user_code": login.user_code, "verification_url": login.verification_url, "interval_seconds": login.interval_seconds}

    def github_copilot_device_login_poll(self, *, device_auth_id: str, user_code: str) -> dict:
        try:
            credentials = poll_copilot_device_login(device_auth_id=device_auth_id, user_code=user_code)
        except (CopilotProviderHTTPError, CopilotProviderResponseError, CopilotProviderTimeoutError) as exc:
            raise AppError(502, "github_copilot_login_unavailable", str(exc)) from exc
        if credentials is None:
            return {"status": "pending", "api_key": None}
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.github_copilot.device_login.complete",
            resource_type="provider",
            resource_id="github_copilot",
            details={},
        )
        self.db.commit()
        return {"status": "authorized", "api_key": credentials.github_token}

    def codex_device_login_start(self) -> dict:
        try:
            login = start_codex_device_login()
        except CodexAuthError as exc:
            raise AppError(502, "codex_login_unavailable", str(exc)) from exc
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.codex.device_login.start",
            resource_type="provider",
            resource_id="codex",
            details={"verification_url": login.verification_url},
        )
        self.db.commit()
        return {
            "device_auth_id": login.device_auth_id,
            "user_code": login.user_code,
            "verification_url": login.verification_url,
            "interval_seconds": login.interval_seconds,
        }

    def codex_device_login_poll(self, *, device_auth_id: str, user_code: str) -> dict:
        try:
            credentials = poll_codex_device_login(
                device_auth_id=device_auth_id,
                user_code=user_code,
            )
        except CodexAuthError as exc:
            raise AppError(502, "codex_login_unavailable", str(exc)) from exc
        if credentials is None:
            return {"status": "pending", "api_key": None, "account_id": None}
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.codex.device_login.complete",
            resource_type="provider",
            resource_id="codex",
            details={"plan_type": credentials.plan_type},
        )
        self.db.commit()
        # The token set is handed back once so the caller can save it as the
        # Provider secret through the normal create/rotate path; it is never
        # persisted by the login endpoints themselves.
        return {
            "status": "authorized",
            "api_key": credentials.to_secret(),
            "account_id": credentials.account_id,
            "plan_type": credentials.plan_type,
        }

    def _dashscope_balance(self, provider: ProviderConfig, *, transport=None) -> dict:
        """Query Aliyun account balance via the BSS RPC using a configured AccessKey.

        DashScope API keys cannot read account balance.  The workspace owner
        injects an Aliyun AccessKey as a secret reference (purpose
        ``aliyun_access_key``) through the trusted UI; only its label is stored
        on the Provider, so the plaintext never enters a transcript or the DB.
        """
        from app.services.secret_references import SecretReferenceService

        capabilities = dict(provider.capabilities or {})
        label = capabilities.get("balance_access_key_reference")
        if not isinstance(label, str) or not label.strip():
            raise AppError(
                409,
                "provider_balance_unsupported",
                official_no_balance_notice(provider.base_url)
                or "DashScope 账户余额需配置阿里云 AccessKey 后查询",
            )
        refs = SecretReferenceService(
            self.db, self.workspace_id, self.actor_id, self.settings
        )
        try:
            raw = refs.resolve(label, purpose="aliyun_access_key")
        except AppError:
            raise AppError(
                409,
                "provider_balance_unsupported",
                "配置的阿里云 AccessKey 标签不可用，请重新注入",
            ) from None
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise AppError(
                409,
                "provider_balance_unsupported",
                "配置的阿里云 AccessKey 标签内容无效",
            ) from exc
        access_key_id = (
            str(parsed.get("access_key_id") or "").strip()
            if isinstance(parsed, dict)
            else ""
        )
        access_key_secret = (
            str(parsed.get("access_key_secret") or "").strip()
            if isinstance(parsed, dict)
            else ""
        )
        if not access_key_id or not access_key_secret:
            raise AppError(
                409,
                "provider_balance_unsupported",
                "配置的阿里云 AccessKey 标签缺少 access_key_id 或 access_key_secret",
            )
        try:
            report = fetch_dashscope_balance(
                access_key_id=access_key_id,
                access_key_secret=access_key_secret,
                timeout_seconds=5.0, transport=transport,
            )
        except ProviderBalanceError as exc:
            raise AppError(
                502,
                "provider_balance_unavailable",
                str(exc),
                {"provider_id": provider.id},
            ) from exc
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.balance.read",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "provider_type": provider.provider_type,
                "vendor": "dashscope",
                "is_available": report.is_available,
            },
        )
        self.db.commit()
        return {
            "provider_id": provider.id,
            "vendor": report.vendor,
            "vendor_label": report.vendor_label,
            "is_available": report.is_available,
            "balance_infos": [
                {
                    "currency": item.currency,
                    "total_balance": item.total_balance,
                    "granted_balance": item.granted_balance,
                    "topped_up_balance": item.topped_up_balance,
                }
                for item in report.infos
            ],
            "notice": report.notice,
            "queried_at": utc_now(),
        }

    def balance(self, provider_id: str) -> dict:
        from app.services.provider_balance_lifecycle import run_balance
        result = run_balance(self, provider_id)
        if result is None:
            raise AppError(409, 'balance_busy', '余额查询状态已变化，请稍后重试')
        return result

    def _balance_unmanaged(self, provider_id: str, *, transport=None) -> dict:
        provider = self.providers.require(provider_id, "provider")
        capabilities = dict(provider.capabilities or {})
        extra_headers = self._sanitize_extra_headers(capabilities.get("extra_headers"))
        default_model = str(capabilities.get("default_model") or "")
        is_deepseek_family = (
            provider.provider_type == "deepseek_chat"
            or capabilities.get("model_family") == "deepseek"
            or capabilities.get("brand_id") == "deepseek"
            or default_model.casefold().startswith("deepseek")
            or "deepseek" in default_model.casefold().split("/")[-1]
            or is_deepseek_chat_configuration(provider.provider_type, provider.base_url)
        )
        if provider.provider_type == "codex_chatgpt":
            return self._codex_usage(provider, transport=transport)
        if not provider.base_url:
            raise AppError(409, "provider_not_configured", "Provider base URL is missing")
        if _is_dashscope_host(provider.base_url):
            return self._dashscope_balance(provider, transport=transport)
        # Balance requests carry the saved key, so each vendor implementation
        # only ever talks to its verified official origin; everything else may
        # at most use the relay-station billing convention against the same
        # host that already receives the key for inference.
        if is_deepseek_family and is_official_deepseek_api_base_url(provider.base_url):
            api_key = self._decrypt_secret(provider.id)
            try:
                is_available, balance_infos = fetch_deepseek_balance(
                    base_url=provider.base_url,
                    api_key=api_key,
                    extra_headers=extra_headers,
                    timeout_seconds=5.0, transport=transport,
                )
            except DeepSeekBalanceError as exc:
                raise AppError(
                    502,
                    "provider_balance_unavailable",
                    "DeepSeek balance could not be retrieved",
                    {"provider_id": provider.id},
                ) from exc
            report = BalanceReport(
                vendor="deepseek",
                vendor_label="DeepSeek",
                is_available=is_available,
                infos=[
                    BalanceInfo(
                        currency=item.currency,
                        total_balance=item.total_balance,
                        granted_balance=item.granted_balance,
                        topped_up_balance=item.topped_up_balance,
                    )
                    for item in balance_infos
                ],
            )
        else:
            vendor = detect_balance_vendor(provider.base_url)
            if vendor is None:
                notice = official_no_balance_notice(provider.base_url)
                if notice:
                    raise AppError(409, "provider_balance_unsupported", notice)
            fetcher = {
                "moonshot": fetch_moonshot_balance,
                "siliconflow": fetch_siliconflow_balance,
                "openrouter": fetch_openrouter_balance,
            }.get(vendor or "")
            if fetcher is None:
                if provider.provider_type in self._GATEWAY_BILLING_PROVIDER_TYPES and (
                    supports_gateway_billing(provider.base_url)
                ):
                    fetcher = fetch_gateway_billing_balance
                else:
                    raise AppError(
                        409,
                        "provider_balance_unsupported",
                        "This Provider does not expose an account-balance endpoint",
                    )
            api_key = self._decrypt_secret(provider.id)
            try:
                report = fetcher(
                    base_url=provider.base_url,
                    api_key=api_key,
                    extra_headers=extra_headers,
                    timeout_seconds=5.0, transport=transport,
                )
            except ProviderBalanceError as exc:
                raise AppError(
                    502,
                    "provider_balance_unavailable",
                    "Account balance could not be retrieved",
                    {"provider_id": provider.id},
                ) from exc
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.balance.read",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "provider_type": provider.provider_type,
                "vendor": report.vendor,
                "is_available": report.is_available,
            },
        )
        self.db.commit()
        return {
            "provider_id": provider.id,
            "vendor": report.vendor,
            "vendor_label": report.vendor_label,
            "is_available": report.is_available,
            "balance_infos": [
                {
                    "currency": item.currency,
                    "total_balance": item.total_balance,
                    "granted_balance": item.granted_balance,
                    "topped_up_balance": item.topped_up_balance,
                }
                for item in report.infos
            ],
            "notice": report.notice,
            "queried_at": utc_now(),
        }

    _BALANCE_QUERY_CAPABILITY_KEY = "balance_query"

    def balance_query_config(self, provider_id: str) -> dict:
        provider = self.providers.require(provider_id, "provider")
        return {
            "provider_id": provider.id,
            "config": self._stored_balance_query_config(provider),
        }

    def update_balance_query_config(
        self,
        provider_id: str,
        config: ProviderBalanceQueryConfig | None,
    ) -> dict:
        provider = self.providers.require(provider_id, "provider")
        capabilities = dict(provider.capabilities or {})
        bucket = dict(capabilities.get(self._BALANCE_QUERY_CAPABILITY_KEY) or {})
        if config is None:
            bucket.pop("config", None)
            bucket.pop("last_result", None)
        else:
            bucket["config"] = config.model_dump()
            bucket.pop("last_result", None)
        from app.services.provider_balance_lifecycle import invalidate
        invalidate(self, provider.id)
        if bucket:
            capabilities[self._BALANCE_QUERY_CAPABILITY_KEY] = bucket
        else:
            capabilities.pop(self._BALANCE_QUERY_CAPABILITY_KEY, None)
        provider.capabilities = capabilities
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.balance_query.configure",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "enabled": bool(config.enabled) if config else False,
                "template_id": config.template_id if config else None,
                "auto_query_interval_minutes": (
                    config.auto_query_interval_minutes if config else None
                ),
            },
        )
        self.db.commit()
        self.db.refresh(provider)
        invalidate_provider_plan_cache(
            self.workspace_id, provider_id=provider.id
        )
        return {
            "provider_id": provider.id,
            "config": self._stored_balance_query_config(provider),
        }

    def execute_balance_query(
        self,
        provider_id: str,
        payload: ProviderBalanceQueryExecuteRequest,
    ) -> dict:
        from app.services.provider_balance_manual import run_custom_balance
        return run_custom_balance(self, provider_id, payload)

    def _execute_balance_query_unmanaged(
        self,
        provider_id: str,
        payload: ProviderBalanceQueryExecuteRequest,
        *,
        transport: httpx.BaseTransport,
    ) -> dict:
        provider = self.providers.require(provider_id, "provider")
        request = payload.request
        needs_base_url = CUSTOM_BALANCE_BASE_URL_PLACEHOLDER in request.url
        if needs_base_url and not provider.base_url:
            raise AppError(409, "provider_not_configured", "Provider base URL is missing")
        referenced_fields = (
            request.url,
            request.body or "",
            *request.headers.values(),
        )
        needs_api_key = any(
            CUSTOM_BALANCE_API_KEY_PLACEHOLDER in item for item in referenced_fields
        )
        api_key = self._optional_secret(provider.id) if needs_api_key else None
        if needs_api_key and api_key is None:
            raise AppError(
                409,
                "provider_secret_unavailable",
                "Provider encrypted secret is missing or revoked",
            )
        config = self._stored_balance_query_config(provider)
        timeout_seconds = (
            payload.timeout_seconds
            or (config.timeout_seconds if config else None)
            or 10.0
        )
        variables = dict(config.variables) if config else {}
        if payload.variables is not None:
            variables.update(payload.variables)
        variables.pop("baseUrl", None)
        variables.pop("apiKey", None)
        try:
            result = execute_custom_balance_request(
                url=request.url,
                method=request.method,
                headers=request.headers,
                body=request.body,
                base_url=provider.base_url or "",
                api_key=api_key or "",
                variables=variables,
                timeout_seconds=timeout_seconds,
                transport=transport,
            )
        except CustomBalanceQueryError as exc:
            raise AppError(
                502,
                "provider_balance_unavailable",
                str(exc),
                {"provider_id": provider.id},
            ) from exc
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.balance.read",
            resource_type="provider",
            resource_id=provider.id,
            details={
                "provider_type": provider.provider_type,
                "vendor": "custom",
                "is_available": bool(result.get("ok")),
            },
        )
        self.db.commit()
        return {
            "provider_id": provider.id,
            **result,
            "queried_at": utc_now(),
        }

    def save_balance_query_result(
        self,
        provider_id: str,
        payload: ProviderBalanceQueryResultRequest,
    ) -> dict:
        provider = self.providers.require(provider_id, "provider")
        from app.services.provider_balance_manual import consume_custom_result
        consume_custom_result(self, provider, payload.query_token)
        capabilities = dict(provider.capabilities or {})
        bucket = dict(capabilities.get(self._BALANCE_QUERY_CAPABILITY_KEY) or {})
        queried_at = utc_now()
        bucket["last_result"] = {
            **payload.model_dump(exclude={"query_token"}),
            "queried_at": queried_at.isoformat(),
        }
        capabilities[self._BALANCE_QUERY_CAPABILITY_KEY] = bucket
        provider.capabilities = capabilities
        self.db.commit()
        self.db.refresh(provider)
        return {
            "provider_id": provider.id,
            **payload.model_dump(),
            "queried_at": queried_at,
        }

    def _stored_balance_query_config(
        self, provider: ProviderConfig
    ) -> ProviderBalanceQueryConfig | None:
        bucket = (provider.capabilities or {}).get(
            self._BALANCE_QUERY_CAPABILITY_KEY
        )
        raw = bucket.get("config") if isinstance(bucket, dict) else None
        if not isinstance(raw, dict):
            return None
        try:
            return ProviderBalanceQueryConfig.model_validate(raw)
        except ValidationError:
            return None

    def delete(self, provider_id: str) -> dict[str, str]:
        provider = self.providers.require(provider_id, "provider")
        self.db.execute(
            delete(ProviderSecret).where(
                ProviderSecret.workspace_id == self.workspace_id,
                ProviderSecret.provider_id == provider.id,
            )
        )
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.delete",
            resource_type="provider",
            resource_id=provider.id,
            details={"display_name": provider.display_name, "provider_type": provider.provider_type},
        )
        self.db.delete(provider)
        self.db.commit()
        invalidate_provider_plan_cache(self.workspace_id, provider_id=provider_id)
        return {"status": "deleted", "resource_id": provider_id}

    def models(self, provider_id: str, *, mark_new_models: bool = True) -> dict:
        # The discovery snapshot write (capabilities + catalog defaults +
        # audit) can collide with parallel writers on the single SQLite
        # write lock. Re-run the idempotent snapshot when the commit was
        # interrupted by ``database is locked`` instead of failing the page.
        return retry_sqlite_locked(
            self.db,
            lambda: self._models_impl(
                provider_id, mark_new_models=mark_new_models
            ),
        )

    def _models_impl(
        self, provider_id: str, *, mark_new_models: bool = True
    ) -> dict:
        provider = self.providers.require(provider_id, "provider")
        if provider.provider_type == "local_mock":
            return {
                "provider_id": provider.id,
                "status": "local_demo",
                "models": [
                    {
                        "id": "deterministic-demo",
                        "roles": ["llm_demo"],
                        "streaming": True,
                        "remote": False,
                    }
                ],
            }
        if provider.provider_type not in _MODEL_MANAGEMENT_PROVIDER_TYPES:
            raise AppError(
                409,
                "provider_has_no_models",
                "This provider does not expose a model discovery endpoint",
            )
        model_ids = self._discover(provider)
        capabilities = dict(provider.capabilities or {})
        model_ids = self._reconcile_directory(capabilities, model_ids)
        known_ids = self._known_model_ids(capabilities, model_ids)
        states, new_model_ids = self._merge_discovered_model_states(
            capabilities, model_ids, mark_new_models=mark_new_models,
        )
        capabilities["discovered_model_ids"] = list(model_ids)
        capabilities["discovered_model_count"] = len(model_ids)
        capabilities["model_states"] = states
        self._set_new_model_ids(capabilities, new_model_ids)
        configured_default = str(
            (
                capabilities.get("default_embedding_model_id")
                or capabilities.get("default_model")
                or ""
            )
            if provider.provider_type in EMBEDDING_PROVIDER_TYPES
            else capabilities.get("default_model") or ""
        ).strip()
        if (
            not configured_default
            or configured_default not in known_ids
            or states.get(configured_default, False) is False
        ):
            configured_default = next(
                (model_id for model_id in known_ids if states.get(model_id, False)), "",
            )
        if provider.provider_type in EMBEDDING_PROVIDER_TYPES:
            capabilities["default_embedding_model_id"] = configured_default
            capabilities["default_model"] = configured_default
        else:
            capabilities["default_model"] = configured_default
        provider.capabilities = capabilities
        self.db.commit()
        invalidate_provider_plan_cache(self.workspace_id, provider_id=provider.id)
        self.db.refresh(provider)
        # Discovery populates the same persistent catalog snapshots as manual
        # additions, so model selection and supplier configuration stay aligned.
        warnings: list[dict[str, object]] = []
        if model_ids:
            sync_result = self.sync_model_catalog_defaults(provider.id, model_ids, manual=False)
            warnings = list(sync_result.get("warnings") or [])
            provider = self.providers.require(provider.id, "provider")
            self.db.refresh(provider)
            capabilities = dict(provider.capabilities or {})
        persisted_states = dict(capabilities.get("model_states") or {})
        persisted_new = [
            str(item).strip()
            for item in capabilities.get("new_model_ids") or []
            if str(item).strip()
        ]
        new_model_set = set(persisted_new)
        model_id_set = set(model_ids)
        ordered_model_ids = [
            *[model_id for model_id in persisted_new if model_id in model_id_set],
            *[model_id for model_id in model_ids if model_id not in new_model_set],
        ]
        return {
            "provider_id": provider.id,
            "status": "discovered_with_warnings" if warnings else "discovered",
            "warnings": warnings,
            "models": [
                {
                    "id": model_id,
                    "roles": (
                        ["image_generation"]
                        if provider.provider_type in IMAGE_GENERATION_PROVIDER_TYPES
                        else ["vision"]
                        if provider.provider_type in VISION_PROVIDER_TYPES
                        else ["transcription"]
                        if provider.provider_type in TRANSCRIPTION_PROVIDER_TYPES
                        else ["embedding"]
                        if provider.provider_type in EMBEDDING_PROVIDER_TYPES
                        else ["image_search"]
                        if provider.provider_type in IMAGE_SEARCH_PROVIDER_TYPES
                        else ["llm"]
                    ),
                    "streaming": (
                        False
                        if provider.provider_type in EMBEDDING_PROVIDER_TYPES
                        else True
                    ),
                    "remote": True,
                    "enabled": persisted_states.get(model_id, False) is True,
                    "is_new": model_id in new_model_set,
                    "capabilities": model_capabilities_for_model(
                        {
                            **capabilities,
                            "provider_family": provider.provider_type,
                            "protocol_family": protocol_family_for(provider.provider_type, provider.base_url),
                        },
                        model_id,
                    ),
                }
                for model_id in ordered_model_ids
            ],
        }

    @staticmethod
    def _deepseek_capabilities(capabilities: dict) -> dict:
        return {
            "reasoning_efforts": list(
                capabilities.get("reasoning_efforts")
                or ["low", "high", "max"]
            ),
            "thinking_mapping": dict(
                capabilities.get("thinking_mapping")
                or {
                    "off": None,
                    "low": "low",
                    "high": "high",
                    "max": "max",
                }
            ),
            "default_thinking_mode": capabilities.get("default_thinking_mode", "off"),
            "reasoning_parameter": capabilities.get(
                "reasoning_parameter", "reasoning_effort"
            ),
            "hosted_web_search": capabilities.get("hosted_web_search", True) is True,
            "supports_image_input": capabilities.get("supports_image_input") is True,
            "default_search_route": capabilities.get("default_search_route", "auto"),
            "capability_source": capabilities.get("capability_source", "official_catalog"),
        }

    @staticmethod
    def _directory_status(provider: ProviderConfig, model_ids: list[str] | dict[str, str]) -> str:
        if not model_ids:
            return "empty"
        states = (provider.capabilities or {}).get("model_states") or {}
        if provider.provider_type in MODEL_PROVIDER_TYPES and not any(states.get(key) for key in model_ids):
            return "unverified"
        return "healthy"

    def probe(self, provider_id: str, *, mark_new_models: bool = True) -> ProviderConfig:
        provider = self.providers.require(provider_id, "provider")
        details: dict[str, object]
        discovered_model_ids: list[str] | dict[str, str] = []
        if provider.provider_type == "local_mock":
            provider.status = "healthy_local"
            details = {"capability": "development_demo", "remote": False}
        elif provider.provider_type in {
            *MODEL_PROVIDER_TYPES,
            *IMAGE_GENERATION_PROVIDER_TYPES,
            *IMAGE_SEARCH_PROVIDER_TYPES,
            *VISION_PROVIDER_TYPES,
        }:
            model_ids = self._discover(provider)
            discovered_model_ids = model_ids
            if not model_ids:
                raise AppError(409, "provider_empty_catalog", "模型目录为空，请确认账号权限或手动添加模型。")
            details = {
                "capability": "model_discovery",
                "discovered_model_count": len(model_ids),
            }
            provider.status = "healthy"
        elif provider.provider_type in SEARCH_PROVIDER_TYPES:
            details = self._probe_search(provider)
            provider.status = "healthy"
        elif provider.provider_type in FETCH_PROVIDER_TYPES:
            details = self._probe_fetch(provider)
            provider.status = "healthy"
        elif provider.provider_type in MEMORY_PROVIDER_TYPES:
            health = self._mem0_adapter(provider).health()
            details = dict(health.details)
            details["capability"] = "memory"
            provider.remote_capability = True
            provider.status = "healthy"
        elif provider.provider_type in EMBEDDING_PROVIDER_TYPES:
            from app.providers.factory import embedding_provider_for_workspace

            try:
                discovered_model_ids = self._discover(provider)
            except AppError:
                discovered_model_ids = []
            caps = dict(provider.capabilities or {})
            probe_model = str(
                caps.get("default_embedding_model_id")
                or caps.get("default_model")
                or (discovered_model_ids[0] if discovered_model_ids else "")
            ).strip()
            if not probe_model:
                raise AppError(
                    422,
                    "embedding_model_required",
                    "请先在高级设置中配置或通过模型发现选择默认 Embedding 模型后再探测连通性",
                )
            previous_enabled = provider.enabled
            if not previous_enabled:
                provider.enabled = True
                self.db.flush()
            try:
                adapter = embedding_provider_for_workspace(
                    self.db,
                    self.workspace_id,
                    self.settings,
                    provider_id=provider.id,
                    model_id=probe_model,
                )
                if adapter is None:
                    raise AppError(
                        422,
                        "embedding_provider_unconfigured",
                        "Embedding Provider 缺少有效的服务地址或密钥",
                    )
                vectors = adapter.embed(["ping"], role="query")
            except AppError:
                if not previous_enabled:
                    provider.enabled = previous_enabled
                raise
            except Exception as exc:
                if not previous_enabled:
                    provider.enabled = previous_enabled
                raise AppError(
                    502,
                    "embedding_probe_failed",
                    f"Embedding 连通性探测失败：{exc}",
                ) from exc
            details = {
                "capability": "embedding",
                "model_id": probe_model,
                "dimensions": len(vectors[0]) if vectors and vectors[0] else 0,
                "discovered_model_count": len(discovered_model_ids),
            }
            provider.status = "healthy"
        else:
            raise AppError(
                409,
                "provider_probe_not_supported",
                "The provider requires a task-specific probe and cannot be marked healthy by model discovery",
            )
        if provider.provider_type != "local_mock":
            provider.remote_capability = True
        capabilities = dict(provider.capabilities or {})
        # Wire-protocol family gates DashScope-private catalogue claims at
        # runtime; persist it on every probe so it stays authoritative.
        capabilities["protocol_family"] = protocol_family_for(
            provider.provider_type, provider.base_url
        )
        if provider.provider_type in {
            *MODEL_PROVIDER_TYPES,
            *IMAGE_GENERATION_PROVIDER_TYPES,
            *VISION_PROVIDER_TYPES,
        }:
            discovered_model_ids = self._reconcile_directory(capabilities, discovered_model_ids)
            states, new_model_ids = self._merge_discovered_model_states(
                capabilities, discovered_model_ids, mark_new_models=mark_new_models,
            )
            capabilities["discovered_model_count"] = details["discovered_model_count"]
            capabilities["discovered_model_ids"] = discovered_model_ids
            capabilities["model_states"] = states
            self._set_new_model_ids(capabilities, new_model_ids)
        if provider.provider_type in MODEL_PROVIDER_TYPES:
            states = dict(capabilities.get("model_states") or {})
            configured_default = str(capabilities.get("default_model") or "").strip()
            if not configured_default or states.get(configured_default, False) is False:
                capabilities["default_model"] = next(
                    (
                        model_id
                        for model_id in self._known_model_ids(
                            capabilities, discovered_model_ids
                        )
                        if states.get(model_id, False)
                    ),
                    "",
                )
        if provider.provider_type in MODEL_PROVIDER_TYPES and not capabilities.get("default_model"):
            provider.status = "enabled_unverified"
        capabilities["last_probe_result"] = provider.status
        capabilities["last_probe_details"] = details
        capabilities["remote_calls_enabled"] = provider.provider_type != "local_mock"
        if provider.provider_type in MEMORY_PROVIDER_TYPES:
            capabilities["api_family"] = "mem0_platform_v3"
        provider.capabilities = capabilities
        was_enabled = provider.enabled
        provider.enabled = True
        if provider.provider_type != "local_mock":
            provider.remote_capability = True
        if provider.provider_type in {
            *IMAGE_GENERATION_PROVIDER_TYPES,
            *VISION_PROVIDER_TYPES,
            *MEMORY_PROVIDER_TYPES,
            *TRANSCRIPTION_PROVIDER_TYPES,
        }:
            peer_types = (
                IMAGE_GENERATION_PROVIDER_TYPES
                if provider.provider_type in IMAGE_GENERATION_PROVIDER_TYPES
                else VISION_PROVIDER_TYPES
                if provider.provider_type in VISION_PROVIDER_TYPES
                else MEMORY_PROVIDER_TYPES
                if provider.provider_type in MEMORY_PROVIDER_TYPES
                else TRANSCRIPTION_PROVIDER_TYPES
            )
            for current in self.providers.list():
                if current.id == provider.id or current.provider_type not in peer_types:
                    continue
                current.enabled = False
                current.remote_capability = False
                current_capabilities = dict(current.capabilities or {})
                current_capabilities["remote_calls_enabled"] = False
                current.capabilities = current_capabilities
                current.status = "disabled"
        if provider.provider_type in MEMORY_PROVIDER_TYPES and not was_enabled:
            self._bump_memory_provider_epoch()
        self.audit.record(
            actor_id=self.actor_id,
            action="provider.probe",
            resource_type="provider",
            resource_id=provider.id,
            details={"status": provider.status, "probe": details},
        )
        self.db.commit()
        invalidate_provider_plan_cache(self.workspace_id)
        self.db.refresh(provider)
        if discovered_model_ids:
            self.sync_model_catalog_defaults(provider.id, discovered_model_ids, manual=False)
            provider = self.providers.require(provider.id, "provider")
            self.db.refresh(provider)
        return provider

    def _probe_after_configuration(self, provider_id: str) -> None:
        """Probe a newly stored credential and auto-enable only on real health."""

        try:
            self.probe(provider_id, mark_new_models=False)
        except AppError as exc:
            self.db.rollback()
            provider = self.providers.require(provider_id, "provider")
            capabilities = dict(provider.capabilities or {})
            capabilities["last_probe_result"] = "failed"
            capabilities["last_probe_details"] = {
                "error_code": exc.code,
                "status_code": exc.status_code,
            }
            capabilities["remote_calls_enabled"] = False
            provider.capabilities = capabilities
            provider.enabled = False
            provider.remote_capability = False
            provider.status = "probe_failed"
            self.audit.record(
                actor_id=self.actor_id,
                action="provider.probe.failed",
                resource_type="provider",
                resource_id=provider.id,
                details={
                    "error_code": exc.code,
                    "status_code": exc.status_code,
                    "auto_probe": True,
                },
            )
            self.db.commit()
            invalidate_provider_plan_cache(self.workspace_id, provider_id=provider_id)

    def _probe_search(self, provider: ProviderConfig) -> dict[str, object]:
        if not provider.base_url:
            raise AppError(409, "provider_not_configured", "Provider base URL is missing")
        try:
            if provider.provider_type == "searxng":
                adapter = SearXNGSearchProvider(
                    provider_id=provider.id,
                    base_url=provider.base_url,
                    api_key=self._optional_secret(provider.id),
                    allow_private_bridge_urls=self.settings.allow_private_bridge_urls,
                )
            elif provider.provider_type == "anysearch":
                adapter = AnySearchSearchProvider(
                    provider_id=provider.id,
                    base_url=provider.base_url,
                    api_key=self._decrypt_secret(provider.id),
                )
            else:
                adapter = CloudSearchProvider(
                    provider_id=provider.id,
                    provider_type=provider.provider_type,
                    base_url=provider.base_url,
                    api_key=self._decrypt_secret(provider.id),
                    allow_private_bridge_urls=self.settings.allow_private_bridge_urls,
                )
            return adapter.probe()
        except ValueError as exc:
            raise AppError(409, "provider_not_configured", str(exc)) from exc
        except FetchProviderError as exc:
            raise AppError(502, "provider_probe_failed", str(exc)) from exc
        except SearchProviderTimeout as exc:
            raise AppError(504, "provider_probe_timeout", "Search Provider probe timed out") from exc
        except SearchProviderResponseError as exc:
            raise AppError(
                502, "provider_probe_invalid_response", "Search Provider probe returned an invalid response"
            ) from exc
        except SearchProviderError as exc:
            raise AppError(502, "provider_probe_failed", str(exc)) from exc

    def _probe_fetch(self, provider: ProviderConfig) -> dict[str, object]:
        if not provider.base_url:
            raise AppError(409, "provider_not_configured", "Provider base URL is missing")
        try:
            if provider.provider_type == "crawl4ai_http":
                adapter = Crawl4AIHTTPFetchProvider(
                    provider_id=provider.id,
                    base_url=provider.base_url,
                    api_key=self._optional_secret(provider.id),
                    allow_private_bridge_urls=self.settings.allow_private_bridge_urls,
                )
            else:
                adapter = FirecrawlFetchProvider(
                    provider_id=provider.id,
                    base_url=provider.base_url,
                    api_key=self._decrypt_secret(provider.id),
                    allow_private_bridge_urls=self.settings.allow_private_bridge_urls,
                )
            return adapter.probe()
        except FetchProviderTimeout as exc:
            raise AppError(504, "provider_probe_timeout", "Fetch Provider probe timed out") from exc
        except FetchProviderError as exc:
            raise AppError(502, "provider_probe_failed", str(exc)) from exc


    def _discover(self, provider: ProviderConfig) -> list[str] | dict[str, str]:
        if provider.provider_type == "codex_chatgpt":
            try:
                credentials, changed = ensure_fresh_codex_credentials(
                    parse_codex_credentials(self._decrypt_secret(provider.id))
                )
                if changed:
                    self._persist_codex_credentials(provider.id, credentials.to_secret())
                    self.db.commit()
                    invalidate_provider_plan_cache(self.workspace_id, provider_id=provider.id)
                return discover_codex_models(credentials)
            except CodexAuthError as exc:
                raise AppError(502, "provider_discovery_failed", str(exc)) from exc
        if not provider.base_url:
            raise AppError(409, "provider_not_configured", "Provider base URL is missing")
        extra_headers = self._sanitize_extra_headers(
            (provider.capabilities or {}).get("extra_headers")
        )
        try:
            # Host Service Resolver: rewrite loopback base URLs per the
            # host-access strategy (bridge / trusted-desktop direct) for EVERY
            # provider type; non-loopback URLs pass through unchanged. Bridge
            # mode additionally carries the bearer token on loopback probes.
            from app.providers.host_service_resolver import (
                HOST_BRIDGE_TOKEN_HEADER,
                is_loopback_url,
                read_bridge_token,
                resolve_host_service_url,
            )

            probe_headers = dict(extra_headers or {})
            resolved_base_url = resolve_host_service_url(
                provider_type=provider.provider_type,
                base_url=provider.base_url,
                host_bridge_url=self.settings.effective_host_bridge_url,
                deployment_profile=self.settings.deployment_profile,
                host_access_mode=self.settings.effective_host_access_mode,
            )
            if self.settings.effective_host_bridge_url and is_loopback_url(provider.base_url):
                bridge_token = read_bridge_token(self.settings.host_bridge_token_file)
                if bridge_token:
                    probe_headers[HOST_BRIDGE_TOKEN_HEADER] = bridge_token
            if provider.provider_type in {"ollama", "ollama_embedding"}:
                from app.providers.remote.ollama import discover_ollama_models

                return discover_ollama_models(
                    base_url=resolved_base_url,
                    api_key=self._optional_secret(provider.id),
                    extra_headers=probe_headers,
                )
            if provider.provider_type == "ollama_cloud":
                from app.providers.remote.ollama import discover_ollama_cloud_models

                return discover_ollama_cloud_models(
                    base_url=provider.base_url,
                    api_key=self._optional_secret(provider.id) or "",
                    extra_headers=extra_headers,
                )
            api_key = self._decrypt_secret(provider.id)
            if provider.provider_type == "github_copilot":
                return discover_copilot_catalog(
                    github_token=api_key,
                    extra_headers=extra_headers,
                )
            if provider.provider_type == "anthropic_messages":
                from app.providers.remote.anthropic import discover_anthropic_models

                return discover_anthropic_models(
                    base_url=resolved_base_url,
                    api_key=api_key,
                    extra_headers=probe_headers,
                )
            return discover_remote_models(
                base_url=resolved_base_url,
                api_key=api_key,
                extra_headers=probe_headers,
            )
        except ProviderInvalidUrlError as exc:
            # User-facing configuration mistakes (missing http(s):// protocol,
            # unusable hosts) must surface as a clear 4xx instead of a 500.
            # Kept first: copilot.py re-exports the same ProviderHTTPError
            # classes, so the Copilot* aliases below would otherwise match.
            raise AppError(422, "provider_base_url_invalid", str(exc)) from exc
        except CopilotProviderTimeoutError as exc:
            raise AppError(504, "provider_timeout", "Provider model discovery timed out") from exc
        except CopilotProviderResponseError as exc:
            raise AppError(502, "provider_invalid_response", str(exc)) from exc
        except CopilotProviderHTTPError as exc:
            raise AppError(502, "provider_http_error", str(exc)) from exc
        except ProviderTimeoutError as exc:
            raise AppError(504, "provider_timeout", "Provider model discovery timed out") from exc
        except ProviderResponseError as exc:
            raise AppError(502, "provider_invalid_response", str(exc)) from exc
        except ProviderHTTPError as exc:
            raise AppError(502, "provider_http_error", str(exc)) from exc

    @staticmethod
    def _sanitize_extra_headers(raw: object) -> dict[str, str]:
        if raw is None:
            return {}
        if not isinstance(raw, dict):
            raise AppError(
                422,
                "invalid_extra_headers",
                "extra_headers must be an object of string header names to string values",
            )
        headers: dict[str, str] = {}
        for key, value in raw.items():
            name = str(key).strip()
            text = str(value).strip() if value is not None else ""
            if not name:
                continue
            if len(name) > 128 or len(text) > 2_048:
                raise AppError(
                    422,
                    "invalid_extra_headers",
                    "extra_headers names/values exceed the allowed length",
                )
            if name.casefold() in {
                "authorization",
                "x-api-key",
                "api-key",
                "proxy-authorization",
                "cookie",
                "set-cookie",
                "host",
                "content-length",
            }:
                # Credentials and hop-by-hop headers always come from the Secret
                # Store / transport layer, never from user-supplied custom headers.
                continue
            if not text:
                continue
            headers[name] = text
        if len(headers) > 32:
            raise AppError(
                422,
                "invalid_extra_headers",
                "At most 32 custom request headers are allowed",
            )
        return headers

    def _mem0_adapter(self, provider: ProviderConfig) -> Mem0PlatformAdapter:
        if not provider.base_url:
            raise AppError(
                409,
                "provider_not_configured",
                "Mem0 Platform base URL is missing",
            )
        workspace = self.db.get(Workspace, self.workspace_id)
        if workspace is None:
            raise AppError(404, "workspace_not_found", "Workspace does not exist")
        api_key = self._decrypt_secret(provider.id)
        try:
            identity_key = secret_store_from_settings(self.settings).identity_key(create=True)
        except SecretStoreUnavailable as exc:
            raise AppError(
                503, "secret_store_unavailable", "The secret store identity key is unavailable"
            ) from exc
        return Mem0PlatformAdapter(
            provider_id=provider.id,
            base_url=provider.base_url,
            api_key=api_key,
            workspace_entity=mem0_entity_id(
                tenant_id=workspace.tenant_id,
                user_id=self.actor_id,
                workspace_id=workspace.id,
                secret=identity_key,
            ),
        )

    def _secret_record(self, provider_id: str) -> ProviderSecret | None:
        return self.db.scalar(
            select(ProviderSecret).where(
                ProviderSecret.workspace_id == self.workspace_id,
                ProviderSecret.provider_id == provider_id,
            )
        )

    def _active_secret_record(self, provider_id: str) -> ProviderSecret | None:
        record = self._secret_record(provider_id)
        if record is None or record.revoked_at is not None or not record.ciphertext:
            return None
        return record

    def _decrypt_secret(self, provider_id: str) -> str:
        record = self._active_secret_record(provider_id)
        if record is None:
            raise AppError(
                409,
                "provider_secret_unavailable",
                "Provider encrypted secret is missing or revoked",
            )
        try:
            return decrypt_provider_secret(self.settings, record)
        except ProviderSecretUnavailable as exc:
            raise AppError(
                503,
                "provider_secret_unavailable",
                "Provider encrypted secret cannot be opened by the configured secret store",
            ) from exc

    def _optional_secret(self, provider_id: str) -> str | None:
        return (
            self._decrypt_secret(provider_id)
            if self._active_secret_record(provider_id) is not None
            else None
        )

    @staticmethod
    def _secret_lifecycle(provider: ProviderConfig, record: ProviderSecret) -> dict:
        return {
            "provider_id": provider.id,
            "api_key_masked": provider.api_key_masked,
            "status": provider.status,
            "secret_version": record.secret_version,
            "key_version": record.key_version,
            "rotated_at": record.rotated_at,
            "revoked_at": record.revoked_at,
        }

    def _bump_memory_provider_epoch(self) -> None:
        setting = self.db.scalar(
            select(WorkspaceSetting).where(
                WorkspaceSetting.workspace_id == self.workspace_id,
                WorkspaceSetting.key == "memory.provider_epoch",
            )
        )
        try:
            current = int(setting.value) if setting is not None else 1
        except (TypeError, ValueError):
            current = 1
        if setting is None:
            self.db.add(
                WorkspaceSetting(
                    workspace_id=self.workspace_id,
                    key="memory.provider_epoch",
                    value=current + 1,
                )
            )
        else:
            setting.value = current + 1


def _usage_accounting(events: list[UsageEvent]) -> dict:
    from app.core.money import sum_amounts

    reads, writes, invalid = [], [], 0
    amounts: dict[str, list[str]] = {}
    reported = []
    itemized = 0
    for event in events:
        units = event.usage_units or {}
        if event.cost_status == "provider_reported":
            reported.append(event.cost_amount)
        parts = (event.pricing_snapshot or {}).get("cost_components")
        if event.cost_status == "priced" and isinstance(parts, dict):
            itemized += 1
            for name, price in parts.items():
                kind = name.split(":", 1)[0]
                amounts.setdefault(kind, []).append(price)
        if event.cost_status in {"non_billable", "legacy_unknown"}:
            continue
        read, written = event.cached_input_tokens, event.cache_creation_input_tokens
        if (units.get("cache_status") == "invalid" or min(read, written) < 0
                or read + written > event.input_tokens
                or units.get("uncached_input_tokens", event.input_tokens - read - written) != event.input_tokens - read - written):
            invalid += 1
            continue
        if event.input_tokens <= 0:
            continue
        if (units.get("cache_status") != "not_reported"
                and type(units.get("cached_input_tokens")) is int and units["cached_input_tokens"] == read):
            reads.append(event)
        if type(units.get("cache_creation_input_tokens")) is int and units["cache_creation_input_tokens"] == written:
            writes.append(written)
    return dict(
        cache_reported_requests=len(reads), cache_hit_requests=sum(e.cached_input_tokens > 0 for e in reads),
        cache_input_tokens=sum(e.input_tokens for e in reads), cache_read_tokens=sum(e.cached_input_tokens for e in reads),
        cache_write_tokens=sum(writes), cache_write_reports=len(writes), cache_invalid_requests=invalid,
        cost_components={key: sum_amounts(values) for key, values in amounts.items()}, component_requests=itemized,
        provider_reported_amount=sum_amounts(reported), provider_reported_requests=len(reported),
    )


class UsageService:
    def __init__(self, db: Session, workspace_id: str) -> None:
        self.db, self.workspace_id = db, workspace_id
        self.usage = UsageRepository(db, workspace_id)

    def events(self, *, currency: str | None = "USD", provider_id: str | None = None,
               model_id: str | None = None, feature: str | None = None,
               start_at: datetime | None = None, end_at: datetime | None = None,
               archived: str = "exclude", offset: int = 0, limit: int = 500,
               unknown_currency: bool = False, unpriced_only: bool = False) -> list[UsageEvent]:
        statement = self._filtered_query(currency=None if unknown_currency else currency,
            provider_id=provider_id, model_id=model_id, feature=feature, start_at=start_at, end_at=end_at)
        statement = statement.where(UsageEvent.record_stage == "settled")
        if unpriced_only and not unknown_currency:
            statement = statement.where(UsageEvent.cost_amount.is_(None), UsageEvent.cost_status != "non_billable")
        if archived == "exclude":
            statement = statement.where(UsageEvent.archived_at.is_(None))
        elif archived == "only":
            statement = statement.where(UsageEvent.archived_at.is_not(None))
        return list(self.db.scalars(statement.order_by(UsageEvent.created_at.desc(), UsageEvent.id)
            .offset(max(0, offset)).limit(min(max(1, limit), 2000))).all())

    def resolve_provider_names(self, provider_ids: set[str]) -> dict[str, str]:
        targets = {pid for pid in provider_ids if pid and pid != "*"}
        if not targets:
            return {}
        names: dict[str, str] = {}
        if "local_mock" in targets:
            names["local_mock"] = "本地模拟服务"
        remaining = targets - set(names)
        if remaining:
            for provider_id, display_name in self.db.execute(
                select(ProviderConfig.id, ProviderConfig.display_name).where(
                    ProviderConfig.workspace_id == self.workspace_id,
                    ProviderConfig.id.in_(remaining),
                )
            ):
                if display_name:
                    names[provider_id] = display_name
        missing = targets - set(names)
        if missing:
            for audit in self.db.scalars(
                select(AuditEvent)
                .where(
                    AuditEvent.workspace_id == self.workspace_id,
                    AuditEvent.resource_type == "provider",
                    AuditEvent.resource_id.in_(missing),
                    AuditEvent.action == "provider.delete",
                )
                .order_by(AuditEvent.created_at.desc())
            ).all():
                if audit.resource_id in names:
                    continue
                display_name = (audit.details or {}).get("display_name")
                if isinstance(display_name, str) and display_name.strip():
                    names[audit.resource_id] = display_name.strip()
        return names

    def summary(self, *, currency: str = "USD", provider_id: str | None = None,
                model_id: str | None = None, feature: str | None = None,
                start_at: datetime | None = None, end_at: datetime | None = None) -> UsageSummary:
        from app.core.money import currency_code, sum_amounts
        currency = currency_code(currency)
        args = dict(provider_id=provider_id, model_id=model_id, feature=feature, start_at=start_at, end_at=end_at)
        records = list(self.db.scalars(self._filtered_query(currency=currency, **args)
            .where(UsageEvent.record_stage != "released")).all())
        events = [event for event in records if event.record_stage == "settled"]
        tokens = {name: sum(getattr(event, name) for event in events) for name in (
            "input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_tokens", "total_tokens")}
        unknown = self.db.scalar(self._filtered_query(currency=None, **args)
            .where(UsageEvent.record_stage == "settled", UsageEvent.cost_status != "non_billable")
            .with_only_columns(func.count(UsageEvent.id)))
        breakdown = {}
        for dimension in ("provider_id", "model_id", "feature", "day"):
            groups = {}
            for event in events:
                label = event.created_at.date().isoformat() if dimension == "day" else getattr(event, dimension)
                groups.setdefault(label, []).append(event)
            breakdown[dimension] = [dict(label=label, cost_amount=sum_amounts(event.cost_amount for event in members),
                attempts=len(members), total_tokens=sum(event.total_tokens for event in members),
                unknown_events=sum(event.cost_amount is None for event in members)) for label, members in sorted(groups.items())]
        provider_names = self.resolve_provider_names({event.provider_id for event in records if event.provider_id})
        return UsageSummary(workspace_id=self.workspace_id, currency=currency, **tokens, **_usage_accounting(events), attempts=len(events),
            cost_amount=sum_amounts(event.cost_amount for event in events),
            reserved_amount=sum_amounts(event.reserved_amount for event in records),
            unpriced_events=sum(event.cost_amount is None for event in events), unknown_currency_events=unknown,
            remote_usage_recorded=any(event.cost_status != "non_billable" for event in events), breakdown=breakdown,
            provider_names=provider_names)

    def clear_events(self, *, actor_id: str, currency: str, provider_id: str | None = None,
                     model_id: str | None = None, feature: str | None = None,
                     start_at: datetime | None = None, end_at: datetime | None = None) -> dict[str, int]:
        statement = self._filtered_query(currency=currency, provider_id=provider_id, model_id=model_id,
                                         feature=feature, start_at=start_at, end_at=end_at)
        records = self.db.scalars(statement.where(UsageEvent.record_stage == "settled", UsageEvent.archived_at.is_(None))).all()
        for event in records:
            event.archived_at = utc_now()
        AuditRepository(self.db, self.workspace_id).record(actor_id=actor_id, action="usage.events.archived",
            resource_type="usage_event", resource_id=self.workspace_id, details={"currency": currency, "archived_count": len(records)})
        self.db.commit()
        return {"archived_count": len(records)}

    def _filtered_query(self, *, currency: str | None, provider_id: str | None = None,
                        model_id: str | None = None, feature: str | None = None,
                        start_at: datetime | None = None, end_at: datetime | None = None):
        from app.core.money import currency_code
        from app.services.billing import BillingService
        if start_at and end_at and BillingService._as_utc(start_at) >= BillingService._as_utc(end_at):
            raise AppError(422, "invalid_usage_period", "Period start must precede its exclusive end")
        statement = self.usage.query().where(UsageEvent.currency == currency_code(currency) if currency else UsageEvent.currency.is_(None))
        for name, value in (("provider_id", provider_id), ("model_id", model_id), ("feature", feature)):
            if value:
                statement = statement.where(getattr(UsageEvent, name) == value)
        if start_at:
            statement = statement.where(UsageEvent.created_at >= BillingService._as_utc(start_at))
        if end_at:
            statement = statement.where(UsageEvent.created_at < BillingService._as_utc(end_at))
        return statement


class PluginService:
    def __init__(self, db: Session, workspace_id: str, actor_id: str) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.plugins = PluginRepository(db, workspace_id)
        self.audit = AuditRepository(db, workspace_id)

    def list(self) -> list[PluginRecord]:
        # Subapps use PluginRecord only as the FK owner of their manifest.
        # They are conversation artifacts, not user-installed extensions.
        return list(self.db.scalars(self.plugins.query().where(PluginRecord.plugin_type != "agent_subapp")))

    def toggle(self, plugin_id: str, payload: PluginToggleRequest) -> PluginRecord:
        plugin = self.plugins.require(plugin_id, "plugin")
        next_status = "enabled" if payload.enabled else "disabled"
        if payload.enabled and plugin.plugin_type == "trusted_component":
            # Imported components must retain an authorization matching the exact
            # immutable manifest and permission fingerprint. The local import
            # keeps the generic plugin registry independent of component schemas.
            from app.services.components import ComponentService

            next_status = ComponentService(
                self.db,
                self.workspace_id,
                self.actor_id,
            ).assert_can_enable(plugin)
        plugin.enabled = payload.enabled
        plugin.status = next_status
        self.audit.record(
            actor_id=self.actor_id,
            action="plugin.enable" if payload.enabled else "plugin.disable",
            resource_type="plugin",
            resource_id=plugin.id,
            details={"permissions": plugin.permissions, "status": plugin.status},
        )
        self.db.commit()
        self.db.refresh(plugin)
        return plugin


class MigrationService:
    def __init__(self, db: Session, workspace_id: str, actor_id: str) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.jobs = MigrationRepository(db, workspace_id)
        self.audit = AuditRepository(db, workspace_id)

    def list(self) -> list[MigrationJob]:
        return list(self.jobs.list())

    def preflight(self, payload: MigrationPreflightRequest) -> MigrationJob:
        if payload.resource_kind == "database" or payload.source_kind not in {"local", "local_files"}:
            raise AppError(409, "online_database_migration_required", "旧数据库迁移入口已禁用，请使用系统管理员在线迁移")
        checks = [
            {"key": "source_readable", "status": "passed" if payload.source_kind == "sqlite" else "not_checked"},
            {"key": "target_adapter", "status": "missing" if payload.target_kind != "sqlite" else "passed"},
            {"key": "maintenance_window", "status": "required"},
            {"key": "dual_write", "status": "forbidden"},
        ]
        ready = all(item["status"] == "passed" for item in checks)
        job = self.jobs.add(
            MigrationJob(
                workspace_id=self.workspace_id,
                source_kind=payload.source_kind,
                target_kind=payload.target_kind,
                status="cutover_ready" if ready else "preflight_blocked",
                report={"checks": checks, "ready": ready, "data_copied": False},
            )
        )
        self.audit.record(
            actor_id=self.actor_id,
            action="migration.preflight",
            resource_type="migration_job",
            resource_id=job.id,
            outcome="success" if ready else "blocked",
        )
        self.db.commit()
        self.db.refresh(job)
        return job

    def start(self, job_id: str) -> None:
        job = self.jobs.require(job_id, "migration job")
        if job.source_kind not in {"local", "local_files"}:
            raise AppError(409, "online_database_migration_required", "旧数据库迁移入口已禁用")
        if job.status != "cutover_ready":
            raise AppError(409, "migration_not_ready", "Preflight is not ready; no data was copied")
        raise AppError(
            501,
            "migration_executor_not_configured",
            "This MVP exposes truthful preflight state but has no target migration executor",
        )


class AuditService:
    def __init__(self, db: Session, workspace_id: str, actor_id: str | None = None) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id or "system"
        self.audit = AuditRepository(db, workspace_id)

    def list(self, action: str | None = None) -> list[AuditEvent]:
        statement = select(AuditEvent).where(AuditEvent.workspace_id == self.workspace_id)
        if action:
            statement = statement.where(AuditEvent.action == action)
        return list(self.db.scalars(statement.order_by(AuditEvent.created_at.desc()).limit(200)).all())

    def delete(self, event_id: str) -> dict[str, str | None]:
        event = self.db.scalar(
            select(AuditEvent).where(
                AuditEvent.workspace_id == self.workspace_id,
                AuditEvent.id == event_id,
            )
        )
        if event is None:
            raise AppError(404, "not_found", "Audit event not found in this workspace")
        # Snapshot metadata before delete so the purge event stays useful without
        # re-storing the original details payload.
        snapshot = {
            "id": event.id,
            "action": event.action,
            "resource_type": event.resource_type,
            "resource_id": event.resource_id,
            "outcome": event.outcome,
            "deleted_created_at": event.created_at.isoformat() if event.created_at else None,
        }
        self.db.delete(event)
        self.db.flush()
        self.audit.record(
            actor_id=self.actor_id,
            action="audit.event_deleted",
            resource_type="audit_event",
            resource_id=event_id,
            details={
                "deleted_action": snapshot["action"],
                "deleted_resource_type": snapshot["resource_type"],
                "deleted_resource_id": snapshot["resource_id"],
                "deleted_outcome": snapshot["outcome"],
                "deleted_created_at": snapshot["deleted_created_at"],
            },
        )
        self.db.commit()
        return snapshot

    def delete_many(self, event_ids: list[str]) -> dict[str, int | list[str]]:
        unique_ids = list(dict.fromkeys(event_id for event_id in event_ids if event_id))
        if not unique_ids:
            raise AppError(422, "invalid_request", "At least one audit event id is required")
        if len(unique_ids) > 100:
            raise AppError(422, "invalid_request", "Cannot delete more than 100 audit events at once")
        events = list(
            self.db.scalars(
                select(AuditEvent).where(
                    AuditEvent.workspace_id == self.workspace_id,
                    AuditEvent.id.in_(unique_ids),
                )
            ).all()
        )
        found_ids = {event.id for event in events}
        missing = [event_id for event_id in unique_ids if event_id not in found_ids]
        if missing:
            raise AppError(
                404,
                "not_found",
                "One or more audit events were not found in this workspace",
                {"missing_ids": missing},
            )
        deleted_summaries = [
            {
                "id": event.id,
                "action": event.action,
                "resource_type": event.resource_type,
                "resource_id": event.resource_id,
                "outcome": event.outcome,
            }
            for event in events
        ]
        for event in events:
            self.db.delete(event)
        self.db.flush()
        self.audit.record(
            actor_id=self.actor_id,
            action="audit.events_deleted",
            resource_type="audit_event",
            resource_id=self.workspace_id,
            details={
                "count": len(deleted_summaries),
                "deleted_ids": [item["id"] for item in deleted_summaries],
                "actions": sorted({item["action"] for item in deleted_summaries}),
            },
        )
        self.db.commit()
        return {"deleted": len(deleted_summaries), "ids": [item["id"] for item in deleted_summaries]}


class SettingsService:
    def __init__(self, db: Session, workspace_id: str, actor_id: str) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.settings = SettingRepository(db, workspace_id)
        self.audit = AuditRepository(db, workspace_id)

    # Settings whose values hold credentials (e.g. the SMTP alert password)
    # are managed through dedicated endpoints with masked views and must not
    # leak through the generic listing.
    HIDDEN_SETTING_KEYS = frozenset({"usage.alert_email"})
    # Compatibility tombstones for settings whose product feature was removed.
    # Keep the generic settings API available for every other key, but do not
    # expose or recreate the retired trajectory switch for old clients.
    REMOVED_SETTING_KEYS = frozenset({"trajectory.enabled"})
    SETTING_CATALOG: dict[str, dict] = {
        CHAT_SUGGESTED_PROMPTS_SETTING_KEY: {
            "description": "Generate suggested follow-up prompts after chat replies",
            "default": {"enabled": True},
            "risk": "low",
        },
        CHAT_DICTATION_CLEANUP_SETTING_KEY: {
            "description": "Clean up dictated text with the configured model",
            "default": {"enabled": False},
            "risk": "low",
        },
        CHAT_CONTEXT_USAGE_SETTING_KEY: {
            "description": "Show and use conversation context accounting",
            "default": {"enabled": True},
            "risk": "low",
        },
        CHAT_AUTO_TITLE_MODEL_SETTING_KEY: {
            "description": "Default model for automatic conversation titles",
            "default": {"provider_id": None, "model_id": None},
            "risk": "medium",
        },
        CHAT_SUGGESTED_PROMPTS_MODEL_SETTING_KEY: {
            "description": "Default model for suggested prompts",
            "default": {"provider_id": None, "model_id": None},
            "risk": "medium",
        },
        CHAT_DICTATION_CLEANUP_MODEL_SETTING_KEY: {
            "description": "Default model for dictation cleanup",
            "default": {"provider_id": None, "model_id": None},
            "risk": "medium",
        },
        PRACTICE_EXERCISE_MODEL_SETTING_KEY: {
            "description": "Default model for practice exercise generation and grading",
            "default": {"provider_id": None, "model_id": None},
            "risk": "medium",
        },
        LEARNING_PACKAGE_MODEL_SETTING_KEY: {
            "description": "Default model for node learning-page generation (教材/实验/小剧场/试卷)",
            "default": {"provider_id": None, "model_id": None},
            "risk": "medium",
        },
        GRAPH_COVER_MODEL_SETTING_KEY: {
            "description": "Generation model for AI graph covers, vector engine (the text model draws the SVG)",
            "default": {"provider_id": None, "model_id": None},
            "risk": "medium",
        },
        GRAPH_COVER_ENGINE_SETTING_KEY: {
            "description": "Default AI cover engine: svg (text model, no image-model spend) or image (image Provider)",
            "default": "svg",
            "risk": "low",
        },
        FUNCTIONAL_MODEL_DEFAULTS_SETTING_KEY: {
            "description": "Capability-specific default Provider/model routing",
            "default": {},
            "risk": "medium",
        },
        CHAT_RESPONSE_STYLE_SETTING_KEY: {
            "description": "Workspace response style and presentation preferences",
            "default": {
                "base_style": "default",
                "warmth": 0,
                "enthusiasm": 0,
                "headings_and_lists": 0,
                "emoji": 0,
                "verbosity": 0,
            },
            "risk": "low",
        },
        CHAT_DEFAULT_RESPONSE_MODE_SETTING_KEY: {
            "description": "Default chat response mode for new conversations (fast / thinking / agentic)",
            "default": {"response_mode": "agentic"},
            "risk": "low",
        },
        "web_fetch.policy": {
            "description": "Workspace web-fetch confirmation and domain allowlist policy",
            "default": {"allow_without_confirmation": False, "allowed_domains": []},
            "risk": "high",
        },
        "research.policy": {
            "description": "Workspace source-domain allowlist for search",
            "default": {"allowed_domains": []},
            "risk": "high",
        },
        "access.allowlist": {
            "description": "Unified workspace allowlist (search / web fetch / outbound egress); allow_all disables interception",
            "default": {"allow_all": True, "allowed_domains": []},
            "risk": "high",
        },
        "sandbox.egress": {
            "description": (
                "Workspace sandbox outbound-network switch (public-only); "
                "allow_public_network=true lets sandboxes reach any public host "
                "through the egress proxy, private/loopback/metadata still denied"
            ),
            "default": {"allow_public_network": True},
            "risk": "high",
        },
        "usage.display_currency": {
            "description": "Display currency for usage views",
            "default": "CNY",
            "risk": "low",
        },
        "ui.preferences": {
            "description": "Workspace user-interface preferences",
            "default": {},
            "risk": "low",
        },
        "memory.shared_policy": {
            "description": "Workspace-wide shared-memory switch",
            "default": {"workspace_enabled": False},
            "risk": "medium",
        },
        "memory.enhancement": {
            "description": "Memory extraction, embedding recall, and summarization switches",
            "default": {
                "extraction": {
                    "enabled": False,
                    "provider_id": "",
                    "model_id": "",
                    "auto_commit": True,
                },
                "embedding": {
                    "enabled": True,
                    "provider_id": "",
                    "model_id": "",
                    "semantic_weight": 0.8,
                },
                "summarization": {
                    "enabled": True,
                    "provider_id": "",
                    "model_id": "",
                },
            },
            "risk": "medium",
        },
        # ── Execution-pool scheduling policy (admin override) ─────────────
        # Workspace-level overrides for the unified sandbox scheduler. Each
        # value clamps against the platform hard caps in Settings; null/absent
        # fields fall back to deployment defaults. Managed by workspace admins
        # (workspace.manage); Agents only ever observe job states, never these
        # numbers.
        "sandbox.scheduling_policy": {
            "description": (
                "Execution-pool scheduling policy: per-user warm instance cap, "
                "parallel commands per instance, queue depth, and user weight"
            ),
            "default": {
                "max_instances_per_user": None,
                "max_parallel_execs_per_instance": None,
                "queue_depth_per_user": None,
                "user_weight": None,
                "profiles": [],
            },
            "risk": "high",
        },
    }

    def list(self) -> list[WorkspaceSetting]:
        return [
            setting
            for setting in self.settings.list()
            if (
                setting.key not in self.HIDDEN_SETTING_KEYS
                and setting.key not in self.REMOVED_SETTING_KEYS
            )
        ]

    def _ensure_setting_available(self, key: str) -> None:
        if key in self.REMOVED_SETTING_KEYS:
            raise AppError(
                410,
                "setting_removed",
                "This workspace setting has been removed",
                {"key": key},
            )

    def catalog(self) -> list[dict]:
        persisted = {item.key: item for item in self.list()}
        keys = sorted(set(self.SETTING_CATALOG) | set(persisted))
        return [
            {
                "key": key,
                "value": (
                    persisted[key].value
                    if key in persisted
                    else self.SETTING_CATALOG.get(key, {}).get("default")
                ),
                "persisted": key in persisted,
                "description": self.SETTING_CATALOG.get(key, {}).get(
                    "description", "Workspace setting"
                ),
                "risk": self.SETTING_CATALOG.get(key, {}).get("risk", "medium"),
                # Secure-by-default: newly persisted internal settings are not
                # silently exposed to Agent writes until added to this catalog.
                "agent_writable": key in self.SETTING_CATALOG,
            }
            for key in keys
        ]

    def get(self, key: str) -> dict:
        self._ensure_setting_available(key)
        if key in self.HIDDEN_SETTING_KEYS:
            raise AppError(
                403,
                "setting_managed_elsewhere",
                "This setting is managed through its dedicated masked interface",
            )
        setting = self.db.scalar(
            self.settings.query().where(WorkspaceSetting.key == key)
        )
        definition = self.SETTING_CATALOG.get(key, {})
        return {
            "key": key,
            "value": setting.value if setting is not None else definition.get("default"),
            "persisted": setting is not None,
            "description": definition.get("description", "Workspace setting"),
            "risk": definition.get("risk", "medium"),
            "agent_writable": key in self.SETTING_CATALOG,
        }

    def require_agent_writable(self, key: str) -> None:
        self._ensure_setting_available(key)
        if key not in self.SETTING_CATALOG or key in self.HIDDEN_SETTING_KEYS:
            raise AppError(
                403,
                "agent_setting_forbidden",
                "This setting is not approved for Agent control",
                {"key": key},
            )

    def update(self, key: str, payload: SettingUpdateRequest) -> WorkspaceSetting:
        self._ensure_setting_available(key)
        if key in self.HIDDEN_SETTING_KEYS:
            raise AppError(
                403,
                "setting_managed_elsewhere",
                "This setting is managed through its dedicated endpoint",
            )
        value = payload.value
        if key == LIVING_AGENT_EXPERIMENT_KEY and type(value) is not bool:
            raise AppError(422, "invalid_setting_value", f"{key} must be a boolean")
        if key == CHAT_SUGGESTED_PROMPTS_SETTING_KEY:
            try:
                value = ChatSuggestedPromptsSettingValue.model_validate(value).model_dump()
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    "chat.suggested_prompts must contain only an enabled boolean",
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
        elif key == CHAT_DICTATION_CLEANUP_SETTING_KEY:
            try:
                value = ChatDictationCleanupSettingValue.model_validate(value).model_dump()
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    "chat.dictation_cleanup must contain only an enabled boolean",
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
        elif key == CHAT_CONTEXT_USAGE_SETTING_KEY:
            try:
                value = ChatContextUsageSettingValue.model_validate(value).model_dump()
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    "chat.context_usage must contain only an enabled boolean",
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
        elif key in {
            CHAT_AUTO_TITLE_MODEL_SETTING_KEY,
            CHAT_SUGGESTED_PROMPTS_MODEL_SETTING_KEY,
            CHAT_DICTATION_CLEANUP_MODEL_SETTING_KEY,
            GRAPH_COVER_MODEL_SETTING_KEY,
            LEARNING_PACKAGE_MODEL_SETTING_KEY,
            PRACTICE_EXERCISE_MODEL_SETTING_KEY,
        }:
            try:
                value = ChatFeatureModelSettingValue.model_validate(value).model_dump()
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    (
                        f"{key} must contain provider_id and model_id together, "
                        "or both null to use the chat default model"
                    ),
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
        elif key == GRAPH_COVER_ENGINE_SETTING_KEY:
            if value not in {"svg", "image"}:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    "graph.cover_engine must be 'svg' or 'image'",
                    {"key": key},
                )
        elif key == CHAT_RESPONSE_STYLE_SETTING_KEY:
            try:
                value = ChatResponseStyleSettingValue.model_validate(value).model_dump()
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    (
                        "chat.response_style must contain base_style and integer "
                        "levels in [-2, 2] for warmth, enthusiasm, "
                        "headings_and_lists, emoji, and verbosity"
                    ),
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
        elif key == CHAT_DEFAULT_RESPONSE_MODE_SETTING_KEY:
            try:
                value = ChatDefaultResponseModeSettingValue.model_validate(
                    value
                ).model_dump()
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    (
                        "chat.default_response_mode must contain response_mode "
                        "as one of: fast, thinking, agentic"
                    ),
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
        elif key == "web_fetch.policy":
            try:
                value = WebFetchPolicySettingValue.model_validate(value).model_dump()
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    (
                        "web_fetch.policy must contain allow_without_confirmation and "
                        "a list of exact DNS allowed_domains"
                    ),
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
        elif key == "research.policy":
            try:
                value = ResearchPolicySettingValue.model_validate(value).model_dump()
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    "research.policy must contain a list of exact DNS allowed_domains",
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
        elif key == "access.allowlist":
            try:
                value = AccessAllowlistSettingValue.model_validate(value).model_dump()
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    "access.allowlist must contain an allow_all boolean and a list "
                    "of exact DNS allowed_domains",
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
        elif key == "sandbox.egress":
            try:
                value = SandboxEgressSettingValue.model_validate(value).model_dump()
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    "sandbox.egress must contain an allow_public_network boolean",
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
        elif key == FUNCTIONAL_MODEL_DEFAULTS_SETTING_KEY:
            try:
                value = FunctionalModelDefaultsSettingValue.model_validate(
                    value
                ).model_dump(exclude_none=True)
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    "models.functional_defaults contains an invalid Provider/model target",
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
        elif key == "memory.shared_policy":
            if (
                not isinstance(value, dict)
                or set(value) != {"workspace_enabled"}
                or not isinstance(value.get("workspace_enabled"), bool)
            ):
                raise AppError(
                    422,
                    "invalid_setting_value",
                    "memory.shared_policy requires a workspace_enabled boolean",
                )
            value = {"workspace_enabled": value["workspace_enabled"]}
        elif key == "memory.enhancement":
            from app.domain.schemas.management import MemoryEnhancementUpdateRequest
            from app.services.memory_enhancement import default_enhancement_config

            try:
                update = MemoryEnhancementUpdateRequest.model_validate(value)
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    "memory.enhancement contains invalid model or switch configuration",
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
            normalized = default_enhancement_config()
            for section, patch in update.model_dump(exclude_none=True).items():
                normalized[section].update(patch)
            value = normalized
        setting = self.db.scalar(self.settings.query().where(WorkspaceSetting.key == key))
        if setting is None:
            setting = self.settings.add(
                WorkspaceSetting(workspace_id=self.workspace_id, key=key, value=value)
            )
        else:
            setting.value = value
        self.audit.record(actor_id=self.actor_id, action="settings.update", resource_type="setting", resource_id=key)
        self.db.commit()
        self.db.refresh(setting)
        # Provider resolution caches workspace settings for a short TTL; drop
        # this key so a freshly saved feature model (auto title, practice
        # exercises, ...) takes effect on the very next request.
        invalidate_provider_plan_cache(self.workspace_id, setting_key=key)
        if key in {"access.allowlist", "sandbox.egress"}:
            self._refresh_egress_policies()
        return setting

    def _refresh_egress_policies(self) -> None:
        """Re-derive sandbox egress policies after an allowlist change.

        The generic Agent egress policy and the web-fetch egress policy file are
        both derived from the unified ``access.allowlist``; regenerating them
        here makes a whitelist / allow_all change take effect for new sandbox
        sessions without waiting for the proxy reload window.
        """
        try:
            from app.core.config import get_settings
            from app.providers.factory import (
                _web_fetch_policy_domains,
                access_allow_all,
            )
            from app.services.egress_approvals import EgressApprovalService
            from app.services.sandbox import web_fetch_egress_envelope

            settings = get_settings()
            EgressApprovalService(
                self.db, self.workspace_id, settings
            ).ensure_agent_egress_policy()
            web_fetch_egress_envelope(
                settings,
                self.workspace_id,
                _web_fetch_policy_domains(self.db, self.workspace_id),
                allow_all=access_allow_all(self.db, self.workspace_id),
            )
        except Exception:
            logger.exception(
                "egress policy refresh failed after access.allowlist update "
                "for workspace %s",
                self.workspace_id,
            )
