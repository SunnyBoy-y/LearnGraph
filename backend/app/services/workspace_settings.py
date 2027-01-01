from __future__ import annotations

import logging

from pydantic import ValidationError
from sqlalchemy.orm import Session


from app.core.errors import AppError
from app.services.experimental_features import LIVING_AGENT_EXPERIMENT_KEY
from app.providers.provider_plan_cache import invalidate_provider_plan_cache
from app.domain.models import (
    WorkspaceSetting,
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
    SettingUpdateRequest,
)
from app.repositories.audit import AuditRepository
from app.repositories.domain import (
    SettingRepository,
)

logger = logging.getLogger(__name__)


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
    MEMORY_SETTING_KEYS = frozenset({"memory.shared_policy", "memory.enhancement"})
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
            if (setting.key not in self.HIDDEN_SETTING_KEYS and setting.key not in self.REMOVED_SETTING_KEYS)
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
                "description": self.SETTING_CATALOG.get(key, {}).get("description", "Workspace setting"),
                "risk": self.SETTING_CATALOG.get(key, {}).get("risk", "medium"),
                # Secure-by-default: newly persisted internal settings are not
                # silently exposed to Agent writes until added to this catalog.
                "agent_writable": key in self.SETTING_CATALOG and key not in self.MEMORY_SETTING_KEYS,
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
        setting = self.db.scalar(self.settings.query().where(WorkspaceSetting.key == key))
        definition = self.SETTING_CATALOG.get(key, {})
        return {
            "key": key,
            "value": setting.value if setting is not None else definition.get("default"),
            "persisted": setting is not None,
            "description": definition.get("description", "Workspace setting"),
            "risk": definition.get("risk", "medium"),
            "agent_writable": key in self.SETTING_CATALOG and key not in self.MEMORY_SETTING_KEYS,
        }

    def require_agent_writable(self, key: str) -> None:
        self._ensure_setting_available(key)
        if key not in self.SETTING_CATALOG or key in self.HIDDEN_SETTING_KEYS or key in self.MEMORY_SETTING_KEYS:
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
                value = ChatDefaultResponseModeSettingValue.model_validate(value).model_dump()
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
                value = FunctionalModelDefaultsSettingValue.model_validate(value).model_dump(
                    exclude_none=True
                )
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
            from app.domain.schemas.management import MemoryPolicyUpdateRequest
            from app.services.memory import merge_workspace_policy
            setting = merge_workspace_policy(self.db, self.workspace_id, MemoryPolicyUpdateRequest(**value))
            value = setting.value
        elif key == "memory.enhancement":
            from app.domain.schemas.management import MemoryEnhancementUpdateRequest
            from app.services.memory_enhancement import save_enhancement_config

            try:
                update = MemoryEnhancementUpdateRequest.model_validate(value)
            except ValidationError as exc:
                raise AppError(
                    422,
                    "invalid_setting_value",
                    "memory.enhancement contains invalid model or switch configuration",
                    {"key": key, "errors": exc.errors(include_input=False)},
                ) from exc
            save_enhancement_config(self.db, self.workspace_id, update.model_dump(exclude_none=True), actor_id=self.actor_id)
            setting = self.db.scalars(self.settings.query().where(WorkspaceSetting.key == key)
                                      .execution_options(populate_existing=True)).one()
        if key not in self.MEMORY_SETTING_KEYS:
            setting = self.db.scalar(self.settings.query().where(WorkspaceSetting.key == key))
            if setting is None:
                setting = self.settings.add(
                    WorkspaceSetting(workspace_id=self.workspace_id, key=key, value=value)
                )
            else:
                setting.value = value
        if key != "memory.enhancement":
            self.audit.record(
                actor_id=self.actor_id, action="settings.update", resource_type="setting", resource_id=key
            )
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
            EgressApprovalService(self.db, self.workspace_id, settings).ensure_agent_egress_policy()
            web_fetch_egress_envelope(
                settings,
                self.workspace_id,
                _web_fetch_policy_domains(self.db, self.workspace_id),
                allow_all=access_allow_all(self.db, self.workspace_id),
            )
        except Exception:
            logger.exception(
                "egress policy refresh failed after access.allowlist update for workspace %s",
                self.workspace_id,
            )
