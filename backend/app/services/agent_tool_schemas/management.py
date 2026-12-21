from typing import Any

from .base import function_definition


def component_admin_tool_definitions(*, can_manage_providers: bool) -> list[dict[str, Any]]:
    """Trusted-component Manifest admin tools. Gated by workspace.manage
    (the same flag that gates Provider write tools), so they only register
    when the Agent is acting for a workspace manager. All writes delegate
    to ComponentService, which performs Schema guards, hashing, audit and
    re-authorization — the Agent never touches the catalog directly.
    """
    if not can_manage_providers:
        return []
    return [
        {
            "type": "function",
            "function": {
                "name": "component_register_manifest",
                "description": (
                    "Register a third-party trusted component Manifest in "
                    "this workspace. The server runs static Schema guards, "
                    "records signature/package-hash status and a health check, "
                    "then returns the plugin_id + manifest_version_id. The "
                    "component_id must not collide with the 8 built-in "
                    "component identities. After registration, call "
                    "component_authorize to authorize this version before it "
                    "can be published. Requires workspace.manage. Third-party "
                    "components render in the isolated browser sandbox; "
                    "until that renderer is configured, published artifacts "
                    "are delivered as a safe sandbox_artifact downgrade."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "manifest": {
                            "type": "object",
                            "description": (
                                "Full ComponentManifestImportRequest body: "
                                "component_id, version, display_name, "
                                "renderer (sandbox for third-party), source, "
                                "package_hash, data_schema, event_schema, "
                                "permissions, size_limits, example_data."
                            ),
                        }
                    },
                    "required": ["manifest"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "component_authorize",
                "description": (
                    "Authorize the current Manifest version of a registered "
                    "component for this workspace, and enable the plugin so it "
                    "can be published. Requires workspace.manage. Must be "
                    "called after component_register_manifest (or after a "
                    "version/permission change that supersedes the old grant). "
                    "Built-in components are authorized by the system and "
                    "cannot be authorized through this tool. Set enable=false "
                    "to authorize without enabling."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "plugin_id": {"type": "string"},
                        "manifest_version_id": {"type": "string"},
                        "scope": {
                            "type": "string",
                            "enum": ["current_workspace"],
                            "default": "current_workspace",
                        },
                        "enable": {
                            "type": "boolean",
                            "default": True,
                            "description": "Also enable the plugin after authorizing.",
                        },
                    },
                    "required": ["plugin_id", "manifest_version_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "component_list",
                "description": (
                    "List trusted-component plugins registered in this "
                    "workspace, with their current manifest and authorization "
                    "status. Read-only; use it to decide whether a component "
                    "needs authorization or is ready to publish. Pass a "
                    "plugin_id to restrict to one plugin."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "plugin_id": {
                            "type": "string",
                            "description": "Optional; omit to list all components.",
                        }
                    },
                    "additionalProperties": False,
                },
            },
        },
    ]


def provider_tool_definitions(*, can_manage_providers: bool) -> list[dict[str, Any]]:
    """D-084: discover model/provider capabilities; manage when authorized."""

    definitions: list[dict[str, Any]] = [
        {
            "type": "function",
            "function": {
                "name": "list_providers",
                "description": (
                    "List Providers configured in this workspace (model, search, "
                    "fetch, transcription, image, etc.). Never returns API keys — "
                    "only masked metadata, health, and declared capabilities."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "role": {
                            "type": "string",
                            "description": (
                                "Optional filter: model | image_generation | vision | "
                                "search | image_search | fetch | memory | "
                                "transcription"
                            ),
                        }
                    },
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "list_provider_models",
                "description": (
                    "Discover or list models for one Provider. Non-model roles "
                    "return a clear error. Use before choosing thinking/search/vision."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "provider_id": {"type": "string"},
                    },
                    "required": ["provider_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "get_model_capabilities",
                "description": (
                    "Read the saved capability snapshot for a model "
                    "(reasoning efforts, search route, image input, etc.). "
                    "Works on every discovery-capable Provider role: chat "
                    "model, image generation, vision, transcription, "
                    "embedding."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "provider_id": {"type": "string"},
                        "model_id": {"type": "string"},
                    },
                    "required": ["provider_id", "model_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "get_secret_store_status",
                "description": (
                    "Read Secret Store availability and active key version. "
                    "Never returns secrets."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "probe_provider",
                "description": (
                    "Run a non-destructive connectivity check for one Provider. "
                    "For chat / image / vision Providers this lists models via "
                    "the official GET /models endpoint (zero-cost; it never "
                    "generates content). For search / fetch / "
                    "memory Providers it runs their role-specific health probe. "
                    "It never enables a Provider, changes its status, or "
                    "disables same-role peers."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "provider_id": {"type": "string"},
                    },
                    "required": ["provider_id"],
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "validate_provider_default_models",
                "description": (
                    "Audit the default model of one or every discovery-capable "
                    "Provider: a default is consistent when it names a model "
                    "present in the latest discovery snapshot and that model is "
                    "enabled. Pass repair=true (requires workspace.manage) to "
                    "move broken defaults to the first enabled model. "
                    "Read-only when repair is false."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "provider_id": {"type": "string"},
                        "repair": {
                            "type": "boolean",
                            "default": False,
                            "description": "Fix broken defaults (workspace.manage required).",
                        },
                    },
                    "additionalProperties": False,
                },
            },
        },
    ]
    if not can_manage_providers:
        return definitions
    definitions.extend(
        [
            {
                "type": "function",
                "function": {
                    "name": "refresh_provider_models",
                    "description": (
                        "Force a fresh model-discovery snapshot for one Provider "
                        "and prune stale model entries: models no longer reported "
                        "are dropped, new models are enabled by default, and the "
                        "role-specific default model is repaired if it pointed at "
                        "a missing or disabled model. Requires workspace.manage."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "provider_id": {"type": "string"},
                        },
                        "required": ["provider_id"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "verify_provider_declaration",
                    "description": (
                        "Confirm or re-flag a Provider's declared capabilities: "
                        "unverified_user_input (default), user_confirmed (the "
                        "workspace owner reviewed the declared role and "
                        "capabilities), or verified_by_probe (a live probe "
                        "matched the declaration). Requires workspace.manage."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "provider_id": {"type": "string"},
                            "status": {
                                "type": "string",
                                "enum": [
                                    "unverified_user_input",
                                    "user_confirmed",
                                    "verified_by_probe",
                                ],
                            },
                        },
                        "required": ["provider_id", "status"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "configure_dashscope_balance",
                    "description": (
                        "Associate an Aliyun AccessKey secret label with a "
                        "DashScope Provider so get_provider_balance can query "
                        "the account balance through the BSS OpenAPI. The label "
                        "must resolve (purpose aliyun_access_key) to JSON with "
                        "access_key_id and access_key_secret. Only the label is "
                        "stored; the plaintext is never returned. Requires "
                        "workspace.manage."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "provider_id": {"type": "string"},
                            "secret_label": {
                                "type": "string",
                                "description": "Opaque secret://workspace/... label injected by the trusted UI.",
                            },
                        },
                        "required": ["provider_id", "secret_label"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "create_provider",
                    "description": (
                        "Create a Provider configuration in this workspace. "
                        "Requires workspace.manage. Credentials may only be supplied "
                        "through a trusted-UI secret label; values are never readable."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "display_name": {"type": "string"},
                            "provider_type": {"type": "string"},
                            "base_url": {"type": "string"},
                            "secret_label": {
                                "type": "string",
                                "description": "Opaque secret://workspace/... label injected by the trusted UI.",
                            },
                            "capabilities": {"type": "object"},
                        },
                        "required": ["display_name", "provider_type"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "update_provider",
                    "description": (
                        "Update enablement, base_url, default models, or headers. "
                        "Requires workspace.manage."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "provider_id": {"type": "string"},
                            "enabled": {"type": "boolean"},
                            "base_url": {"type": "string"},
                            "default_model": {"type": "string"},
                            "default_image_generation_model_id": {"type": "string"},
                            "default_transcription_model_id": {"type": "string"},
                            "default_realtime_transcription_model_id": {
                                "type": "string"
                            },
                            "default_vision_model_id": {"type": "string"},
                        },
                        "required": ["provider_id"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "rotate_provider_secret",
                    "description": (
                        "Replace a Provider credential from a trusted-UI secret label. "
                        "Requires workspace.manage. The key is never returned."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "provider_id": {"type": "string"},
                            "secret_label": {
                                "type": "string",
                                "description": "Opaque secret://workspace/... label injected by the trusted UI.",
                            },
                        },
                        "required": ["provider_id", "secret_label"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "delete_provider",
                    "description": (
                        "Permanently delete a Provider and its encrypted secret. "
                        "Requires workspace.manage. Confirm with the user first."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "provider_id": {"type": "string"},
                        },
                        "required": ["provider_id"],
                        "additionalProperties": False,
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "put_model_capabilities",
                    "description": (
                        "Create or replace a model capability snapshot "
                        "(thinking, search, image input). Requires workspace.manage. "
                        "Works on every discovery-capable Provider role; on "
                        "non-chat roles the snapshot is stored as per-model "
                        "metadata and does not affect chat reasoning."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "provider_id": {"type": "string"},
                            "model_id": {"type": "string"},
                            "reasoning_efforts": {
                                "type": "array",
                                "items": {
                                    "type": "string",
                                    "enum": ["low", "medium", "high", "xhigh", "max"],
                                },
                            },
                            "thinking_mapping": {
                                "type": "object",
                                "properties": {
                                    level: {
                                        "anyOf": [
                                            {"type": "string"},
                                            {"type": "integer", "minimum": 1},
                                            {"type": "boolean"},
                                            {"type": "null"},
                                        ]
                                    }
                                    for level in (
                                        "off",
                                        "low",
                                        "medium",
                                        "high",
                                        "xhigh",
                                        "max",
                                    )
                                },
                                "additionalProperties": False,
                            },
                            "default_thinking_mode": {
                                "type": "string",
                                "enum": ["off", "low", "medium", "high", "xhigh", "max"],
                            },
                            "thinking_required": {"type": "boolean"},
                            "reasoning_parameter": {
                                "type": "string",
                                "enum": [
                                    "reasoning_effort",
                                    "reasoning.effort",
                                    "enable_thinking",
                                    "thinking_budget",
                                    "thinking",
                                ],
                            },
                            "hosted_web_search": {"type": "boolean"},
                            "hosted_web_fetch": {"type": "boolean"},
                            "hosted_image_search": {"type": "boolean"},
                            "supports_image_input": {"type": "boolean"},
                            "supports_video_input": {"type": "boolean"},
                            "supports_structured_output": {"type": "boolean"},
                            "supports_agent_tools": {"type": "boolean"},
                            "context_window_tokens": {
                                "type": "integer",
                                "minimum": 8000,
                                "maximum": 10000000,
                            },
                            "context_limit_tokens": {
                                "type": "integer",
                                "minimum": 8000,
                                "maximum": 10000000,
                            },
                            "max_output_tokens": {
                                "type": "integer",
                                "minimum": 1,
                                "maximum": 1000000,
                            },
                            "image_input_mode": {
                                "type": "string",
                                "enum": ["native", "external_vision", "auto"],
                            },
                            "default_search_route": {
                                "type": "string",
                                "enum": [
                                    "disabled",
                                    "model_native",
                                    "external",
                                    "local",
                                    "auto",
                                ],
                            },
                        },
                        "required": ["provider_id", "model_id"],
                        "additionalProperties": False,
                    },
                },
            },
        ]
    )
    return definitions


def management_tool_definitions(*, can_manage_providers: bool) -> list[dict[str, Any]]:
    """Workspace control-plane tools; destructive account/storage actions omitted."""

    definitions: list[dict[str, Any]] = [
        function_definition(
            "list_settings",
            "List every Agent-visible workspace setting with defaults, risk, and current value.",
            {},
        ),
        function_definition(
            "get_setting",
            "Read one Agent-visible workspace setting and its schema metadata.",
            {"key": {"type": "string", "minLength": 1, "maxLength": 120}},
            required=["key"],
        ),
        function_definition(
            "rename_conversation",
            "Rename the current conversation or another authorized conversation.",
            {
                "title": {"type": "string", "minLength": 1, "maxLength": 240},
                "session_id": {"type": "string", "minLength": 1, "maxLength": 36},
            },
            required=["title"],
        ),
        function_definition(
            "get_provider_balance",
            "Query configured balance/quota metadata for one Provider. Never returns a key.",
            {"provider_id": {"type": "string", "minLength": 1, "maxLength": 36}},
            required=["provider_id"],
        ),
        function_definition(
            "get_provider_balance_query_config",
            "Read a Provider's custom balance-query configuration. Secret variable values are omitted.",
            {"provider_id": {"type": "string", "minLength": 1, "maxLength": 36}},
            required=["provider_id"],
        ),
        function_definition(
            "get_alert_email_config",
            "Read masked email-alert configuration. SMTP password is never returned.",
            {},
        ),
        function_definition(
            "get_functional_model_defaults",
            "Read default Provider/model routing for chat, vision, ASR, image generation, search, fetch.",
            {},
        ),
        function_definition(
            "list_secret_labels",
            "List safe secret labels that can be injected into Provider updates. Never returns secret values or fingerprints.",
            {},
        ),
        function_definition(
            "list_budget_policies",
            "List workspace token-cost budget policies with their scope, period, limits, and enabled state.",
            {"currency": {"type": "string", "enum": ["USD", "CNY"]}},
        ),
        function_definition(
            "get_budget_status",
            "Read the current spending vs. limit status of every workspace budget policy.",
            {"currency": {"type": "string", "enum": ["USD", "CNY"]}},
        ),
        function_definition(
            "list_budget_alerts",
            "List workspace budget alerts (soft/hard threshold hits) and whether each is acknowledged.",
            {"currency": {"type": "string", "enum": ["USD", "CNY"]}},
        ),
        function_definition(
            "list_manual_prices",
            "List workspace-defined manual model prices that override catalog defaults.",
            {"currency": {"type": "string", "enum": ["USD", "CNY"]}},
        ),
        function_definition(
            "get_usage_summary",
            "Read persisted token and cost usage aggregates (optional provider/model/feature filter).",
            {
                "currency": {"type": "string", "enum": ["USD", "CNY"]},
                "provider_id": {"type": "string", "maxLength": 80},
                "model_id": {"type": "string", "maxLength": 160},
                "feature": {"type": "string", "maxLength": 80},
            },
        ),
        function_definition(
            "list_usage_events",
            "List persisted usage events (optional provider/model/feature filter). Returns the most recent events first.",
            {
                "currency": {"type": "string", "enum": ["USD", "CNY"]},
                "provider_id": {"type": "string", "maxLength": 80},
                "model_id": {"type": "string", "maxLength": 160},
                "feature": {"type": "string", "maxLength": 80},
                "limit": {"type": "integer", "minimum": 1, "maximum": 200},
            },
        ),
        function_definition(
            "get_memory_policy",
            "Read the workspace (and optional session) shared-memory policy: enabled, recall, and learning switches.",
            {
                "session_id": {"type": "string", "minLength": 1, "maxLength": 36},
            },
        ),
        function_definition(
            "list_plugins",
            "List workspace plugins (including trusted-component plugins) with their enabled state and status.",
            {},
        ),
        function_definition(
            "get_local_probe_policy",
            "Read the local Skill probe policy: whether local scanning is enabled and which roots are allowed.",
            {},
        ),
    ]
    if not can_manage_providers:
        return definitions
    definitions.extend(
        [
            function_definition(
                "set_model_enabled",
                "Enable or disable one configured Provider model.",
                {
                    "provider_id": {"type": "string"},
                    "model_id": {"type": "string"},
                    "enabled": {"type": "boolean"},
                },
                required=["provider_id", "model_id", "enabled"],
            ),
            function_definition(
                "update_provider_balance_query_config",
                "Set or clear a Provider's custom balance-query script and schedule. Existing trusted-UI variables are preserved and never exposed.",
                {
                    "provider_id": {"type": "string", "minLength": 1, "maxLength": 36},
                    "clear": {"type": "boolean"},
                    "enabled": {"type": "boolean"},
                    "template_id": {"type": ["string", "null"], "maxLength": 40},
                    "script": {"type": "string", "minLength": 1, "maxLength": 20000},
                    "timeout_seconds": {
                        "type": "number",
                        "minimum": 1,
                        "maximum": 60,
                    },
                    "auto_query_interval_minutes": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 1440,
                    },
                },
                required=["provider_id"],
            ),
            function_definition(
                "update_alert_email_config",
                "Update email-alert routing. Passwords cannot be supplied here; configure SMTP credentials in the trusted UI.",
                {
                    "enabled": {"type": "boolean"},
                    "smtp_host": {"type": "string", "maxLength": 255},
                    "smtp_port": {"type": "integer", "minimum": 1, "maximum": 65535},
                    "smtp_security": {
                        "type": "string",
                        "enum": ["ssl", "starttls", "none"],
                    },
                    "smtp_username": {"type": "string", "maxLength": 255},
                    "from_address": {"type": "string", "maxLength": 255},
                    "to_addresses": {
                        "type": "array",
                        "maxItems": 20,
                        "items": {"type": "string", "maxLength": 255},
                    },
                },
                required=[
                    "enabled",
                    "smtp_host",
                    "smtp_port",
                    "smtp_security",
                    "smtp_username",
                    "from_address",
                    "to_addresses",
                ],
            ),
            function_definition(
                "set_functional_model_default",
                "Set or clear the default Provider/model for a non-chat functional capability. Use settings_present for the workspace default chat model.",
                {
                    "capability": {
                        "type": "string",
                        "enum": [
                            "vision",
                            "transcription",
                            "image_generation",
                            "search",
                            "fetch",
                        ],
                    },
                    "provider_id": {"type": ["string", "null"]},
                    "model_id": {"type": ["string", "null"]},
                },
                required=["capability", "provider_id", "model_id"],
            ),
            function_definition(
                "set_models_enabled",
                "Enable or disable many models of one Provider at once. Works on every discovery-capable role (chat, image generation, vision, transcription, embedding). Requires workspace.manage.",
                {
                    "provider_id": {"type": "string"},
                    "states": {
                        "type": "object",
                        "description": "Mapping of model_id to a boolean enable flag.",
                    },
                },
                required=["provider_id", "states"],
            ),
            function_definition(
                "test_alert_email",
                "Send a test email through the configured SMTP alert configuration. Requires workspace.manage.",
                {},
            ),
            function_definition(
                "acknowledge_budget_alert",
                "Acknowledge a budget alert by id so it no longer surfaces as unhandled. Requires workspace.manage.",
                {"alert_id": {"type": "string", "minLength": 1, "maxLength": 36}},
                required=["alert_id"],
            ),
            function_definition(
                "upsert_manual_price",
                "Create or replace a workspace manual model price overriding the catalog. Requires workspace.manage.",
                {
                    "model_id": {"type": "string", "minLength": 1, "maxLength": 160},
                    "provider_id": {"type": "string", "minLength": 1, "maxLength": 80},
                    "currency": {"type": "string", "enum": ["USD", "CNY"]},
                    "input_per_million": {"type": "string"},
                    "cached_input_per_million": {
                        "type": ["string", "null"],
                    },
                    "output_per_million": {"type": "string"},
                    "fixed_per_call": {"type": "string"},
                    "cache_write_per_million": {"type": ["string", "null"]},
                    "rates_by_unit": {"type": "object", "additionalProperties": {"type": "string"}},
                    "conditions": {"type": "object", "additionalProperties": True},
                    "feature": {"type": "string"},
                },
                required=["provider_id", "model_id", "currency", "input_per_million", "output_per_million"],
            ),
            function_definition(
                "remove_manual_price",
                "Remove one workspace manual price by price_id. Requires workspace.manage.",
                {"price_id": {"type": "string", "minLength": 1, "maxLength": 160}},
                required=["price_id"],
            ),
            function_definition(
                "refresh_models_dev_snapshot",
                "Re-fetch the global models.dev snapshot. Requires system administrator permission and workspace.write.",
                {},
            ),
            function_definition(
                "update_memory_policy",
                "Change the workspace or a session shared-memory policy: enabled, recall, and learning switches. Requires workspace.manage.",
                {
                    "workspace_enabled": {"type": "boolean"},
                    "workspace_recall_enabled": {"type": "boolean"},
                    "workspace_learning_enabled": {"type": "boolean"},
                    "auto_confirm_all": {"type": "boolean"},
                    "session_id": {"type": "string", "minLength": 1, "maxLength": 36},
                    "session_enabled": {"type": "boolean"},
                    "session_recall_enabled": {"type": "boolean"},
                    "session_learning_enabled": {"type": "boolean"},
                },
            ),
            function_definition(
                "reindex_memory_embeddings",
                "Re-embed every active memory under the configured embedding model (best-effort). Requires workspace.manage.",
                {},
            ),
            function_definition(
                "toggle_plugin",
                "Enable or disable a workspace plugin by id. Requires workspace.manage.",
                {
                    "plugin_id": {"type": "string"},
                    "enabled": {"type": "boolean"},
                },
                required=["plugin_id", "enabled"],
            ),
            function_definition(
                "update_local_probe_policy",
                "Enable or disable local Skill probing and set the allowed scan roots. Requires workspace.manage.",
                {
                    "enabled": {"type": "boolean"},
                    "allowed_roots": {
                        "type": "array",
                        "maxItems": 20,
                        "items": {"type": "string", "minLength": 1, "maxLength": 1000},
                    },
                },
                required=["enabled"],
            ),
            function_definition(
                "refresh_mcp_server",
                "Re-discover the capability snapshot of a registered MCP server. Requires workspace.manage.",
                {
                    "server_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 36,
                    }
                },
                required=["server_id"],
            ),
            function_definition(
                "update_skill_manifest",
                "Update a declarative Skill's manifest (instructions, required tools, permissions, steps). Changing the manifest invalidates the skill's authorization. Requires workspace.manage.",
                {
                    "skill_id": {"type": "string", "minLength": 1, "maxLength": 36},
                    "name": {"type": "string", "minLength": 1, "maxLength": 160},
                    "source": {"type": "string", "minLength": 1, "maxLength": 255},
                    "version": {"type": "string", "minLength": 1, "maxLength": 80},
                    "manifest": {"type": "object"},
                },
                required=["skill_id", "manifest"],
            ),
        ]
    )
    return definitions
