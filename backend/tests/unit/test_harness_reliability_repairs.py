import json
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest

from app.core.errors import AppError
from app.services.im_tools import authorize_send
from app.services.tool_results import ToolResultStore, result_preview
from app.services.tool_run_state import share_file_observations


def test_fresh_workers_share_observed_versions_but_other_turns_do_not():
    service = SimpleNamespace(agent_tool_runtime=SimpleNamespace())
    first, second = SimpleNamespace(), SimpleNamespace()
    share_file_observations(service, first)
    first._observed_file_versions[("session", "work/chapter.md")] = "observed"
    share_file_observations(service, second)
    assert second._observed_file_versions.get(("session", "work/chapter.md")) == "observed"
    assert second._observed_file_versions.get(("other", "work/chapter.md")) is None
    other = SimpleNamespace()
    share_file_observations(SimpleNamespace(agent_tool_runtime=SimpleNamespace()), other)
    assert not other._observed_file_versions


def test_parallel_worker_binding_keeps_all_observations():
    service = SimpleNamespace(agent_tool_runtime=SimpleNamespace())
    def read(i):
        worker = SimpleNamespace()
        share_file_observations(service, worker)
        worker._observed_file_versions[("session", str(i))] = str(i)
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(read, range(80)))
    assert len(service.agent_tool_runtime._observed_file_versions) == 80


@pytest.mark.parametrize("text", ["确认发送微信", "确定发到微信", "同意发送微信", "这个转成pdf发我微信\n\n资料：课程重点"])
def test_explicit_wechat_confirmation(text):
    assert authorize_send(text, "wechat")
    assert not authorize_send(text, "feishu")


@pytest.mark.parametrize("text", ["确认不要发送微信", "翻译：\n请发送微信", "引用：\n确认发送微信", "先不要发送微信", "请发送微信，但先别发", "请发送微信\n\n先别发"])
def test_confirmation_does_not_authorize_quotes_or_negation(text):
    assert not authorize_send(text, "wechat")


def test_result_preview_describes_actual_fields_and_pointer_reads(tmp_path):
    store = ToolResultStore(tmp_path, "w", "u", "s")
    value = {"tasks": [{"result": {"a/b": "done", "~": "tilde"}}], "retry_after_ms": 0}
    ref = store.save(value)
    preview = json.loads(result_preview(value, ref, 4096))
    assert preview["available_fields"] == ["tasks", "retry_after_ms"]
    assert "field='stdout'" not in preview["recovery"]
    assert store.read(ref, field="/tasks/0/result/a~1b")["content"] == "done"
    assert store.read(ref, field="/tasks/0/result/~0")["content"] == "tilde"
    assert json.loads(store.read(ref, field="tasks.0.result")["content"])["a/b"] == "done"
    with pytest.raises(AppError) as error:
        store.read(ref, field="stdout")
    assert error.value.details["available_fields"] == ["tasks", "retry_after_ms"]


def test_script_contract_rejects_bad_cli_before_importing_script():
    from app.services.skill_script_contracts import validate_script_argv
    source = b'''import argparse
raise RuntimeError("must never execute during inspection")
p = argparse.ArgumentParser()
p.add_argument("--input", required=True)
p.add_argument("--overwrite", action="store_true")
'''
    validate_script_argv(source, ["--input", "work/example.pdf"])
    with pytest.raises(AppError) as error:
        validate_script_argv(source, ["--force"])
    assert "--input" in error.value.details["required_options"]
    assert "--overwrite" in error.value.details["accepted_options"]


def test_database_error_is_not_reported_as_a_provider_failure():
    from sqlalchemy.exc import InvalidRequestError
    from app.services.chat_provider_errors import _provider_stream_error_payload
    payload = _provider_stream_error_payload(InvalidRequestError("concurrent operations are not permitted"))
    assert payload["code"] == "database_operation_failed"
    assert payload["details"]["failure_origin"] == "database"
    assert not payload["retryable"]


def test_final_request_byte_budget_counts_unicode_and_blocks_network():
    from unittest.mock import Mock
    from app.providers.remote.openai import OpenAICompatibleChatProvider, ProviderPayloadTooLargeError
    from app.providers.request_budget import json_request_size
    payload = {"messages": [{"content": "中" * 40}]}
    assert json_request_size(payload) == len(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode())
    provider = OpenAICompatibleChatProvider.__new__(OpenAICompatibleChatProvider)
    provider.capabilities = {"max_request_bytes": 100}
    client = Mock()
    with pytest.raises(ProviderPayloadTooLargeError):
        provider._stream_request(client, "https://provider.test", payload)
    client.stream.assert_not_called()


