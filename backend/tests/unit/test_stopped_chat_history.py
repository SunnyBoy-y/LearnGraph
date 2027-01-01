from __future__ import annotations

import json
from types import SimpleNamespace as NS
from unittest.mock import MagicMock

import pytest

from app.providers.remote.dashscope import DashScopeNativeProvider
from app.providers.remote.openai import OpenAIResponsesProvider, QwenChatProvider
from app.services.chat import ChatService
from app.services.context_compaction import message_execution_digest
from app.services.model_history import model_identity, stopped_tool_exchange


def call(cid="read-1", name="sandbox_exec"):
    return {"id": cid, "type": "function",
            "function": {"name": name, "arguments": '{"command":"read existing work/report.json"}'},
            "thought_signature": "PRIVATE SIGNATURE"}


def part(kind, data=None, content="", status="completed", pid="step"):
    return NS(id=pid, message_version_id="version", part_type=kind, status=status,
              content=content, data=data or {})


def history_service(status="cancelled", *, parts=None, version_status=None, protocol="openai_responses"):
    service = object.__new__(ChatService)
    service.workspace_id = "test-workspace"
    service.model_provider = NS(provider_id="provider", provider_type=protocol, model_id="model")
    message = NS(id="answer", status=status, role="assistant", content="", parts=[])
    service._session_timeline = lambda _: [message]
    version = NS(id="version", message_id=message.id, status=version_status or status,
                 provider_trace=model_identity(service.model_provider))
    if parts is None:
        parts = [part("agent_step", {"provider_assistant": {"content": "",
            "tool_calls": [call()], "reasoning_part_id": "reason"},
            "tool_results": [{"tool_call_id": "read-1", "content": 'saved work/report.json; 9 PPTs read'}]}),
            part("reasoning_content", content="PRIVATE REASONING", pid="reason")]
    state = NS(message_version_id=version.id, provider_id="provider", provider_type=protocol,
               response_items=[{"type": "reasoning", "encrypted_content": "PRIVATE STATE"}],
               agent_response_items={"step": [{"type": "reasoning", "encrypted_content": "PRIVATE STEP STATE"}]})
    service.db = MagicMock()
    service.db.scalars.side_effect = [NS(all=lambda rows=rows: rows) for rows in ([version], parts, [state])]
    return service


@pytest.mark.parametrize(("before", "after"), [
    (before, after) for before in ("openai_responses", "qwen", "dashscope_native")
    for after in ("openai_responses", "qwen", "dashscope_native") if before != after
])
def test_completed_history_switch_preserves_only_portable_tool_exchange(before, after):
    service = history_service("completed", protocol=before)
    service.model_provider.provider_type = after
    history = service._structured_history_messages("session")
    assert all(not m.reasoning_content and not m.response_items for m in history)
    assert service.db.scalars.call_count == 2  # No private continuation lookup.
    if after == "openai_responses":
        wire = OpenAIResponsesProvider._response_input_from_messages(history)
        assert [item["call_id"] for item in wire if item["type"] == "function_call"] == ["read-1"]
        assert [item["call_id"] for item in wire if item["type"] == "function_call_output"] == ["read-1"]
    else:
        adapter = DashScopeNativeProvider if after == "dashscope_native" else QwenChatProvider
        provider = adapter(provider_id="provider", model_id="model", api_key="fixture",
                           base_url="https://dashscope.aliyuncs.com/compatible-mode/v1")
        payload = provider._chat_payload(history, None)
        wire = (provider._native_body(payload)["input"] if after == "dashscope_native" else payload)["messages"]
        assert [c["id"] for m in wire for c in m.get("tool_calls", [])] == ["read-1"]
        assert [m["tool_call_id"] for m in wire if m["role"] == "tool"] == ["read-1"]
    serialized = json.dumps(wire)
    assert serialized.count("9 PPTs read") == serialized.count("sandbox_exec") == 1
    assert "PRIVATE" not in serialized


def test_history_only_materializes_the_latest_version_and_matching_provider_state():
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import Session
    from app.domain.models import MessagePartRecord, MessageVersion, ProviderResponseState

    service = history_service("completed")
    engine = create_engine("sqlite://")
    for model in (MessageVersion, MessagePartRecord, ProviderResponseState):
        model.__table__.create(engine)
    with Session(engine) as db:
        service.db = db
        scope = {"workspace_id": service.workspace_id}
        for i in range(1, 21):
            db.add(MessageVersion(**scope, id=f"v{i}", message_id="answer", version=i, status="completed",
                                  provider_trace=model_identity(service.model_provider)))
            db.add(MessagePartRecord(**scope, message_version_id=f"v{i}", ordinal=0,
                                     part_type="text", content=f"answer {i}", status="completed"))
            db.add(ProviderResponseState(**scope, message_version_id=f"v{i}", provider_id="provider",
                                         provider_type="openai_responses", response_items=[{"revision": i}]))
        db.commit()
        db.expunge_all()
        loaded = []
        event.listen(db, "loaded_as_persistent", lambda session, row: loaded.append(type(row)))
        history = service._structured_history_messages("session")
        assert history[-1].content == "answer 20"
        assert history[-1].response_items == [{"revision": 20}]
        assert loaded == [MessageVersion, MessagePartRecord, ProviderResponseState]
        loaded.clear()
        db.expunge_all()
        service.model_provider.model_id = "other"
        history = service._structured_history_messages("session")
        assert history[-1].content == "answer 20" and not history[-1].response_items
        assert loaded == [MessageVersion, MessagePartRecord]
        db.add_all(MessagePartRecord(**scope, message_version_id="v20", ordinal=index,
                   part_type=kind, content="private" * 5000, status="completed")
                   for index, kind in enumerate(("agent_step", "tool_result", "tool_call", "reasoning_content"), 1))
        db.commit()
        db.expunge_all()
        loaded.clear()
        sql = []
        event.listen(engine, "before_cursor_execute", lambda conn, cursor, query, *args: sql.append(query))
        history = service._structured_history_messages("session", include_execution_state=False)
        assert history[-1].content == "answer 20"
        assert loaded == [MessageVersion, MessagePartRecord]
        assert len(sql) == 2 and "provider_trace" not in sql[0]


