from __future__ import annotations

import json
from threading import Barrier, Event, get_ident
from types import SimpleNamespace as NS
from unittest.mock import MagicMock

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.database import Base
from app.core.errors import AppError
from app.domain.extension_models import SkillTranslationCache
from app.domain.models import UsageEvent
from app.providers.ports.model import ProviderChatMessage, ProviderStreamEvent
from app.providers.remote.openai import ProviderHTTPError
from app.services import (
    agent_runtime, channel_task_runner, graph_cover_ai, im_commands, living_agent_creative,
    managed_agent_session, market_translation, skill_translation,
)
from app.services.chat import ChatService
from app.services.model_attempt import rejected_thinking_option
from app.services.model_history import model_identity
from app.services.stream_buffer import coalesce_deltas


def test_im_switch_requires_explicit_provider_for_same_name(monkeypatch):
    binding = NS(workspace_id="w", preferred_provider_id="b", preferred_model_id="model")
    monkeypatch.setattr(im_commands, "_record_audit", MagicMock())
    monkeypatch.setattr(im_commands, "list_workspace_chat_models",
                        lambda *_: [("a", "A", "model"), ("b", "B", "model")])
    db = MagicMock()
    assert im_commands.dispatch_im_command(db, binding, "/model").reply.count("（当前）") == 1
    assert "/model a:model" in im_commands.dispatch_im_command(db, binding, "/model model").reply
    assert binding.preferred_provider_id == "b"
    db.commit.assert_not_called()
    im_commands.dispatch_im_command(db, binding, "/model a:model")
    assert binding.preferred_provider_id == "a"


@pytest.mark.parametrize(("change", "native"), [
    ({}, True), ({"model_id": "different"}, False), ({"provider_id": "new"}, False),
    ({"connection_revision": "new"}, False), ({"model_id": ""}, False),
])
def test_history_requires_model_and_connection_match(change, native):
    service = object.__new__(ChatService)
    service.workspace_id = "w"
    service.model_provider = NS(provider_id="a", provider_type="openai_responses", model_id="m")
    service._session_timeline = lambda _: [NS(id="m", status="completed", role="assistant", content="answer", parts=[])]
    trace = {**model_identity(service.model_provider), **change}
    version = NS(id="v", message_id="m", provider_trace=trace, status="completed")
    part = NS(id="r", message_version_id="v", part_type="reasoning_content", status="completed", content="summary", data={})
    state = NS(message_version_id="v", provider_id="a", provider_type="openai_responses",
               response_items=[{"type": "reasoning"}], agent_response_items={})
    service.db = MagicMock()
    service.db.scalars.side_effect = [NS(all=lambda row=row: [row]) for row in (version, part, state)]
    message = service._structured_history_messages("s")[0]
    assert message.content == "answer"
    assert bool(message.reasoning_content) == bool(message.response_items) == native
    assert service.db.scalars.call_count == (3 if native else 2)


def test_checkpoint_from_different_model_loses_opaque_state():
    control = MagicMock(first_model=True, interactive=False, payload={}, scenes={})
    control.state = {
        "model_identity": {"model_id": "old", "provider_id": "other"},
        "messages": [{"role": "assistant", "content": "old", "reasoning_content": "reason",
                      "response_items": [{"type": "reasoning", "id": "old-id"}]}],
        "used_tokens": 0, "rounds_used": 0,
    }
    provider = MagicMock(remote_capability=False, provider_id="a", provider_type="chat", model_id="new", last_usage={})
    provider.stream_chat.return_value = [ProviderStreamEvent("completed")]
    list(managed_agent_session.DelegatedProvider(provider, control).stream_chat([ProviderChatMessage(role="user", content="go")]))
    old = provider.stream_chat.call_args.args[0][0]
    assert old.content == "old" and not old.reasoning_content and not old.response_items


