"""Exercise skill selection through the real chat transport, without a remote LLM."""

import json
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.core.database import SessionLocal
from app.domain.extension_models import SkillRecord
from app.providers.ports.model import ProviderStreamEvent
from app.services.chat import ChatService
from app.services.sandbox import SandboxAgentWorkspaceService
from app.services.skill_package import official_skill_spec


class CapturingProvider:
    available = supports_structured_chat = supports_agent_tools = True
    remote_capability = False
    provider_id = model_id = "skill-routing-test"
    thinking_mode = "off"
    actual_reasoning_effort = None
    search_route = "disabled"
    last_usage = {}

    def __init__(self):
        self.requests = []

    def stream_chat(self, messages, **options):
        self.requests.append({
            "content": [message.content or "" for message in messages],
            "policies": [message.content or "" for message in messages if message.role == "system"],
            "evidence": [message.content or "" for message in messages
                         if message.role == "user" and message.context_kind == "turn_evidence"],
            "tools": {tool["function"]["name"] for tool in options.get("tools") or []},
        })
        yield ProviderStreamEvent("text_delta", content="Routing captured.")
        yield ProviderStreamEvent("completed", finish_reason="stop")


@pytest.fixture
def conversation(client, register_user, auth_headers, monkeypatch):
    from app.api.routers import chat as router
    from app.services.chat_service_factory import build_agent_tool_runtime

    provider = CapturingProvider()

    def build(db, context, settings, **options):
        runtime = build_agent_tool_runtime(db, context, settings)
        runtime.sandbox = SimpleNamespace(
            agent_tool_definitions=SandboxAgentWorkspaceService.agent_tool_definitions,
        )
        runtime.sandbox_authorized = True
        service = ChatService(db, context.workspace_id, context.principal.user_id, provider,
                              settings=settings, agent_tool_runtime=runtime,
                              retry_delays=(0,), retry_jitter_ratio=0)
        service._build_fast_preface_provider = lambda: None
        return service

    monkeypatch.setattr(router, "service", build)
    token, workspace, *_ = register_user("skill-routing")
    headers = auth_headers(token, workspace)
    session = client.post("/api/v1/sessions", headers=headers,
                          json={"title": "Skill-driven research"}).json()["id"]
    return provider, headers, workspace, session


def _send(client, conversation, content, *, agent_mode=True):
    _, headers, _, session = conversation
    response = client.post(f"/api/v1/sessions/{session}/messages/stream", headers=headers,
                           json={"content": content, "agent_mode": agent_mode})
    assert response.status_code == 200 and "message.completed" in response.text, response.text[-2000:]
    return [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith("data:")]


def test_natural_research_request_loads_skill_and_tools_through_chat_and_retry(client, conversation):
    provider, headers, workspace, session = conversation
    events = _send(client, conversation, "请调研三种数据库，整理限制并给出有依据的比较。")
    with SessionLocal() as db:
        skill = db.scalar(select(SkillRecord).where(
            SkillRecord.workspace_id == workspace,
            SkillRecord.skill_key == "subagent-orchestration",
        ))
        assert skill.manifest_json["auto_activate_on_match"] is True
        body = skill.instructions_markdown
    required = set(official_skill_spec("subagent-orchestration").required_tools)
    assert body and any(body in content for content in provider.requests[-1]["policies"])
    assert not any(
        body in json.loads(line).get("content", "")
        for content in provider.requests[-1]["evidence"]
        for line in content.splitlines() if line.startswith("{")
    )
    assert required <= provider.requests[-1]["tools"]

    message_id = next(event["message_id"] for event in reversed(events)
                      if event["type"] == "message.completed")
    response = client.post(f"/api/v1/sessions/{session}/messages/{message_id}/retry",
                           headers=headers, json={"agent_mode": True})
    assert response.status_code == 200 and "message.completed" in response.text, response.text[-2000:]
    assert any(body in content for content in provider.requests[-1]["policies"])
    assert required <= provider.requests[-1]["tools"]

    _send(client, conversation, "解释一下闭包")
    assert "sandbox_subagent" not in provider.requests[-1]["tools"]
    assert not any(body in content for content in provider.requests[-1]["content"])


@pytest.mark.parametrize(("content", "agent_mode"), [
    ("请调研三种数据库，但不要使用多智能体。", True),
    ("请调研三种数据库并比较各自限制。", False),
])
def test_transport_respects_opt_out_and_non_agent_mode(client, conversation, content, agent_mode):
    provider, *_ = conversation
    _send(client, conversation, content, agent_mode=agent_mode)
    assert provider.requests
    assert "sandbox_subagent" not in provider.requests[-1]["tools"]