def test_context_estimate_skips_tool_serialization_for_compacted_prefix():
    service = object.__new__(ChatService)
    match = (NS(summary="summary"), {"old"})
    old = NS(role="assistant", id="old", status="completed", parts=[])
    new = NS(role="user", id="new", status="completed", parts=[])
    service._message_context_estimate_text = MagicMock(return_value="recent")
    assert service._effective_context_estimate([old, new], match) == (4, 1)
    service._message_context_estimate_text.assert_called_once_with(new)


@pytest.mark.parametrize("status", ["cancelled", "interrupted", "failed"])
def test_stopped_turn_replays_confirmed_work_in_both_provider_wire_formats(status):
    history = history_service(status)._structured_history_messages("session")
    assert [m.role for m in history] == ["assistant", "tool", "user"]
    assert history[0].tool_calls[0]["id"] == history[1].tool_call_id == "read-1"
    assert "work/report.json" in history[1].content
    assert history[-1].context_kind == "interrupted_turn"
    assert status in history[-1].content and "不要从头重复执行" in history[-1].content
    assert all(not m.reasoning_content and not m.response_items for m in history)
    chat_payload = json.dumps([m.as_payload() for m in history], ensure_ascii=False)
    responses_payload = OpenAIResponsesProvider._response_input_from_messages(history)
    assert [x["type"] for x in responses_payload].count("function_call") == 1
    assert [x["type"] for x in responses_payload].count("function_call_output") == 1
    assert "PRIVATE" not in chat_payload + json.dumps(responses_payload)


@pytest.mark.parametrize("status", ["streaming", "pending", "replaced"])
def test_running_and_replaced_turns_are_not_replayed(status):
    assert history_service(status)._structured_history_messages("session") == []


def test_a_new_running_version_does_not_fall_back_to_an_old_stopped_version():
    assert history_service(version_status="streaming")._structured_history_messages("session") == []


def test_partial_tool_batch_replays_only_confirmed_prefix_and_marks_unknown_work():
    data = {"provider_assistant": {"tool_calls": [call(), call("write-2", "publish_file")]},
            "tool_results": [{"tool_call_id": "orphan", "content": "ORPHAN RESULT"},
                             {"tool_call_id": "read-1", "content": "READ COMPLETE"}]}
    history = history_service(parts=[part("agent_step", data, status="failed")])._structured_history_messages("s")
    assert [c["id"] for c in history[0].tool_calls] == ["read-1"]
    assert [m.tool_call_id for m in history if m.role == "tool"] == ["read-1"]
    assert "publish_file" in history[-1].content and "状态未知" in history[-1].content
    assert "ORPHAN RESULT" not in json.dumps([m.as_payload() for m in history])


@pytest.mark.parametrize("duplicate", ["calls", "results"])
def test_ambiguous_tool_ids_are_not_replayed(duplicate):
    data = {"provider_assistant": {"tool_calls": [call()]},
            "tool_results": [{"tool_call_id": "read-1", "content": "one"}]}
    if duplicate == "calls":
        data["provider_assistant"]["tool_calls"].append(call())
    else:
        data["tool_results"].append({"tool_call_id": "read-1", "content": "two"})
    _, calls, results, unresolved = stopped_tool_exchange(data)
    assert not calls and not results and unresolved


def test_public_progress_and_partial_answer_survive_without_revealing_execution_in_plain_mode():
    parts = [part("text", content="An unfinished answer", status="failed", pid="text"),
             part("text", {"kind": "commentary"}, "Read all 9 PPTs; next build the document.", pid="progress"),
             part("reasoning_content", content="PRIVATE REASONING", pid="reason"),
             part("agent_step", {"provider_assistant": {"tool_calls": [call()]},
                  "tool_results": [{"tool_call_id": "read-1", "content": "PRIVATE TOOL RESULT"}]})]
    history = history_service(parts=parts)._structured_history_messages("s", include_execution_state=False)
    assert history[0].role == "assistant" and history[0].content == "An unfinished answer"
    assert "Read all 9 PPTs" in history[-1].content
    assert not any(m.tool_calls or m.role == "tool" for m in history)
    assert "PRIVATE" not in json.dumps([m.as_payload() for m in history])


def test_stopped_progress_respects_retry_cutoff_and_compacted_message_ids():
    service = history_service()
    stopped = service._session_timeline("s")[0]
    user = NS(id="next-user", status="completed", role="user", content="Steer", parts=[], provider_trace={})
    service._session_timeline = lambda _: [stopped, user]
    history = service._structured_history_messages("s", before_message_id=user.id)
    assert any(m.role == "tool" for m in history)
    service = history_service()
    assert service._structured_history_messages("s", skip_message_ids={"answer"}) == []


def test_compaction_digest_retains_stopped_status_and_unknown_tool_result():
    message = NS(id="answer", role="assistant", status="cancelled", content="", provider_trace={},
        parts=[{"type": "agent_step", "status": "failed", "data": {
            "provider_assistant": {"tool_calls": [call("unconfirmed", "publish_file")]}, "tool_results": []}}])
    digest = message_execution_digest(message)
    assert "cancelled" in digest and "未确认" in digest and "publish_file" in digest
