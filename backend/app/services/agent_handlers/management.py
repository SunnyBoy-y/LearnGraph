from __future__ import annotations

from typing import TYPE_CHECKING, Any

from sqlalchemy import select

from app.core.config import get_settings
from app.core.errors import AppError
from app.services.billing import BillingService

if TYPE_CHECKING:
    from app.services.agent_runtime import AgentToolRuntime


def execute(
    runtime: AgentToolRuntime,
    name: str,
    arguments: dict[str, Any],
    *,
    chat_session_id: str,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    from app.domain.schemas.chat import SessionUpdateRequest
    from app.domain.schemas.management import (
        BudgetAlertView,
        BudgetPolicyView,
        ManualPriceView,
        MemoryPolicyUpdateRequest,
        PluginToggleRequest,
        PluginView,
        SettingUpdateRequest,
        UsageEventView,
    )
    from app.domain.settings import FUNCTIONAL_MODEL_DEFAULTS_SETTING_KEY
    from app.providers.catalog import provider_type_spec
    from app.services import alert_email
    from app.services.management import PluginService, SettingsService, UsageService
    from app.services.secret_references import SecretReferenceService
    from app.services.workflow import WorkflowService

    db = runtime.extensions.db
    settings_service = SettingsService(db, runtime.workspace_id, runtime.actor_id)
    if name == "list_settings":
        items = settings_service.catalog()
        return runtime._success(
            {"settings": items, "count": len(items)},
            {"tool": name, "count": len(items)},
            [],
        )
    if name == "get_setting":
        key = str(arguments.get("key") or "").strip()
        if not key:
            raise AppError(422, "invalid_tool_arguments", "key is required")
        return runtime._success(
            settings_service.get(key),
            {"tool": name, "setting_key": key},
            [],
        )
    if name == "rename_conversation":
        title = str(arguments.get("title") or "").strip()
        session_id = str(arguments.get("session_id") or chat_session_id).strip()
        if not title:
            raise AppError(422, "invalid_tool_arguments", "title is required")
        if runtime.extensions.workspace is None or runtime.extensions.principal is None:
            raise AppError(
                403,
                "agent_runtime_context_missing",
                "Conversation management requires an authorized user context",
            )
        session = WorkflowService(
            db,
            runtime.extensions.workspace,
            runtime.extensions.principal,
        ).update_session(session_id, SessionUpdateRequest(title=title))
        return runtime._success(
            {"session_id": session.id, "title": session.title},
            {"tool": name, "session_id": session.id, "mutated": True},
            [],
        )
    if name == "get_provider_balance":
        runtime._require_provider_manage()
        from app.domain.schemas.management import ProviderBalanceView

        provider_id = str(arguments.get("provider_id") or "").strip()
        if not provider_id:
            raise AppError(422, "invalid_tool_arguments", "provider_id is required")
        raw = runtime._provider_service().balance(provider_id)
        # balance() returns a datetime queried_at; serialize through the
        # view schema so the transcript stays JSON-safe.
        result = ProviderBalanceView.model_validate(raw).model_dump(mode="json")
        return runtime._success(
            result,
            {"tool": name, "provider_id": provider_id},
            [],
        )
    if name == "get_provider_balance_query_config":
        runtime._require_provider_manage()
        provider_id = str(arguments.get("provider_id") or "").strip()
        if not provider_id:
            raise AppError(422, "invalid_tool_arguments", "provider_id is required")
        result = runtime._provider_service().balance_query_config(provider_id)
        config = result.get("config")
        if config is not None:
            dumped = config.model_dump(mode="json")
            dumped["variable_names"] = sorted(dumped.pop("variables", {}).keys())
            result = {"provider_id": provider_id, "config": dumped}
        return runtime._success(
            result,
            {
                "tool": name,
                "provider_id": provider_id,
                "secret_redacted": True,
            },
            [],
        )
    if name == "get_alert_email_config":
        runtime._require_provider_manage()
        return runtime._success(
            alert_email.load_config(db, runtime.workspace_id).view(),
            {"tool": name, "secret_redacted": True},
            [],
        )
    if name == "get_functional_model_defaults":
        return runtime._success(
            settings_service.get(FUNCTIONAL_MODEL_DEFAULTS_SETTING_KEY),
            {"tool": name},
            [],
        )
    if name == "list_secret_labels":
        runtime._require_provider_manage()
        raw_items = SecretReferenceService(
            db,
            runtime.workspace_id,
            runtime.actor_id,
            runtime.settings or get_settings(),
        ).list()
        items = [
            {
                "reference": item["reference"],
                "purpose": item["purpose"],
                "version": item["version"],
                "updated_at": item["updated_at"],
            }
            for item in raw_items
        ]
        return runtime._success(
            {"labels": items, "count": len(items)},
            {"tool": name, "secret_redacted": True, "count": len(items)},
            [],
        )

    runtime._require_provider_manage()
    if name == "update_provider_balance_query_config":
        from app.domain.schemas.management import ProviderBalanceQueryConfig

        provider_id = str(arguments.get("provider_id") or "").strip()
        if not provider_id:
            raise AppError(422, "invalid_tool_arguments", "provider_id is required")
        provider_service = runtime._provider_service()
        if bool(arguments.get("clear")):
            result = provider_service.update_balance_query_config(provider_id, None)
        else:
            existing = provider_service.balance_query_config(provider_id).get("config")
            if not isinstance(arguments.get("script"), str):
                raise AppError(
                    422,
                    "invalid_tool_arguments",
                    "script is required unless clear is true",
                )
            config = ProviderBalanceQueryConfig(
                enabled=bool(arguments.get("enabled", True)),
                template_id=arguments.get("template_id"),
                script=str(arguments["script"]),
                timeout_seconds=float(arguments.get("timeout_seconds", 10)),
                auto_query_interval_minutes=int(arguments.get("auto_query_interval_minutes", 0)),
                # These may contain trusted UI values and are deliberately
                # neither shown to nor editable by the Agent.
                variables=(dict(existing.variables) if existing is not None else {}),
            )
            result = provider_service.update_balance_query_config(provider_id, config)
        config = result.get("config")
        if config is not None:
            dumped = config.model_dump(mode="json")
            dumped["variable_names"] = sorted(dumped.pop("variables", {}).keys())
            result = {"provider_id": provider_id, "config": dumped}
        return runtime._success(
            result,
            {
                "tool": name,
                "provider_id": provider_id,
                "mutated": True,
                "secret_redacted": True,
            },
            [],
        )
    if name == "set_model_enabled":
        provider_id = str(arguments.get("provider_id") or "").strip()
        model_id = str(arguments.get("model_id") or "").strip()
        enabled = arguments.get("enabled")
        if not provider_id or not model_id or not isinstance(enabled, bool):
            raise AppError(
                422,
                "invalid_tool_arguments",
                "provider_id, model_id and enabled are required",
            )
        result = runtime._provider_service().update_model_state(
            provider_id,
            model_id,
            enabled,
        )
        return runtime._success(
            result,
            {
                "tool": name,
                "provider_id": provider_id,
                "model_id": model_id,
                "mutated": True,
            },
            [],
        )
    if name == "set_models_enabled":
        provider_id = str(arguments.get("provider_id") or "").strip()
        states = arguments.get("states")
        if not provider_id or not isinstance(states, dict) or not states:
            raise AppError(
                422,
                "invalid_tool_arguments",
                "provider_id and a non-empty states object are required",
            )
        normalized = {
            str(model_id): bool(value)
            for model_id, value in states.items()
            if isinstance(model_id, str) and model_id.strip()
        }
        if not normalized:
            raise AppError(
                422,
                "invalid_tool_arguments",
                "states must map model ids to booleans",
            )
        result = runtime._provider_service().update_model_states(provider_id, normalized)
        return runtime._success(
            result,
            {
                "tool": name,
                "provider_id": provider_id,
                "updated_models": len(normalized),
                "mutated": True,
            },
            [],
        )
    if name == "update_alert_email_config":
        result = alert_email.save_config(
            db,
            runtime.workspace_id,
            runtime.actor_id,
            enabled=bool(arguments.get("enabled")),
            smtp_host=str(arguments.get("smtp_host") or ""),
            smtp_port=int(arguments.get("smtp_port") or 465),
            smtp_security=str(arguments.get("smtp_security") or "ssl"),
            smtp_username=str(arguments.get("smtp_username") or ""),
            # Agent tools never accept credential material. Existing trusted-
            # UI password configuration is preserved.
            smtp_password=None,
            from_address=str(arguments.get("from_address") or ""),
            to_addresses=[
                str(item) for item in (arguments.get("to_addresses") or []) if isinstance(item, str)
            ],
        ).view()
        return runtime._success(
            result,
            {"tool": name, "mutated": True, "secret_redacted": True},
            [],
        )
    if name == "set_functional_model_default":
        capability = str(arguments.get("capability") or "").strip()
        if capability == "chat":
            raise AppError(403, "agent_setting_forbidden", "Use settings_present for the default chat model")
        provider_id = arguments.get("provider_id")
        model_id = arguments.get("model_id")
        if (provider_id is None) != (model_id is None):
            raise AppError(
                422,
                "invalid_tool_arguments",
                "provider_id and model_id must both be set or both be null",
            )
        current = settings_service.get(FUNCTIONAL_MODEL_DEFAULTS_SETTING_KEY).get("value")
        defaults = dict(current) if isinstance(current, dict) else {}
        if provider_id is None:
            defaults.pop(capability, None)
        else:
            provider = next(
                (item for item in runtime._provider_service().list() if item.id == str(provider_id)),
                None,
            )
            if provider is None or not provider.enabled:
                raise AppError(
                    409,
                    "functional_model_provider_unavailable",
                    "The selected Provider is not configured and enabled",
                )
            spec = provider_type_spec(provider.provider_type)
            if capability == "realtime_transcription":
                # 语音服务专用实时 ASR 落在 transcription 角色的 Provider 上。
                expected_role = "transcription"
            else:
                expected_role = "model" if capability == "chat" else capability
            declared_role = (provider.capabilities or {}).get("provider_role") or (
                spec.role if spec is not None else None
            )
            if declared_role != expected_role:
                raise AppError(
                    409,
                    "functional_model_capability_mismatch",
                    "The selected Provider does not match the functional capability",
                    {
                        "expected_role": expected_role,
                        "provider_role": declared_role,
                    },
                )
            states = (provider.capabilities or {}).get("model_states")
            if isinstance(states, dict) and states.get(str(model_id)) is False:
                raise AppError(
                    409,
                    "provider_model_disabled",
                    "A disabled model cannot be selected as a functional default",
                )
            defaults[capability] = {
                "provider_id": str(provider_id),
                "model_id": str(model_id),
            }
        item = settings_service.update(
            FUNCTIONAL_MODEL_DEFAULTS_SETTING_KEY,
            SettingUpdateRequest(value=defaults),
        )
        return runtime._success(
            {"key": item.key, "defaults": item.value},
            {"tool": name, "capability": capability, "mutated": True},
            [],
        )

    # --- Billing / usage settings -------------------------------------------------
    if name in {"list_budget_policies", "get_budget_status", "list_budget_alerts"}:
        from app.domain.schemas.management import BudgetStatusView

        billing = BillingService(db, runtime.workspace_id, runtime.actor_id)
        if name == "list_budget_policies":
            items = [
                BudgetPolicyView.model_validate(item).model_dump(mode="json")
                for item in billing.list_budget_policies(str(arguments.get("currency") or "USD"))
            ]
        elif name == "get_budget_status":
            items = [
                BudgetStatusView.model_validate(item).model_dump(mode="json")
                for item in billing.budget_statuses(currency=str(arguments.get("currency") or "USD"))
            ]
        else:
            items = [
                BudgetAlertView.model_validate(item).model_dump(mode="json")
                for item in billing.list_alerts(str(arguments.get("currency") or "USD"))
            ]
        return runtime._success(
            {"items": items, "count": len(items)},
            {"tool": name, "count": len(items)},
            [],
        )
    if name == "acknowledge_budget_alert":
        runtime._require_provider_manage()
        alert_id = str(arguments.get("alert_id") or "").strip()
        if not alert_id:
            raise AppError(422, "invalid_tool_arguments", "alert_id is required")
        alert = BillingService(db, runtime.workspace_id, runtime.actor_id).acknowledge_alert(alert_id)
        return runtime._success(
            BudgetAlertView.model_validate(alert).model_dump(mode="json"),
            {"tool": name, "alert_id": alert_id, "mutated": True},
            [],
        )
    if name in {"get_exchange_rate", "set_exchange_rate", "refresh_exchange_rate"}:
        raise AppError(
            410, "exchange_rate_removed", "USD and CNY billing is independent; exchange rates are not used"
        )
    if name == "list_manual_prices":
        raw = BillingService(db, runtime.workspace_id, runtime.actor_id).list_manual_prices(
            str(arguments.get("currency") or "USD")
        )
        items = [ManualPriceView.model_validate(item).model_dump(mode="json") for item in raw]
        return runtime._success(
            {"items": items, "count": len(items)},
            {"tool": name, "count": len(items)},
            [],
        )
    if name == "upsert_manual_price":
        runtime._require_provider_manage()
        from app.domain.schemas.management import ManualPriceUpsertRequest

        model_id = str(arguments.get("model_id") or "").strip()
        if not model_id:
            raise AppError(422, "invalid_tool_arguments", "model_id is required")
        try:
            payload = ManualPriceUpsertRequest(
                model_id=model_id,
                provider_id=str(arguments.get("provider_id") or "*").strip(),
                currency=str(arguments.get("currency") or "USD").strip(),
                input_per_million=arguments.get("input_per_million", "0"),
                cached_input_per_million=(
                    arguments["cached_input_per_million"]
                    if arguments.get("cached_input_per_million") is not None
                    else None
                ),
                output_per_million=arguments.get("output_per_million", "0"),
                fixed_per_call=arguments.get("fixed_per_call", "0"),
                cache_write_per_million=arguments.get("cache_write_per_million"),
                rates_by_unit=arguments.get("rates_by_unit") or {},
                conditions=arguments.get("conditions") or {},
                feature=str(arguments.get("feature") or "*"),
            )
        except (TypeError, ValueError) as exc:
            raise AppError(422, "invalid_tool_arguments", f"Invalid manual price: {exc}") from exc
        result = BillingService(db, runtime.workspace_id, runtime.actor_id).upsert_manual_price(
            **payload.model_dump()
        )
        return runtime._success(
            ManualPriceView.model_validate(result).model_dump(mode="json"),
            {"tool": name, "model_id": model_id, "mutated": True},
            [],
        )
    if name == "remove_manual_price":
        runtime._require_provider_manage()
        price_id = str(arguments.get("price_id") or "").strip()
        if not price_id:
            raise AppError(422, "invalid_tool_arguments", "price_id is required")
        removed = BillingService(db, runtime.workspace_id, runtime.actor_id).remove_manual_price(price_id)
        return runtime._success(
            {"price_id": price_id, "removed_count": removed},
            {"tool": name, "price_id": price_id, "mutated": True},
            [],
        )
    if name in {"get_usage_summary", "list_usage_events"}:
        usage_service = UsageService(db, runtime.workspace_id)
        provider_id = (
            str(arguments["provider_id"]).strip() if isinstance(arguments.get("provider_id"), str) else None
        )
        model_id = str(arguments["model_id"]).strip() if isinstance(arguments.get("model_id"), str) else None
        feature = str(arguments["feature"]).strip() if isinstance(arguments.get("feature"), str) else None
        if name == "get_usage_summary":
            summary = usage_service.summary(
                currency=str(arguments.get("currency") or "USD"),
                provider_id=provider_id,
                model_id=model_id,
                feature=feature,
            )
            return runtime._success(
                summary.model_dump(mode="json"),
                {"tool": name},
                [],
            )
        events = usage_service.events(
            currency=str(arguments.get("currency") or "USD"),
            provider_id=provider_id,
            model_id=model_id,
            feature=feature,
        )
        limit = int(arguments["limit"]) if isinstance(arguments.get("limit"), int) else 100
        items = [
            UsageEventView.model_validate(item).model_dump(mode="json")
            for item in events[: min(max(limit, 1), 200)]
        ]
        return runtime._success(
            {"items": items, "count": len(items)},
            {"tool": name, "count": len(items)},
            [],
        )
    if name == "refresh_models_dev_snapshot":
        principal = runtime.extensions.principal
        if principal is None or not principal.is_system_admin:
            raise AppError(
                403,
                "system_admin_required",
                "Global pricing refresh requires system administrator permission",
            )
        from app.domain.models import Workspace
        from app.services.authorization import AuthorizationService

        owning_workspace = db.scalar(select(Workspace).where(Workspace.id == runtime.workspace_id))
        if owning_workspace is None or "workspace.write" not in AuthorizationService(
            db, principal
        ).workspace_permissions(owning_workspace):
            raise AppError(403, "permission_denied", "Permission workspace.write is required")
        from app.domain.schemas.management import ModelsDevSnapshotStatus
        from app.providers.models_dev import refresh_snapshot

        try:
            status = ModelsDevSnapshotStatus.model_validate(refresh_snapshot()).model_dump(mode="json")
        except Exception as exc:  # noqa: BLE001 - network and payload faults alike
            raise AppError(
                502,
                "models_dev_refresh_failed",
                f"Refreshing tariffs from models.dev failed: {exc}",
            ) from exc
        return runtime._success(
            status,
            {"tool": name, "mutated": True},
            [],
        )
    if name == "test_alert_email":
        runtime._require_provider_manage()
        config = alert_email.load_config(db, runtime.workspace_id)
        try:
            alert_email.send_mail(
                config,
                "[LearnGraph] 预算告警测试邮件",
                "这是一封来自 LearnGraph 用量预算模块的测试邮件；收到即表示 SMTP 配置可用。",
            )
        except AppError:
            raise
        except Exception as exc:  # noqa: BLE001 - report SMTP faults verbatim
            return runtime._success(
                {"ok": False, "detail": str(exc)},
                {"tool": name, "sent": False},
                [],
            )
        return runtime._success(
            {"ok": True, "detail": "测试邮件已发送"},
            {"tool": name, "sent": True},
            [],
        )

    # --- Memory settings -----------------------------------------------------------
    if name in {"get_memory_policy", "update_memory_policy"}:
        if runtime.memory_tools is None:
            return runtime._failure("memory_tools_unavailable", "Memory tools are unavailable")
        if name == "get_memory_policy":
            session_id = (
                str(arguments["session_id"]).strip()
                if isinstance(arguments.get("session_id"), str) and arguments["session_id"].strip()
                else None
            )
            view = runtime.memory_tools.policy(session_id=session_id)
        else:
            runtime._require_provider_manage()
            try:
                payload = MemoryPolicyUpdateRequest.model_validate(arguments)
            except Exception as exc:
                raise AppError(
                    422,
                    "invalid_tool_arguments",
                    "Memory policy arguments are invalid",
                    {"validation_error": str(exc)},
                ) from exc
            view = runtime.memory_tools.update_policy(payload)
        return runtime._success(
            view.model_dump(mode="json"),
            {"tool": name, "mutated": name == "update_memory_policy"},
            [],
        )
    if name == "reindex_memory_embeddings":
        runtime._require_provider_manage()
        from app.services.memory_enhancement import reindex_memory_embeddings

        result = reindex_memory_embeddings(db, runtime.workspace_id, runtime.settings or get_settings())
        return runtime._success(
            result,
            {"tool": name, "mutated": True},
            [],
        )

    # --- Plugins / local Skill probe / MCP refresh / Skill manifest ---------------
    if name == "list_plugins":
        plugins = PluginService(db, runtime.workspace_id, runtime.actor_id).list()
        items = [PluginView.model_validate(item).model_dump(mode="json") for item in plugins]
        return runtime._success(
            {"plugins": items, "count": len(items)},
            {"tool": name, "count": len(items)},
            [],
        )
    if name == "toggle_plugin":
        runtime._require_provider_manage()
        plugin_id = str(arguments.get("plugin_id") or "").strip()
        enabled = arguments.get("enabled")
        if not plugin_id or not isinstance(enabled, bool):
            raise AppError(422, "invalid_tool_arguments", "plugin_id and enabled are required")
        plugin = PluginService(db, runtime.workspace_id, runtime.actor_id).toggle(
            plugin_id, PluginToggleRequest(enabled=enabled)
        )
        return runtime._success(
            PluginView.model_validate(plugin).model_dump(mode="json"),
            {"tool": name, "plugin_id": plugin_id, "mutated": True},
            [],
        )
    if name in {"get_local_probe_policy", "update_local_probe_policy"}:
        from app.domain.schemas.extensions import SkillLocalProbePolicyUpdate
        from app.services.skill_local_probe import SkillLocalProbeService

        probe_service = SkillLocalProbeService(
            db, runtime.workspace_id, runtime.actor_id, runtime.settings or get_settings()
        )
        if name == "get_local_probe_policy":
            view = probe_service.get_policy()
            return runtime._success(
                view.model_dump(mode="json"),
                {"tool": name},
                [],
            )
        runtime._require_provider_manage()
        view = probe_service.update_policy(
            SkillLocalProbePolicyUpdate(
                enabled=bool(arguments.get("enabled")),
                allowed_roots=[
                    str(item)
                    for item in (arguments.get("allowed_roots") or [])
                    if isinstance(item, str) and item.strip()
                ],
            )
        )
        return runtime._success(
            view.model_dump(mode="json"),
            {"tool": name, "mutated": True},
            [],
        )
    if name == "refresh_mcp_server":
        runtime._require_provider_manage()
        server_id = str(arguments.get("server_id") or "").strip()
        if not server_id:
            raise AppError(422, "invalid_tool_arguments", "server_id is required")
        snapshot = runtime.extensions.refresh_server(server_id)
        return runtime._success(
            {
                "server_id": server_id,
                "snapshot": snapshot.model_dump(mode="json"),
            },
            {"tool": name, "server_id": server_id, "mutated": True},
            [],
        )
    if name == "update_skill_manifest":
        runtime._require_provider_manage()
        from app.domain.schemas.extensions import SkillUpdateRequest, SkillView

        skill_id = str(arguments.get("skill_id") or "").strip()
        manifest = arguments.get("manifest")
        if not skill_id or not isinstance(manifest, dict):
            raise AppError(
                422,
                "invalid_tool_arguments",
                "skill_id and manifest are required",
            )
        try:
            payload = SkillUpdateRequest(
                name=(str(arguments.get("name") or "").strip() if arguments.get("name") else None),
                source=str(arguments.get("source") or "agent_manifest_update").strip(),
                version=str(arguments.get("version") or "1.0.0").strip(),
                manifest=manifest,
            )
        except Exception as exc:
            raise AppError(
                422,
                "invalid_tool_arguments",
                f"Skill manifest failed validation: {exc}",
            ) from exc
        skill = runtime.extensions.update_skill(skill_id, payload)
        return runtime._success(
            SkillView.model_validate(skill).model_dump(mode="json"),
            {
                "tool": name,
                "skill_id": skill_id,
                "mutated": True,
                "reauthorization_required": True,
            },
            [],
        )
    raise AppError(404, "unknown_management_tool", f"Unknown management tool: {name}")
