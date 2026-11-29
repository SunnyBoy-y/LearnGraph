import json

from app.providers.ports.model import ProviderStreamEvent
from app.services.chat import ChatService


class SettingsProvider:
    available = remote_capability = supports_structured_chat = supports_agent_tools = True
    provider_id = "stub-provider"
    model_id = "stub-model"
    thinking_mode = "off"
    actual_reasoning_effort = None
    search_route = "disabled"
    last_usage = {}

    def stream_chat(self, messages, **kwargs):
        if messages[-1].role != "tool":
            yield ProviderStreamEvent("tool_calls", tool_calls=[{
                "id": "present-1", "type": "function", "function": {"name": "settings_present", "arguments": json.dumps({
                    "keys": ["appearance.theme", "chat.suggested_prompts"],
                    "suggested_values": {"appearance.theme": "dark", "chat.suggested_prompts": "false"},
                })},
            }])
            yield ProviderStreamEvent("completed", finish_reason="tool_calls")
        else:
            yield ProviderStreamEvent("text_delta", content="可以在这里调整设置。")
            yield ProviderStreamEvent("completed", finish_reason="stop")


def control(client, headers, key):
    return client.get("/api/v1/settings/native", headers=headers, params={"keys": key}).json()[0]


def test_native_settings_stream_history_apply_and_conflict(client, register_user, auth_headers, monkeypatch):
    from app.api.routers import chat as router
    from app.services.chat_service_factory import build_agent_tool_runtime

    def factory(db, context, settings, **kwargs):
        service = ChatService(db, context.workspace_id, context.principal.user_id, SettingsProvider(), settings=settings)
        service._build_fast_preface_provider = lambda: None
        service.agent_tool_runtime = build_agent_tool_runtime(db, context, settings)
        names = {item["function"]["name"] for item in service.agent_tool_runtime.definitions(agent_mode_enabled=True, web_search_enabled=False)}
        assert {"settings_search", "settings_read", "settings_present"} <= names
        assert "update_setting" not in names
        return service

    monkeypatch.setattr(router, "service", factory)
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    assert client.put("/api/v1/settings/ui.preferences", headers=headers, json={"value": {"theme": "light", "colorTheme": "forest"}}).status_code == 200
    sid = client.post("/api/v1/sessions", headers=headers, json={"title": "原生设置"}).json()["id"]
    reply = client.post(f"/api/v1/sessions/{sid}/messages/stream", headers=headers, json={"content": "切换深色模式", "agent_mode": True})
    assert reply.status_code == 200, reply.text
    events = [json.loads(line[5:]) for line in reply.text.splitlines() if line.startswith("data:")]
    assert events[-1]["type"] == "message.completed", reply.text[-3000:]
    widget = next(event["payload"]["part"] for event in events if event.get("payload", {}).get("part", {}).get("type") == "widget")
    assert widget["data"]["resource"] == {"keys": ["appearance.theme", "chat.suggested_prompts"], "suggested_values": {"appearance.theme": "dark"}}
    assert widget["data"]["widget"] == "native_settings"
    history = client.get(f"/api/v1/sessions/{sid}/messages", headers=headers).json()["items"]
    assert any(part["id"] == widget["id"] for item in history for part in item["parts"])
    entry = control(client, headers, "appearance.theme")
    assert entry["value"] == "light"
    path = "/api/v1/settings/native/appearance.theme"
    applied = client.put(path, headers=headers, json={"value": "dark", "revision": entry["revision"]})
    assert applied.json()["value"] == {"theme": "dark", "colorTheme": "forest"}
    assert control(client, headers, "appearance.theme")["value"] == "dark"
    assert client.put(path, headers=headers, json={"value": "light", "revision": entry["revision"]}).status_code == 409
    assert client.put(path, headers=headers, json={"value": "something", "revision": "missing"}).status_code == 422
    assert client.put("/api/v1/settings/native/sandbox.egress", headers=headers, json={"value": True, "revision": "missing"}).status_code == 404
    audits = client.get("/api/v1/audit", headers=headers, params={"action": "settings.update"}).json()
    assert sum(event["resource_id"] == "ui.preferences" for event in audits) == 2
    assert len(client.get(f"/api/v1/sessions/{sid}/messages", headers=headers).json()["items"]) == len(history)