def test_full_skill_translation_per_provider_force_refresh_and_rate_limit(monkeypatch):
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        service = object.__new__(skill_translation.SkillTranslationService)
        service.db, service.workspace_id, service.actor_id = db, "w", "u"
        service.settings, service.audit = MagicMock(), MagicMock()
        service.require_skill = lambda _: NS(id="id", content_hash="hash", kind="x", package_format="",
            locale_source="en", instructions_markdown="a" * 18000 + "\n```py\nskip_me()\n```\nEND_MARKER")
        provider = NS(available=True, remote_capability=True, model_id="same", provider_id="A", last_usage={})
        calls = []

        def generate(prompt, *_):
            text = json.loads(prompt.splitlines()[-1])["text"]
            calls.append(text)
            return {"translated_text": provider.provider_id + text}

        provider.generate_json = generate
        monkeypatch.setattr(skill_translation, "model_provider_for_workspace", lambda *args, **kwargs: provider)
        options = NS(target_locale="zh", source_path="SKILL.md", force=False)
        assert service.translate("id", options).translated_text.endswith("END_MARKER")
        assert "skip_me" not in "".join(calls)
        cached = service.translate("id", options)
        assert cached.cached and cached.usage_event_id
        provider.provider_id = "B"
        assert service.translate("id", options).translated_text.startswith("B")
        options.force = True
        assert not service.translate("id", options).cached
        assert len(list(db.scalars(select(SkillTranslationCache)))) == 2
        options.force = False
        provider.capabilities = {"connection_revision": "rotated"}
        assert not service.translate("id", options).cached
        assert len(list(db.scalars(select(UsageEvent)))) == len(calls)
        options.force = True
        provider.generate_json = MagicMock(side_effect=ProviderHTTPError("rate limit", status_code=429))
        provider.stream_answer = MagicMock()
        with pytest.raises(AppError):
            service.translate("id", options)
        provider.stream_answer.assert_not_called()
    engine.dispose()


def test_budget_and_batch_accounting(monkeypatch):
    provider = MagicMock(provider_id="a", model_id="m", remote_capability=True, supports_structured_chat=True,
                         last_usage={"input_tokens": 100, "output_tokens": 40})
    provider.stream_chat.return_value = [ProviderStreamEvent("text_delta", content="ok"), ProviderStreamEvent("completed")]
    monkeypatch.setattr(living_agent_creative, "model_provider_for_workspace", lambda *_, **kw: provider)
    assert living_agent_creative._call_workspace_llm(None, None, "w", "test") == ("ok", 140, "measured")
    provider.generate_json.return_value = {"translations": ["A", "B", "C"]}
    billing = MagicMock()
    result = market_translation.translate_document_fields(
        provider, billing, {"a": "1", "b": "2", "c": "3"}, "fr", feature="market_translation",
    )
    assert result == {"a": "A", "b": "B", "c": "C"}
    assert billing.preflight_model_call.call_count == billing.record_usage.call_count == provider.generate_json.call_count == 1


def test_cover_format_retry_creates_two_quotes_and_no_retry_on_timeout(monkeypatch):
    provider = MagicMock(available=True, provider_id="A", model_id="x", remote_capability=True)
    provider.generate_json.side_effect = ProviderHTTPError("unsupported response_format", status_code=400)
    provider.stream_answer.return_value = ['{"draft":"abc"}']
    provider.last_usage = {"input_tokens": 12, "output_tokens": 8}
    billing = MagicMock()
    billing.preflight_model_call.side_effect = [object(), object(), object()]
    monkeypatch.setattr("app.providers.factory.model_provider_for_workspace", lambda *_, **kw: provider)
    monkeypatch.setattr("app.services.billing.BillingService", lambda *_: billing)
    args = (MagicMock(), "w", "u", "query", graph_cover_ai.CoverDraft)
    graph_cover_ai.text_json_call(*args, feature="cover", provider_id="A", model_id="x")
    rows = billing.record_usage.call_args_list
    assert len(rows) == 2 and rows[0].args[0] is not rows[1].args[0]
    provider.generate_json.side_effect = TimeoutError()
    with pytest.raises(TimeoutError):
        graph_cover_ai.text_json_call(*args, feature="cover", provider_id="A", model_id="x")
    assert provider.stream_answer.call_count == 1
    assert billing.record_usage.call_count == 3


def test_buffer_close_interrupts_blocked_transport():
    started, release, closed = Event(), Event(), Event()

    def stream():
        try:
            yield ProviderStreamEvent("text_delta", content="A")
            started.set()
            release.wait(2)
        finally:
            closed.set()

    reader = coalesce_deltas(stream(), window_ms=20, count=2, on_idle=lambda: None, cancel_read=release.set)
    next(reader)
    assert started.wait(1)
    reader.close()
    assert closed.is_set()


