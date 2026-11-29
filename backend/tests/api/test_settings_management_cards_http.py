import json

from app.providers.ports.model import ProviderStreamEvent
from app.services.chat import ChatService
from app.services.settings_card_policy import CARD_ACTIONS, CARD_FOR_TOOL


class CardProvider:
    available = remote_capability = supports_structured_chat = supports_agent_tools = True
    provider_id = "stub-provider"
    model_id = "stub-model"
    thinking_mode = "off"
    actual_reasoning_effort = None
    search_route = "disabled"
    last_usage = {}

    def stream_chat(self, messages, **kwargs):
        if messages[-1].role == "tool":
            yield ProviderStreamEvent("text_delta", content="请在卡片中配置。")
            yield ProviderStreamEvent("completed", finish_reason="stop")
            return
        yield ProviderStreamEvent("tool_calls", tool_calls=[
            {"id": f"config-{index}", "type": "function", "function": {
                "name": "show_native_widget", "arguments": json.dumps({"widget": widget}),
            }} for index, widget in enumerate(CARD_ACTIONS)
        ])
        yield ProviderStreamEvent("completed", finish_reason="tool_calls")


def test_settings_cards_stream_without_write_and_block_old_tools(client, register_user, auth_headers, monkeypatch):
    from app.api.routers import chat as router
    from app.services.chat_service_factory import build_agent_tool_runtime

    def factory(db, context, settings, **kwargs):
        service = ChatService(db, context.workspace_id, context.principal.user_id, CardProvider(), settings=settings)
        service._build_fast_preface_provider = lambda: None
        runtime = service.agent_tool_runtime = build_agent_tool_runtime(db, context, settings)
        names = {row["function"]["name"] for row in runtime.definitions(
            agent_mode_enabled=True, web_search_enabled=False, activated_capabilities={"runtime"},
        )}
        assert "show_native_widget" in names
        assert not (names & CARD_FOR_TOOL.keys())
        for name in CARD_FOR_TOOL:
            output, meta, urls = runtime.execute({"function": {"name": name, "arguments": "{}"}},
                allowed_domains=[], chat_session_id="session", disclosed_tool_names={name})
            assert "settings_card_required" in output
            assert not meta.get("mutated") and not urls
        return service

    monkeypatch.setattr(router, "service", factory)
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    sid = client.post("/api/v1/sessions", headers=headers, json={"title": "设置卡片"}).json()["id"]
    policy_path = "/api/v1/memory/policy"
    before = client.get(policy_path, headers=headers, params={"session_id": sid}).json()
    reply = client.post(f"/api/v1/sessions/{sid}/messages/stream", headers=headers,
                        json={"content": "显示五类设置卡片", "agent_mode": True})
    assert reply.status_code == 200, reply.text
    events = [json.loads(line[5:]) for line in reply.text.splitlines() if line.startswith("data:")]
    assert events[-1]["type"] == "message.completed", reply.text[-4000:]
    parts = [event["payload"]["part"] for event in events if event.get("payload", {}).get("part", {}).get("type") == "widget"]
    widgets = {part["data"]["widget"]: part["data"] for part in parts}
    assert set(widgets) == CARD_ACTIONS.keys()
    assert widgets["memory.policy"]["resource"] == {"session_id": sid}
    assert len(widgets["models.functional_defaults"]["resource"]["keys"]) == 6
    assert all(widget.get("snapshot") is None for widget in widgets.values())
    for name in ("provider.configuration", "billing.configuration", "extensions.configuration"):
        assert "resource" not in widgets[name]
    history = client.get(f"/api/v1/sessions/{sid}/messages", headers=headers).json()["items"]
    assert {part["id"] for message in history for part in message["parts"] if part["type"] == "widget"} == {part["id"] for part in parts}
    share = client.post(f"/api/v1/sessions/{sid}/shares", headers=headers, json={})
    assert share.status_code == 200, share.text
    public = client.get(f"/api/v1/share/{share.json()['token']}")
    assert public.status_code == 200, public.text
    public_parts = [part for message in public.json()["messages"] for part in message["parts"]]
    shared_widgets = [part for part in public_parts if part["type"] == "widget"]
    assert len(shared_widgets) == len(widgets)
    assert all(part["data"].get("degraded") and "resource" not in part["data"] for part in shared_widgets)
    assert sid not in public.text
    assert client.get(policy_path, headers=headers, params={"session_id": sid}).json() == before
    saved = client.put(policy_path, headers=headers, json={"session_id": sid, "workspace_enabled": True,
        "workspace_learning_enabled": False, "session_enabled": True, "session_recall_enabled": False})
    assert saved.status_code == 200, saved.text
    assert saved.json()["workspace_enabled"] is True
    assert saved.json()["effective_recall_enabled"] is False
    assert saved.json()["effective_learning_enabled"] is False
    other_token, other_workspace, _, _ = register_user()
    other_headers = auth_headers(other_token, other_workspace)
    assert client.put(policy_path, headers=other_headers, json={"session_id": sid, "session_enabled": False}).status_code in {403, 404}


def test_functional_card_rejects_wrong_role_and_preserves_other_defaults(client, register_user, auth_headers):
    from app.core.database import SessionLocal
    from app.domain.models import ProviderConfig

    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    with SessionLocal() as db:
        vision = ProviderConfig(workspace_id=workspace, display_name="Vision", provider_type="openai_compatible_vision", enabled=True,
            capabilities={"provider_role": "vision", "default_vision_model_id": "vision-one", "discovered_model_ids": ["disabled"], "model_states": {"disabled": False}})
        search = ProviderConfig(workspace_id=workspace, display_name="Search", provider_type="anysearch", enabled=True,
            capabilities={"provider_role": "search"})
        db.add_all([vision, search]); db.commit()
        vision_id, search_id = vision.id, search.id
    setting = "/api/v1/settings/native"

    def entry(key):
        response = client.get(setting, headers=headers, params={"keys": key})
        assert response.status_code == 200
        return response.json()[0]

    vkey, skey = "models.default_vision", "models.default_search"
    vision_entry = entry(vkey)
    assert [option["value"] for option in vision_entry["options"]] == ["", f"{vision_id}|vision-one"]
    assert client.put(f"{setting}/{vkey}", headers=headers, json={"value": f"{search_id}|default", "revision": vision_entry["revision"]}).status_code == 422
    assert client.put(f"{setting}/{vkey}", headers=headers, json={"value": f"{vision_id}|vision-one", "revision": vision_entry["revision"]}).status_code == 200
    search_entry = entry(skey)
    saved = client.put(f"{setting}/{skey}", headers=headers, json={"value": f"{search_id}|default", "revision": search_entry["revision"]})
    assert saved.status_code == 200, saved.text
    assert saved.json()["value"] == {"vision": {"provider_id": vision_id, "model_id": "vision-one"}, "search": {"provider_id": search_id, "model_id": "default"}}
    assert client.put(f"{setting}/{vkey}", headers=headers, json={"value": "", "revision": vision_entry["revision"]}).status_code == 409
    assert client.put(f"{setting}/{vkey}", headers=headers, json={"value": "", "revision": entry(vkey)["revision"]}).json()["value"] == {"search": {"provider_id": search_id, "model_id": "default"}}
