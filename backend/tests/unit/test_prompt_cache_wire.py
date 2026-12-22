from datetime import datetime, timedelta, timezone
import json
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest

from app.core.config import Settings
from app.providers.ports.model import ProviderChatMessage
from app.providers.remote.codex import CodexCredentials
from app.providers.remote.codex_provider import CODEX_BASE_INSTRUCTIONS, CodexResponsesProvider
from app.providers.remote.openai import OpenAIResponsesProvider
from app.services.chat import ChatService


@pytest.mark.parametrize("codex", [False, True], ids=["openai-responses", "codex-login"])
def test_chat_prefix_survives_provider_recreation_and_turn_changes(monkeypatch, codex):
    requests = []
    state = {"clock": datetime(2026, 12, 6, tzinfo=timezone.utc), "style": "first"}
    monkeypatch.setattr("app.services.chat.utc_now", lambda: state["clock"])

    def handle(request):
        requests.append((json.loads(request.content), request.headers))
        completed = {"type": "response.completed", "response": {
            "output": [], "status": "completed",
            "usage": {"input_tokens": 1400, "output_tokens": 4, "input_tokens_details": {"cached_tokens": 1024}},
        }}
        return httpx.Response(200, text=f"data: {json.dumps(completed)}\n\n")

    assistant = ProviderChatMessage("assistant", response_items=[
        {"type": "reasoning", "id": "rs_test", "encrypted_content": "opaque-provider-item", "summary": []},
        {"type": "function_call", "call_id": "call_test", "name": "read_file", "arguments": "{}"},
    ])
    history = [ProviderChatMessage("user", "Earlier question"), assistant,
               ProviderChatMessage("tool", "Result", tool_call_id="call_test")]

    def turn(session_id, question, actor_id="user"):
        kwargs = dict(provider_id="provider", model_id="gpt-6.2-sol", api_key="fixture",
                      transport=httpx.MockTransport(handle))
        if codex:
            provider = CodexResponsesProvider(**kwargs, provider_type="codex_chatgpt",
                base_url="https://chatgpt.com/backend-api/codex",
                credentials=CodexCredentials("access", "refresh", account_id="account"))
        else:
            provider = OpenAIResponsesProvider(**kwargs, base_url="https://api.openai.com/v1")
        service = ChatService(None, "workspace", actor_id, provider, settings=Settings(_env_file=None))
        monkeypatch.setattr(service.sessions, "require", lambda *_: SimpleNamespace(session_kind="normal", context_capsule={}, title="Fixture", id="session"))
        monkeypatch.setattr(service, "_session_timeline", lambda *_: [])
        monkeypatch.setattr(service, "_latest_prefix_summary", lambda *_: None)
        monkeypatch.setattr(service, "_structured_history_messages", lambda *_, **__: history)
        monkeypatch.setattr(service, "_style_instruction_parts", lambda: ("stable persona", state["style"]))
        monkeypatch.setattr(service, "_authorized_context", lambda *_, **__: f"retrieval: {question}")
        monkeypatch.setattr(service, "_build_v2_memory_context", lambda *_, **__: (None, {}))
        monkeypatch.setattr(service, "_is_im_channel_session", lambda *_: False)
        messages, _ = service._build_structured_messages(session_id, question)
        list(provider.stream_chat(messages))
        assert provider.last_usage["cached_input_tokens"] == 1024

    turn("session-one", "Question A")
    state.update(clock=state["clock"] + timedelta(seconds=30), style="second")
    turn("session-one", "Question B")
    turn("session-two", "Question B")
    turn("session-one", "Question B", actor_id="another-user")
    (first, first_headers), (second, second_headers), (other, other_headers), (another_actor, _) = requests
    assert first["prompt_cache_key"] == second["prompt_cache_key"]
    assert "session-one" not in first["prompt_cache_key"]
    assert another_actor["prompt_cache_key"] != first["prompt_cache_key"]
    assert first["input"][:6] == second["input"][:6]
    assert first["input"][0]["role"] == "developer"
    assert first["input"][3:5] == assistant.response_items
    assert first["input"][5]["call_id"] == "call_test"
    assert second["input"][-1]["content"] == "Question B"
    assert second["input"][-2]["role"] == "user"
    assert "00:00:30" in second["input"][-2]["content"]
    assert "00:00:30" not in json.dumps(second.get("instructions"))
    if codex:
        assert "prompt_cache_breakpoint" not in json.dumps(first["input"])
        assert other["prompt_cache_key"] != second["prompt_cache_key"]
        assert first_headers["session-id"] == second_headers["session-id"] == first["prompt_cache_key"]
        assert other_headers["session-id"] != second_headers["session-id"]
        assert first["instructions"] == second["instructions"] == CODEX_BASE_INSTRUCTIONS
        assert "second" in second["input"][6]["content"][0]["text"]
    else:
        assert first["prompt_cache_options"] == {"mode": "implicit"}
        assert first["input"][1]["content"][0]["prompt_cache_breakpoint"] == {"mode": "explicit"}
        assert other["prompt_cache_key"] == second["prompt_cache_key"]
        assert "second" in second["instructions"]
        assert "second" not in json.dumps(second["input"])


