"""Verify the HTTP session path wires tool_worker_factory (方案 A).

The `api/routers/chat.py` service() previously constructed ChatService WITHOUT
tool_worker_factory, so `_can_parallelize_batch` short-circuited to False and
parallel-safe tools always ran serially. These tests pin the wiring behavior:
a set factory enables parallel batch scheduling; None disables it.
"""
from __future__ import annotations

from types import SimpleNamespace

from app.services.chat import ChatService


def _make_service(factory, parallel_enabled: bool = True) -> ChatService:
    # __new__ 绕过 __init__，只设置 _can_parallelize_batch 依赖的两个字段。
    svc = ChatService.__new__(ChatService)
    svc.settings = SimpleNamespace(agent_parallel_tools_enabled=parallel_enabled)
    svc.tool_worker_factory = factory
    return svc


def _two_parallel_tools() -> list[dict]:
    return [
        {"function": {"name": "search_web", "arguments": "{}"}},
        {"function": {"name": "get_current_time", "arguments": "{}"}},
    ]


def test_factory_none_disables_parallel() -> None:
    svc = _make_service(None)
    assert svc._can_parallelize_batch(_two_parallel_tools()) is False


def test_factory_set_enables_parallel() -> None:
    svc = _make_service(lambda worker_db: None)
    assert svc._can_parallelize_batch(_two_parallel_tools()) is True


def test_factory_set_but_feature_disabled_stays_serial() -> None:
    svc = _make_service(lambda worker_db: None, parallel_enabled=False)
    assert svc._can_parallelize_batch(_two_parallel_tools()) is False


def test_factory_set_single_tool_stays_serial() -> None:
    svc = _make_service(lambda worker_db: None)
    single = [{"function": {"name": "search_web", "arguments": "{}"}}]
    assert svc._can_parallelize_batch(single) is False


def test_parallel_segments_splits_mixed_desktop_batch() -> None:
    svc = _make_service(lambda worker_db: None)
    calls = [
        {"function": {"name": "desktop_read_file", "arguments": "{}"}},
        {"function": {"name": "desktop_read_file", "arguments": "{}"}},
        {"function": {"name": "desktop_apply_patch", "arguments": "{}"}},
        {"function": {"name": "desktop_grep", "arguments": "{}"}},
        {"function": {"name": "desktop_glob", "arguments": "{}"}},
    ]
    assert svc._can_parallelize_batch(calls) is False
    assert svc._parallel_segments(calls) == {0: [0, 1], 3: [3, 4]}


def test_isolated_worker_gates_native_file_io_and_records_timing(monkeypatch) -> None:
    import threading
    import time

    active = 0
    peak = 0
    lock = threading.Lock()

    class _FakeRuntime:
        def __init__(self) -> None:
            self.extensions = SimpleNamespace(runtime_tool_descriptors=[])

        def execute(self, tool_call, **_kwargs):
            nonlocal active, peak
            with lock:
                active += 1
                peak = max(peak, active)
            time.sleep(0.05)
            with lock:
                active -= 1
            return '{"ok": true}', {"status": "completed"}, []

    svc = _make_service(lambda worker_db: _FakeRuntime())
    svc.settings = SimpleNamespace(agent_parallel_tools_enabled=True, agent_parallel_tools_max_workers=8)
    svc._check_execution_guard = lambda worker_db=None: None
    svc._agent_model_supports_image_input = lambda: False
    svc._location_tool_kwargs = lambda tc: {}

    calls = [
        {"id": f"c{i}", "function": {"name": "desktop_read_file", "arguments": "{}"}}
        for i in range(6)
    ]
    futures = svc._prestart_parallel_segment(
        calls,
        list(range(6)),
        [],
        "sess_1",
        assistant_message_id=None,
        assistant_version_id=None,
        source_message_id=None,
        disclosed_tool_names={"desktop_read_file"},
    )
    results = [futures[i].result(timeout=5) for i in range(6)]
    assert 1 <= peak <= 3
    for _out, meta, _src in results:
        assert meta["execution_mode"] == "parallel"
        assert isinstance(meta["worker_elapsed_ms"], int)
        assert meta["worker_started_at"]
        assert meta["worker_finished_at"]