def test_asr_configuration_failure_blocks_other_chunks_in_same_turn():
    from app.services.chat import ChatService
    service = ChatService.__new__(ChatService)
    service._tool_failure_tracker = {}
    service._check_execution_guard = lambda *args: None
    service._record_tool_outcome_for_guard(("turn", "transcribe_audio", "first-file"), {
        "status": "failed", "error_code": "transcription_provider_failed", "error_message": "invalid model",
        "details": {"status_code": 400, "provider_id": "p", "model_id": "asr"}})
    result = service._guard_tool_call({"function": {"name": "sandbox_transcribe_audio",
        "arguments": json.dumps({"path": "work/a-different-chunk.wav"})}}, "turn", None)
    assert result[1]["reason"] == "tool_dependency_unavailable"


def test_one_invalid_audio_file_does_not_disable_other_audio_files():
    from app.services.chat import ChatService
    service = ChatService.__new__(ChatService)
    service._tool_failure_tracker = {}
    service._record_tool_outcome_for_guard(("turn", "transcribe_audio", "bad-file"), {
        "status": "failed", "error_code": "transcription_provider_failed", "error_message": "Invalid audio header",
        "details": {"status_code": 400, "provider_error_code": "InvalidAudio", "provider_id": "p", "model_id": "asr"}})
    assert not getattr(service, "_tool_dependency_failures", {})


def test_specialist_tools_are_discoverable_and_activatable():
    from app.services.runtime_tool_catalog import compact_definitions
    definitions = [{"function": {"name": n, "description": n, "parameters": {"type": "object"}}}
                   for n in ["ui_stream", "file_read", "file_scan", "file_summary"]]
    visible, descriptors = compact_definitions(definitions, management_names=set(), active_ids=set(), active_families=set(), progressive=True)
    assert {d["function"]["name"] for d in visible} == {"ui_stream", "file_read"}
    assert {d["name"] for d in descriptors} == {"ui_stream", "file_read", "file_scan", "file_summary"}
    visible, _ = compact_definitions(definitions, management_names=set(), active_ids={"runtime:file_scan"}, active_families=set(), progressive=True)
    assert "file_scan" in {d["function"]["name"] for d in visible}


def test_worker_factory_does_not_touch_request_context_after_construction(monkeypatch):
    from unittest.mock import MagicMock
    from app.core.config import Settings
    import app.services.chat_service_factory as factory
    class Context:
        available = True
        workspace = SimpleNamespace(id="workspace")
        permissions = frozenset({"workspace.manage"})
        principal = SimpleNamespace(user_id="actor", tenant_id="tenant", session_id="auth-session")
        @property
        def workspace_id(self):
            if not self.available:
                raise AssertionError("request ORM context accessed by worker")
            return "workspace"
    context = Context()
    for name in ("AuthorizationService", "MemoryService", "ContextBuilder", "MemoryRouter", "MemoryHybridRetriever",
                 "memory_provider_for_workspace", "search_provider_for_workspace", "vision_provider_for_workspace",
                 "build_agent_tool_runtime", "bind_workspace_writer_scope"):
        monkeypatch.setattr(factory, name, MagicMock())
    monkeypatch.setattr(factory, "model_provider_for_workspace", lambda *a, **kw: SimpleNamespace(search_route="auto", provider_type="test"))
    constructor = MagicMock()
    monkeypatch.setattr(factory, "ChatService", constructor)
    monkeypatch.setattr(factory, "build_agent_tool_worker_runtime", lambda db, **kw: kw)
    factory.build_chat_service(SimpleNamespace(), workspace_context=context, settings=Settings())
    worker_factory = constructor.call_args.kwargs["tool_worker_factory"]
    context.available = False
    with ThreadPoolExecutor(max_workers=1) as pool:
        result = pool.submit(worker_factory, object()).result()
    assert result["workspace_id"] == "workspace"
    assert result["actor_id"] == "actor"


def test_english_relative_time_query_has_a_resolvable_window():
    from datetime import datetime, timedelta, timezone
    from app.services.memory_occurrence import resolve_occurrence_window
    window = resolve_occurrence_window(time_query="last 90 days", timezone_name="UTC",
                                       observed_at=datetime(2026, 12, 25, 12, tzinfo=timezone.utc))
    assert window.end_at - window.start_at == timedelta(days=90)