@pytest.mark.parametrize("base_url,model,has_routing_key", [
    ("https://api.openai.com/v1", "gpt-5.5", True),
    ("https://relay.invalid/v1", "gpt-6.2-sol", False),
])
def test_new_cache_fields_are_not_sent_to_older_models_or_relays(base_url, model, has_routing_key):
    provider = OpenAIResponsesProvider(provider_id="channel", model_id=model, api_key="fixture", base_url=base_url)
    provider.bind_prompt_cache_scope("workspace", "user", "session")
    context = provider._response_chat_context([
        ProviderChatMessage("system", "policy"),
        ProviderChatMessage("system", "runtime", context_kind="turn_runtime_policy"),
        ProviderChatMessage("user", "question"),
    ])
    payload = provider._apply_call_options(context, responses=True)
    assert [item["role"] for item in payload["input"]] == ["system", "system", "user"]
    assert ("prompt_cache_key" in payload) is has_routing_key
    assert "prompt_cache_options" not in payload
    assert "instructions" not in payload


@pytest.mark.parametrize("origin", ["https://relay.invalid/v1", "https://other.invalid/custom/v1"])
def test_verified_relay_uses_a_stable_key_without_public_api_cache_fields(origin):
    bodies = []

    def handle(request):
        bodies.append(json.loads(request.content))
        return httpx.Response(200, text='data: {"type":"response.completed","response":{"output":[]}}\n\n')

    for question in ("First", "Second"):
        provider = OpenAIResponsesProvider(provider_id="relay", model_id="gpt-6.2-sol", api_key="fixture", base_url=origin,
                                           transport=httpx.MockTransport(handle))
        provider.bind_prompt_cache_scope("workspace", "user", "session")
        list(provider.stream_chat([
            ProviderChatMessage("system", "stable policy"),
            ProviderChatMessage("system", f"runtime {question}", context_kind="turn_runtime_policy"),
            ProviderChatMessage("user", question),
        ]))
    assert bodies[0]["prompt_cache_key"] == bodies[1]["prompt_cache_key"]
    assert bodies[0]["input"][0] == bodies[1]["input"][0] == {
        "type": "message", "role": "system", "content": "stable policy",
    }
    assert all("prompt_cache_options" not in body and "instructions" not in body for body in bodies)


def test_relay_tool_registry_reordering_preserves_the_wire_prefix():
    requests = []

    def handle(request):
        requests.append(json.loads(request.content))
        event = {"type": "response.completed", "response": {"status": "completed", "output": []}}
        return httpx.Response(200, text=f"data: {json.dumps(event)}\n\n")

    def tool(name, properties):
        return {"type": "function", "function": {"name": name, "description": f"Use {name}",
            "parameters": {"type": "object", "properties": properties, "required": ["z", "a"]}}}

    props = {"z": {"type": "string", "enum": ["z", "a"]}, "a": {"type": "integer"}}
    reverse_props = dict(reversed(list(props.items())))
    variants = [[tool("zeta", props), tool("alpha", props)],
                [tool("alpha", reverse_props), tool("zeta", reverse_props)]]
    for tools in variants:
        provider = OpenAIResponsesProvider(provider_id="relay", model_id="gpt-6.2-sol", api_key="fixture",
            base_url="https://relay.invalid/v1", transport=httpx.MockTransport(handle))
        list(provider.stream_chat([ProviderChatMessage("user", "question")], tools=tools))

    assert json.dumps(requests[0]["tools"]) == json.dumps(requests[1]["tools"])
    assert [tool["name"] for tool in requests[0]["tools"]] == ["alpha", "zeta"]
    schema = requests[0]["tools"][0]["parameters"]
    assert schema["properties"] == props and schema["required"] == ["z", "a"]
    assert list(variants[0][0]["function"]["parameters"]["properties"]) == ["z", "a"]


def test_live_working_state_does_not_interrupt_compacted_history(monkeypatch):
    service = ChatService(None, "workspace", "user", None, settings=Settings(_env_file=None))
    state = {"note": "old state"}
    history = [ProviderChatMessage("user", "prior question"), ProviderChatMessage("assistant", "prior answer")]
    monkeypatch.setattr(service.sessions, "require", lambda *_: SimpleNamespace(session_kind="normal", context_capsule={}, title="Fixture", id="session"))
    monkeypatch.setattr(service, "_session_timeline", lambda *_: [])
    monkeypatch.setattr(service, "_latest_prefix_summary", lambda *_: (SimpleNamespace(summary="durable summary"), set()))
    monkeypatch.setattr(service, "_structured_history_messages", lambda *_, **__: history)
    monkeypatch.setattr(service, "_rehydration_note_for_session", lambda *_: state["note"])
    monkeypatch.setattr(service, "_style_instruction_parts", lambda: ("stable policy", ""))
    monkeypatch.setattr(service, "_authorized_context", lambda *_, **__: "")
    monkeypatch.setattr(service, "_build_v2_memory_context", lambda *_, **__: (None, {}))
    monkeypatch.setattr(service, "_is_im_channel_session", lambda *_: False)

    first, _ = service._build_structured_messages("session", "first question")
    state["note"] = "new state"
    second, _ = service._build_structured_messages("session", "second question")
    assert first[:-2] == second[:-2]
    assert second[-5].context_kind == "history_summary"
    assert second[-4:-2] == history
    assert second[-2].role == "user" and '"kind": "working_state"' in second[-2].content
    assert "new state" in second[-2].content and "old state" not in second[-2].content
    assert second[-1].content == "second question"


