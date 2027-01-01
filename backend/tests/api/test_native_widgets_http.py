import json

from app.providers.ports.model import ProviderStreamEvent
from app.services.chat import ChatService
from app.services.native_widgets import describe, show


class WidgetProvider:
    available = remote_capability = supports_structured_chat = supports_agent_tools = True
    provider_id = "stub-provider"
    model_id = "stub-model"
    thinking_mode = "off"
    actual_reasoning_effort = None
    search_route = "disabled"
    last_usage = {}

    def stream_chat(self, messages, **kwargs):
        if messages[-1].role != "tool":
            commands = [
                ("show_native_widget", {"widget": "connector.manager", "state_mode": "snapshot"}),
                ("show_native_widget", {"widget": "model.settings"}),
                ("propose_memory_draft", {"operation": "CREATE", "title": "复习偏好", "content": "我每天晚上复习半小时。", "auto_commit": False}),
            ]
            yield ProviderStreamEvent("tool_calls", tool_calls=[
                {"id": f"widget-{index}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
                for index, (name, args) in enumerate(commands)
            ])
            yield ProviderStreamEvent("completed", finish_reason="tool_calls")
        else:
            yield ProviderStreamEvent("text_delta", content="请查看设置并确认记忆变更。")
            yield ProviderStreamEvent("completed", finish_reason="stop")


def test_widget_stream_history_and_memory_confirm(client, register_user, auth_headers, monkeypatch):
    from app.api.routers import chat as router
    from app.services.chat_service_factory import build_agent_tool_runtime

    def factory(db, context, settings, **kwargs):
        service = ChatService(db, context.workspace_id, context.principal.user_id, WidgetProvider(), settings=settings)
        service._build_fast_preface_provider = lambda: None
        service.agent_tool_runtime = build_agent_tool_runtime(db, context, settings)
        return service

    monkeypatch.setattr(router, "service", factory)
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    sid = client.post("/api/v1/sessions", headers=headers, json={"title": "原生控件"}).json()["id"]
    from app.core.database import SessionLocal
    from app.domain.models import ChatSession, WorkspaceSetting

    with SessionLocal() as db:
        db.get(ChatSession, sid).memory_enabled = True
        policy = db.query(WorkspaceSetting).filter_by(workspace_id=workspace, key="memory.shared_policy").one_or_none()
        if policy is None:
            db.add(WorkspaceSetting(workspace_id=workspace, key="memory.shared_policy", value={"workspace_enabled": True, "auto_confirm_all": False}))
        else:
            policy.value = {**(policy.value or {}), "workspace_enabled": True, "workspace_recall_enabled": True, "auto_confirm_all": False}
        db.commit()
    reply = client.post(f"/api/v1/sessions/{sid}/messages/stream", headers=headers,
                        json={"content": "检查连接、调整模型，保存记忆前请我确认。\n我每天晚上复习半小时。", "agent_mode": True})
    assert reply.status_code == 200, reply.text
    events = [json.loads(line[5:]) for line in reply.text.splitlines() if line.startswith("data:")]
    assert events[-1]["type"] == "message.completed", reply.text[-3000:]
    streamed = [event["payload"]["part"] for event in events if event.get("payload", {}).get("part", {}).get("type") == "widget"]
    assert {part["data"]["widget"] for part in streamed} == {"connector.manager", "model.settings", "memory.diff"}, reply.text[-8000:]
    mid = events[-1]["message_id"]
    items = client.get(f"/api/v1/sessions/{sid}/messages", headers=headers).json()["items"]
    history = next(item for item in items if item["id"] == mid)
    assert {part["id"] for part in history["parts"] if part["type"] == "widget"} == {part["id"] for part in streamed}
    replay = client.get(f"/api/v1/sessions/{sid}/messages/{mid}/events", headers=headers)
    assert replay.status_code == 200
    assert any(event.get("payload", {}).get("part", {}).get("type") == "widget" for event in replay.json())
    draft_id = next(part["data"]["resource"]["draft_id"] for part in streamed if part["data"]["widget"] == "memory.diff")
    path = f"/api/v1/memory/drafts/{draft_id}"
    assert client.get(path, headers=headers).json()["status"] == "PENDING"
    other_token, other_workspace, _, _ = register_user()
    other_headers = auth_headers(other_token, other_workspace)
    assert client.get(path, headers=other_headers).status_code in {403, 404}
    assert client.post(f"{path}/decision", headers=other_headers, json={"decision": "commit"}).status_code in {403, 404}
    applied = client.post(f"{path}/decision", headers=headers, json={"decision": "commit"})
    assert applied.status_code == 200, applied.text
    repeated = client.post(f"{path}/decision", headers=headers, json={"decision": "commit"})
    assert repeated.json()["result_memory_id"] == applied.json()["result_memory_id"]
    assert client.get(path, headers=headers).json()["status"] == "COMMITTED"


def test_native_widget_tools_reject_arbitrary_properties():
    import pytest
    from app.core.errors import AppError

    with pytest.raises(AppError):
        show(None, None, "workspace", "user", {"widget": "model.settings", "url": "https://example.com"})
    with pytest.raises(AppError):
        describe("model.settings", "snapshot")
    assert describe("memory.diff", "transaction", draft_id="draft") == {
        "widget": "memory.diff", "version": 1, "state_mode": "transaction", "resource": {"draft_id": "draft"},
    }
    _, enable_meta = show(None, None, "workspace", "user", {"widget": "memory.policy", "intent": "enable"}, session_id="s-1")
    assert enable_meta["native_widget"]["resource"] == {"session_id": "s-1", "intent": "enable"}
    _, default_meta = show(None, None, "workspace", "user", {"widget": "memory.policy"}, session_id="s-1")
    assert default_meta["native_widget"]["resource"] == {"session_id": "s-1"}