def test_budget_uses_shared_policy_and_model_rejects_unknown(client, register_user, auth_headers):
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    path = "/api/v1/settings/native/usage.daily_budget"
    assert control(client, headers, "usage.daily_budget")["value"] is None
    result = client.put(path, headers=headers, json={"value": "50.25", "revision": "missing"})
    assert result.status_code == 200, result.text
    policies = client.get("/api/v1/usage/budget-policies?currency=CNY", headers=headers).json()
    assert policies[0]["period"] == "calendar_day_utc"
    assert float(policies[0]["hard_limit"]) == 50.25
    entry = control(client, headers, "usage.daily_budget")
    result = client.put(f"/api/v1/usage/budget-policies/{policies[0]['id']}", headers=headers, json={"name": "原有策略", "currency": "CNY", "hard_limit": "75"})
    assert result.status_code == 200, result.text
    assert client.put(path, headers=headers, json={"value": "20", "revision": entry["revision"]}).status_code == 409
    from app.core.database import SessionLocal
    from app.domain.models import ProviderConfig

    with SessionLocal() as db:
        provider = ProviderConfig(workspace_id=workspace, display_name="测试供应商", provider_type="openai_compatible", enabled=True,
                                  capabilities={"provider_role": "model", "default_model": "test/chat", "discovered_model_ids": ["test/chat", "disabled"], "model_states": {"disabled": False}})
        db.add(provider)
        db.commit()
        provider_id = provider.id
    model = control(client, headers, "models.default_chat")
    assert model["options"][0]["value"] == ""
    assert len(model["options"]) == 2
    model_path = "/api/v1/settings/native/models.default_chat"
    assert client.put(model_path, headers=headers, json={"value": "foreign|unknown", "revision": model["revision"]}).status_code == 422
    selected = client.put(model_path, headers=headers, json={"value": model["options"][1]["value"], "revision": model["revision"]})
    assert selected.json()["value"]["chat"] == {"provider_id": provider_id, "model_id": "test/chat"}


def test_read_only_native_settings_cannot_apply(client, register_user, auth_headers, monkeypatch):
    from app.api import deps
    from app.api.routers import audit_settings

    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    original = audit_settings.NativeSettings
    monkeypatch.setattr(audit_settings, "NativeSettings", lambda db, wid, actor, can_manage: original(db, wid, actor, False))
    assert control(client, headers, "appearance.theme")["editable"] is False
    assert control(client, headers, "appearance.color_theme")["editable"] is False
    assert client.put("/api/v1/settings/native/appearance.theme", headers=headers, json={"value": "dark", "revision": "missing"}).status_code == 403
    assert client.put("/api/v1/settings/native/appearance.color_theme", headers=headers, json={"value": "ocean", "revision": "missing"}).status_code == 403


def test_color_theme_native_setting_search_present_and_apply(client, register_user, auth_headers):
    from app.core.database import SessionLocal
    from app.services.native_settings import NativeSettings

    token, workspace, user_id, _ = register_user()
    headers = auth_headers(token, workspace)
    with SessionLocal() as db:
        native = NativeSettings(db, workspace, user_id, True)
        by_accent = [item["key"] for item in native.search("主题色")]
        by_palette = [item["key"] for item in native.search("配色")]
        assert "appearance.color_theme" in by_accent
        assert {"appearance.theme", "appearance.color_theme"} <= set(by_palette)
        _, meta = native.run_tool("settings_present", {
            "keys": ["appearance.theme", "appearance.color_theme"],
            "suggested_values": {"appearance.theme": "dark", "appearance.color_theme": "#FF6600"},
        })
        assert meta["native_widget"]["resource"] == {
            "keys": ["appearance.theme", "appearance.color_theme"],
            "suggested_values": {"appearance.theme": "dark", "appearance.color_theme": "#ff6600"},
        }

    assert client.put("/api/v1/settings/ui.preferences", headers=headers, json={"value": {"theme": "dark", "colorTheme": "forest"}}).status_code == 200
    entry = control(client, headers, "appearance.color_theme")
    assert entry["component"] == "color_theme_picker"
    assert entry["value"] == "forest"
    assert entry["custom_color"] == "#2563eb"

    path = "/api/v1/settings/native/appearance.color_theme"
    applied_preset = client.put(path, headers=headers, json={"value": "ocean", "revision": entry["revision"]})
    assert applied_preset.status_code == 200, applied_preset.text
    assert applied_preset.json()["value"] == {"theme": "dark", "colorTheme": "ocean"}

    updated = control(client, headers, "appearance.color_theme")
    assert updated["value"] == "ocean"
    applied_custom = client.put(path, headers=headers, json={"value": "#FF6600", "revision": updated["revision"]})
    assert applied_custom.status_code == 200, applied_custom.text
    assert applied_custom.json()["value"] == {"theme": "dark", "colorTheme": "custom", "customColor": "#ff6600"}

    after_custom = control(client, headers, "appearance.color_theme")
    assert after_custom["value"] == "custom"
    assert after_custom["custom_color"] == "#ff6600"
    assert client.put(path, headers=headers, json={"value": "violet", "revision": updated["revision"]}).status_code == 409
    assert client.put(path, headers=headers, json={"value": "#12345", "revision": after_custom["revision"]}).status_code == 422
    assert client.put(path, headers=headers, json={"value": "neon", "revision": after_custom["revision"]}).status_code == 422
