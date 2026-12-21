from __future__ import annotations

from typing import TYPE_CHECKING, Any

from app.core.config import get_settings
from app.core.errors import AppError

if TYPE_CHECKING:
    from app.services.agent_runtime import AgentToolRuntime


def manage_component(
    runtime: AgentToolRuntime,
    name: str,
    arguments: dict[str, Any],
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    from app.domain.models import PluginRecord
    from app.domain.schemas.components import (
        ComponentAuthorizationRequest,
        ComponentManifestImportRequest,
    )
    from app.repositories.domain import PluginRepository

    runtime._require_component_manage()
    service = runtime._component_service()

    if name == "component_register_manifest":
        manifest_payload = arguments.get("manifest")
        if not isinstance(manifest_payload, dict):
            raise AppError(
                422,
                "invalid_tool_arguments",
                "manifest must be a JSON object",
            )
        try:
            payload = ComponentManifestImportRequest.model_validate(manifest_payload)
        except Exception as exc:  # pydantic validation details
            raise AppError(
                422,
                "invalid_tool_arguments",
                f"manifest failed validation: {exc}",
            ) from exc
        plugin, manifest, reauth_required, reasons, checks = service.register(payload)
        return runtime._success(
            {
                "plugin_id": plugin.id,
                "manifest_version_id": manifest.id,
                "component_id": manifest.component_id,
                "version": manifest.version,
                "display_name": manifest.display_name,
                "renderer": manifest.renderer,
                "reauthorization_required": reauth_required,
                "reauthorization_reasons": reasons,
                "checks": [
                    {
                        "check_type": check.check_type,
                        "status": check.status,
                        "executor": check.executor,
                    }
                    for check in checks
                ],
                "next_step": (
                    "Call component_authorize with this plugin_id and "
                    "manifest_version_id to authorize it in this workspace."
                ),
            },
            {"tool": name, "component_id": manifest.component_id},
            [],
        )

    if name == "component_authorize":
        from app.domain.schemas.management import PluginToggleRequest
        from app.services.management import PluginService

        plugin_id = str(arguments.get("plugin_id") or "").strip()
        manifest_version_id = str(arguments.get("manifest_version_id") or "").strip()
        if not plugin_id or not manifest_version_id:
            raise AppError(
                422,
                "invalid_tool_arguments",
                "plugin_id and manifest_version_id are required",
            )
        scope = arguments.get("scope")
        auth_request = ComponentAuthorizationRequest(
            manifest_version_id=manifest_version_id,
            scope=scope if isinstance(scope, str) else "current_workspace",
        )
        authorization = service.authorize(plugin_id, auth_request)
        # Authorizing also enables the plugin so the Agent can publish it
        # without a separate enable step; assert_can_enable is enforced
        # inside PluginService.toggle for trusted_component plugins.
        enable_flag = arguments.get("enable")
        should_enable = enable_flag if isinstance(enable_flag, bool) else True
        enable_status: dict[str, Any] = {"plugin_enabled": None, "plugin_status": None}
        if should_enable:
            plugin_service = PluginService(
                runtime.extensions.db,
                runtime.workspace_id,
                runtime.actor_id,
            )
            toggled = plugin_service.toggle(plugin_id, PluginToggleRequest(enabled=True))
            enable_status = {
                "plugin_enabled": bool(toggled.enabled),
                "plugin_status": toggled.status,
            }
        return runtime._success(
            {
                "authorization_id": authorization.id,
                "status": authorization.status,
                "manifest_version_id": authorization.manifest_version_id,
                "scope": authorization.scope,
                **enable_status,
                "next_step": (
                    "The component is authorized and enabled. Emit it via "
                    "canvas_emit_trusted_component using its component_id as "
                    "component_type. Third-party artifacts render as a safe "
                    "sandbox_artifact downgrade until the isolated browser "
                    "renderer is configured."
                ),
            },
            {"tool": name, "plugin_id": plugin_id},
            [],
        )

    if name == "component_list":
        plugin_id = arguments.get("plugin_id")
        plugins_repo = PluginRepository(runtime.extensions.db, runtime.workspace_id)
        query = plugins_repo.query().where(PluginRecord.plugin_type == "trusted_component")
        if isinstance(plugin_id, str) and plugin_id.strip():
            query = query.where(PluginRecord.id == plugin_id.strip())
        plugins = list(runtime.extensions.db.scalars(query).all())
        items: list[dict[str, Any]] = []
        for plugin in plugins:
            manifest = service.manifests.current(plugin)
            authorization = service.authorizations.active_for_plugin(plugin.id)
            health = service.checks.latest(plugin.id, manifest.id, "health") if manifest is not None else None
            items.append(
                {
                    "plugin_id": plugin.id,
                    "component_id": plugin.plugin_key,
                    "name": plugin.name,
                    "version": plugin.version,
                    "enabled": bool(plugin.enabled),
                    "status": plugin.status,
                    "manifest_version_id": manifest.id if manifest else None,
                    "renderer": manifest.renderer if manifest else None,
                    "source": manifest.source if manifest else None,
                    "authorized": authorization is not None,
                    "authorization_status": (authorization.status if authorization else None),
                    "health_status": health.status if health else None,
                    "ready_to_publish": (
                        authorization is not None
                        and manifest is not None
                        and health is not None
                        and health.status == "passed"
                    ),
                }
            )
        return runtime._success(
            {"components": items, "count": len(items)},
            {"tool": name, "count": len(items)},
            [],
        )

    raise AppError(404, "unknown_tool", f"Unknown component admin tool: {name}")


def execute(
    runtime: AgentToolRuntime,
    name: str,
    arguments: dict[str, Any],
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    from pydantic import SecretStr

    from app.domain.schemas.management import (
        ProviderCreateRequest,
        ProviderModelCapabilityUpdateRequest,
        ProviderSecretRotateRequest,
        ProviderUpdateRequest,
    )
    from app.providers.catalog import provider_type_spec
    from app.services.secret_references import SecretReferenceService

    service = runtime._provider_service()
    secret_refs = SecretReferenceService(
        runtime.extensions.db,
        runtime.workspace_id,
        runtime.actor_id,
        runtime.settings or get_settings(),
    )
    if name == "list_providers":
        role_filter = arguments.get("role")
        secret_meta = service.secret_metadata()
        items = []
        for provider in service.list():
            capabilities = dict(provider.capabilities or {})
            role = capabilities.get("provider_role")
            if not role:
                spec = provider_type_spec(provider.provider_type)
                role = spec.role if spec is not None else None
            if isinstance(role_filter, str) and role_filter.strip():
                if role != role_filter.strip():
                    continue
            items.append(
                runtime._provider_public_view(
                    provider,
                    secret_meta.get(provider.id),
                )
                | {"role": role}
            )
        return runtime._success(
            {"providers": items, "count": len(items)},
            {"tool": name, "count": len(items)},
            [],
        )
    if name == "list_provider_models":
        provider_id = str(arguments.get("provider_id") or "").strip()
        if not provider_id:
            raise AppError(422, "invalid_tool_arguments", "provider_id is required")
        result = service.models(provider_id)
        return runtime._success(result, {"tool": name, "provider_id": provider_id}, [])
    if name == "get_model_capabilities":
        provider_id = str(arguments.get("provider_id") or "").strip()
        model_id = str(arguments.get("model_id") or "").strip()
        if not provider_id or not model_id:
            raise AppError(
                422,
                "invalid_tool_arguments",
                "provider_id and model_id are required",
            )
        result = service.model_capabilities(provider_id, model_id)
        return runtime._success(
            result,
            {"tool": name, "provider_id": provider_id, "model_id": model_id},
            [],
        )
    if name == "get_secret_store_status":
        result = service.secret_store_status()
        return runtime._success(result, {"tool": name}, [])
    if name == "create_provider":
        runtime._require_provider_manage()
        payload = ProviderCreateRequest(
            display_name=str(arguments.get("display_name") or "").strip(),
            provider_type=str(arguments.get("provider_type") or "").strip(),
            base_url=(
                str(arguments["base_url"]).strip() if isinstance(arguments.get("base_url"), str) else None
            ),
            api_key=(
                SecretStr(
                    secret_refs.resolve(
                        str(arguments["secret_label"]),
                        purpose="provider_api_key",
                    )
                )
                if arguments.get("secret_label")
                else None
            ),
            capabilities=(
                arguments.get("capabilities") if isinstance(arguments.get("capabilities"), dict) else {}
            ),
        )
        provider = service.create(payload)
        secret_meta = service.secret_metadata().get(provider.id)
        return runtime._success(
            runtime._provider_public_view(provider, secret_meta),
            {"tool": name, "provider_id": provider.id, "mutated": True},
            [],
        )
    if name == "update_provider":
        runtime._require_provider_manage()
        provider_id = str(arguments.get("provider_id") or "").strip()
        if not provider_id:
            raise AppError(422, "invalid_tool_arguments", "provider_id is required")
        update_fields = {
            key: arguments[key]
            for key in (
                "enabled",
                "base_url",
                "default_model",
                "default_image_generation_model_id",
                "default_transcription_model_id",
                "default_realtime_transcription_model_id",
                "default_vision_model_id",
            )
            if key in arguments and arguments[key] is not None
        }
        payload = ProviderUpdateRequest(**update_fields)
        provider = service.update(provider_id, payload)
        secret_meta = service.secret_metadata().get(provider.id)
        return runtime._success(
            runtime._provider_public_view(provider, secret_meta),
            {"tool": name, "provider_id": provider.id, "mutated": True},
            [],
        )
    if name == "rotate_provider_secret":
        runtime._require_provider_manage()
        provider_id = str(arguments.get("provider_id") or "").strip()
        secret_label = arguments.get("secret_label")
        if not provider_id or not isinstance(secret_label, str) or not secret_label.strip():
            raise AppError(
                422,
                "invalid_tool_arguments",
                "provider_id and secret_label are required",
            )
        api_key = secret_refs.resolve(
            secret_label,
            purpose="provider_api_key",
        )
        result = service.rotate_secret(
            provider_id,
            ProviderSecretRotateRequest(api_key=SecretStr(api_key)),
        )
        # rotate_secret returns lifecycle metadata without plaintext.
        safe = {
            key: result.get(key)
            for key in (
                "provider_id",
                "status",
                "secret_version",
                "key_version",
                "rotated_at",
                "revoked_at",
            )
        }
        return runtime._success(
            safe,
            {"tool": name, "provider_id": provider_id, "mutated": True},
            [],
        )
    if name == "delete_provider":
        runtime._require_provider_manage()
        provider_id = str(arguments.get("provider_id") or "").strip()
        if not provider_id:
            raise AppError(422, "invalid_tool_arguments", "provider_id is required")
        result = service.delete(provider_id)
        return runtime._success(
            result,
            {"tool": name, "provider_id": provider_id, "mutated": True},
            [],
        )
    if name == "put_model_capabilities":
        runtime._require_provider_manage()
        provider_id = str(arguments.get("provider_id") or "").strip()
        model_id = str(arguments.get("model_id") or "").strip()
        if not provider_id or not model_id:
            raise AppError(
                422,
                "invalid_tool_arguments",
                "provider_id and model_id are required",
            )
        capability_fields = {
            key: arguments[key]
            for key in (
                "reasoning_efforts",
                "thinking_mapping",
                "default_thinking_mode",
                "thinking_required",
                "reasoning_parameter",
                "hosted_web_search",
                "hosted_web_fetch",
                "hosted_image_search",
                "supports_image_input",
                "supports_video_input",
                "supports_structured_output",
                "supports_agent_tools",
                "context_window_tokens",
                "context_limit_tokens",
                "max_output_tokens",
                "image_input_mode",
                "default_search_route",
            )
            if key in arguments and arguments[key] is not None
        }
        payload = ProviderModelCapabilityUpdateRequest(**capability_fields)
        result = service.update_model_capabilities(provider_id, model_id, payload)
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
    if name == "refresh_provider_models":
        runtime._require_provider_manage()
        provider_id = str(arguments.get("provider_id") or "").strip()
        if not provider_id:
            raise AppError(422, "invalid_tool_arguments", "provider_id is required")
        result = service.refresh_models(provider_id)
        return runtime._success(
            result,
            {
                "tool": name,
                "provider_id": provider_id,
                "mutated": True,
            },
            [],
        )
    if name == "probe_provider":
        provider_id = str(arguments.get("provider_id") or "").strip()
        if not provider_id:
            raise AppError(422, "invalid_tool_arguments", "provider_id is required")
        result = service.probe_connectivity(provider_id)
        return runtime._success(
            result,
            {"tool": name, "provider_id": provider_id},
            [],
        )
    if name == "verify_provider_declaration":
        runtime._require_provider_manage()
        provider_id = str(arguments.get("provider_id") or "").strip()
        status = str(arguments.get("status") or "").strip()
        if not provider_id or not status:
            raise AppError(
                422,
                "invalid_tool_arguments",
                "provider_id and status are required",
            )
        result = service.update_declaration_status(provider_id, status)
        return runtime._success(
            result,
            {
                "tool": name,
                "provider_id": provider_id,
                "mutated": True,
            },
            [],
        )
    if name == "validate_provider_default_models":
        repair = arguments.get("repair") is True
        if repair:
            runtime._require_provider_manage()
        provider_id = (
            str(arguments["provider_id"]).strip()
            if isinstance(arguments.get("provider_id"), str) and arguments["provider_id"].strip()
            else None
        )
        result = service.validate_default_models(provider_id, repair=repair)
        return runtime._success(
            result,
            {"tool": name, "provider_id": provider_id, "repair": repair},
            [],
        )
    if name == "configure_dashscope_balance":
        runtime._require_provider_manage()
        provider_id = str(arguments.get("provider_id") or "").strip()
        secret_label = arguments.get("secret_label")
        if not provider_id or not isinstance(secret_label, str) or not secret_label.strip():
            raise AppError(
                422,
                "invalid_tool_arguments",
                "provider_id and secret_label are required",
            )
        result = service.configure_balance_credential(provider_id, secret_label)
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
    raise AppError(404, "unknown_provider_tool", f"Unknown provider tool: {name}")
