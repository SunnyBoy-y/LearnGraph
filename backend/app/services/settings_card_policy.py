"""Configuration tools replaced by user-operated reply cards."""

CARD_ACTIONS = {
    "memory.policy": {"update_memory_policy"},
    "models.functional_defaults": {"set_functional_model_default"},
    "provider.configuration": {
        "create_provider", "update_provider", "delete_provider", "rotate_provider_secret",
        "put_model_capabilities", "set_model_enabled", "set_models_enabled",
        "update_provider_balance_query_config", "configure_dashscope_balance",
        "verify_provider_declaration",
    },
    "billing.configuration": {"upsert_manual_price", "remove_manual_price", "update_alert_email_config", "test_alert_email"},
    "extensions.configuration": {"toggle_plugin", "update_skill_manifest", "update_local_probe_policy", "component_register_manifest", "component_authorize"},
}
CARD_FOR_TOOL = {name: card for card, tools in CARD_ACTIONS.items() for name in tools}