def test_summary_and_thinking_fallback():
    assert not rejected_thinking_option(ProviderHTTPError("invalid schema", status_code=400))
    assert rejected_thinking_option(ProviderHTTPError("unknown enable_thinking", status_code=400))
    service = object.__new__(ChatService)
    class SummaryProvider:
        available = True
        provider_type = "test"
        provider_id = "test"
        remote_capability = True
        supports_sync_compaction = False
        last_usage = {"input_tokens": 999, "output_tokens": 7}

        def stream_chat(self, messages):
            self.last_usage = {"input_tokens": 123, "output_tokens": 50}
            yield ProviderStreamEvent("text_delta", content="summary")
            yield ProviderStreamEvent("completed")

    provider = SummaryProvider()
    service.model_provider, service.billing = provider, MagicMock()
    assert not service._can_sync_model_summarize()
    assert not service._summarize_prompt_with_model("test")
    provider.supports_sync_compaction = True
    assert service._summarize_prompt_with_model("test") == "summary"
    assert provider.last_usage["input_tokens"] == 999
    assert service.billing.preflight_model_call.call_args.kwargs["feature"] == "context_summary"
    assert service.billing.record_usage.call_args.kwargs["input_tokens"] == 123


@pytest.mark.parametrize(("configured", "effective"), [(0.1, 0.1), (0.75, 0.75), (0.95, 0.95), (1, 1)])
def test_status_matches_loop_threshold_and_quotes_include_tools(configured, effective):
    service = object.__new__(ChatService)
    service.model_provider = NS(
        provider_id="a", model_id="x", remote_capability=True,
        context_window_tokens=128000, max_output_tokens=4000, capabilities={"agent_compaction_ratio": configured},
    )
    service.db, service.billing = MagicMock(), MagicMock()
    budget = service._input_token_budget()
    assert service._effective_compaction_threshold(budget, True) == int(budget * effective)
    messages = [ProviderChatMessage(role="user", content="Hi")]
    service._final_model_quote(messages, [], "chat")
    baseline = service.billing.preflight_model_call.call_args.kwargs["estimated_input_tokens"]
    service._final_model_quote(messages, [{"type": "function", "function": {"name": "search"}}], "chat_retry")
    assert service.billing.preflight_model_call.call_args.kwargs["estimated_input_tokens"] > baseline


def test_channel_caps_request_and_collects_trailer(monkeypatch):
    provider = NS(available=True, provider_id="a", model_id="x", remote_capability=True, max_output_tokens=4096)

    def pieces(_):
        assert provider.max_output_tokens == 24
        yield "a" * 25
        provider.last_usage = {"input_tokens": 123}

    provider.stream_answer = pieces
    billing = MagicMock()
    monkeypatch.setattr(channel_task_runner, "_authorized", lambda *_: NS(preferred_provider_id="a", preferred_model_id="x"))
    monkeypatch.setattr("app.providers.factory.model_provider_for_workspace", lambda *_, **kw: provider)
    monkeypatch.setattr("app.services.billing.BillingService", lambda *_: billing)
    answer = channel_task_runner.model_call(MagicMock(), NS(workspace_id="w", owner_id="u", destination={}),
                                            stage="route", goal="task", evidence=[])
    assert len(answer) == 24
    assert billing.record_usage.call_args.kwargs["input_tokens"] == 123


def test_parallel_search_uses_per_request_session_and_usage(monkeypatch):
    agent = object.__new__(agent_runtime.AgentToolRuntime)
    agent.extensions = NS(db=MagicMock())
    agent.actor_id, agent.workspace_id, agent.search_provider, agent.audit = "u", "w", NS(available=True), MagicMock()
    barrier = Barrier(2)
    pending = []

    class FakeBilling:
        def __init__(self, db, *_):
            self.db = db

        def execute_search(self, provider, *args, **kwargs):
            pending.append((get_ident(), id(self.db), id(provider)))
            barrier.wait(timeout=2)
            return [], None

    monkeypatch.setattr(agent_runtime, "BillingService", FakeBilling)
    result, _ = agent._parallel_web_research({"tasks": ["a", "b"]}, [])
    assert all(row["status"] == "completed" for row in result["child_runs"])
    assert [len(set(values)) for values in zip(*pending)] == [2, 2, 2]