def test_relay_replays_durable_user_time_and_preserves_private_evidence_boundary(monkeypatch):
    timeline = []
    sent_at = datetime(2026, 12, 6, 16, 1, tzinfo=timezone(timedelta(hours=8)))
    scope = str(uuid4())

    def build(question, when, evidence="", *, replay_time=True):
        provider = OpenAIResponsesProvider(provider_id="relay", base_url="https://relay.invalid/v1",
            model_id="gpt-6.2-sol", api_key="fixture",
            capabilities={"prompt_cache_replay_turn_time": True} if replay_time else None)
        service = ChatService(None, "workspace", "user", provider, settings=Settings(_env_file=None))
        monkeypatch.setattr(service.sessions, "require", lambda *_: SimpleNamespace(session_kind="normal", context_capsule={}, title="Fixture", id="session"))
        monkeypatch.setattr(service, "_session_timeline", lambda *_: timeline)
        monkeypatch.setattr(service, "_latest_prefix_summary", lambda *_: None)
        monkeypatch.setattr(service, "_style_instruction_parts", lambda: ("stable policy", ""))
        monkeypatch.setattr(service, "_authorized_context", lambda *_, **__: evidence)
        monkeypatch.setattr(service, "_build_v2_memory_context", lambda *_, **__: (None, {}))
        monkeypatch.setattr(service, "_is_im_channel_session", lambda *_: False)
        service.prompt_timezone = "Asia/Shanghai"
        messages, _ = service._build_structured_messages(scope, question, user_sent_at=when)
        return provider._response_chat_context(messages)["input"]

    first = build("What is today's date?", sent_at)
    assert "2026-12-06T08:01:00+00:00" in first[-1]["content"]
    timeline.append(SimpleNamespace(id="first", role="user", status="completed", parts=[], provider_trace={},
        content="What is today's date?", created_at=sent_at.astimezone(timezone.utc).replace(tzinfo=None)))
    second = build("And tomorrow?", sent_at + timedelta(minutes=2), evidence="temporary private retrieval")
    assert second[:len(first)] == first
    assert "08:03:00" in second[-1]["content"]
    assert "temporary private retrieval" in second[-2]["content"]
    third = build("Do not use my past chats. Say hello.", sent_at + timedelta(minutes=3))
    assert all("temporary private retrieval" not in item["content"] and "08:01:00" not in item["content"] for item in third)
    assert timeline[0].content == "What is today's date?"

    default = build("And tomorrow?", sent_at + timedelta(minutes=2), replay_time=False)
    assert default[-1]["content"] == "And tomorrow?"
    assert default[-2]["role"] == "user" and "宿主时钟" in default[-2]["content"]
    assert not any("user_turn_sent_at_utc" in item["content"] for item in default)


def test_wire_diagnostics_compare_across_providers_without_exposing_inputs():
    scope = str(uuid4())

    def handle(_request):
        event = {"type": "response.completed", "response": {"status": "completed", "output": [],
            "usage": {"input_tokens": 200, "output_tokens": 3}}}
        return httpx.Response(200, text=f"data: {json.dumps(event)}\n\n")

    def send(model, question, *, extra=False):
        provider = OpenAIResponsesProvider(provider_id="channel", model_id=model, api_key="secret-fixture",
            base_url="https://api.openai.com/v1", transport=httpx.MockTransport(handle))
        provider.bind_prompt_cache_scope("workspace", "user", scope)
        messages = [ProviderChatMessage("system", "private policy"), ProviderChatMessage("user", question)]
        if extra:
            messages += [ProviderChatMessage("assistant", "private answer"), ProviderChatMessage("user", "follow up")]
        list(provider.stream_chat(messages))
        return provider.last_prompt_cache_diagnostics, provider.last_usage

    first, _ = send("gpt-5.6-sol", "private question")
    second, usage = send("gpt-5.6-sol", "private question", extra=True)
    third, _ = send("gpt-6.2-sol", "edited question")
    assert first == {"input_items": 2, "compared": False}
    assert second["shared_input_items"] == 2 and second["changes"] == []
    assert third["shared_input_items"] == 1 and {"route", "input", "cache_options"} <= set(third["changes"])
    assert "private" not in json.dumps([first, second, third]) and "secret-fixture" not in json.dumps([first, second, third])
    assert "cached_input_tokens" not in usage
