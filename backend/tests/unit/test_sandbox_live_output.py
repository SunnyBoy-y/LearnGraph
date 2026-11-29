from __future__ import annotations

from types import SimpleNamespace

from app.services.chat import ChatService
from app.services.sandbox_live_output import (
    combine_live_shell_output,
    emit_live_output,
    live_output_sink,
)


def test_combine_live_shell_output_caps_lines_and_chars() -> None:
    stdout_tail = "".join(f"out-{i}\n" for i in range(250))
    stderr_tail = "err-final\n"
    combined, truncated = combine_live_shell_output(stdout_tail, stderr_tail, max_lines=50, max_chars=2000)
    assert truncated is True
    lines = combined.splitlines()
    assert len(lines) <= 50
    assert lines[-1] == "err-final"


def test_live_output_sink_routes_thread_local_snapshots_and_swallows_errors() -> None:
    received: list[dict] = []
    with live_output_sink(received.append):
        emit_live_output({"output": "installing deps...", "truncated": False, "latency_ms": 420})
    assert len(received) == 1
    assert received[0]["output"] == "installing deps..."

    # Outside context manager emits safely as a no-op
    emit_live_output({"output": "ignored"})
    assert len(received) == 1

    def _boom(_snapshot: dict) -> None:
        raise RuntimeError("broken sink")

    with live_output_sink(_boom):
        emit_live_output({"output": "must not raise"})


def test_run_live_shell_tool_stream_uses_agent_tool_time_budget() -> None:
    service = object.__new__(ChatService)
    service.settings = SimpleNamespace(
        agent_tool_timeout_seconds=30.0,
        sandbox_queue_deadline_seconds=10.0,
        sandbox_wall_time_seconds=30.0,
    )

    def _fake_isolated(*_args, **_kwargs):
        emit_live_output({"output": "reading slide 1", "truncated": False, "latency_ms": 120})
        return ('{"ok": true}', {"status": "completed"}, [])

    service._run_agent_tool_isolated = _fake_isolated
    service._await_agent_tool_isolated = lambda future, *_args, **_kwargs: future.result(timeout=5)

    tool_record = SimpleNamespace(id="part-1", data={"tool_name": "sandbox_bash"})
    tool_call = {
        "id": "call-1",
        "type": "function",
        "function": {"name": "sandbox_bash", "arguments": '{"command": "echo hi"}'},
    }

    gen = service._run_live_shell_tool_stream(
        tool_call,
        allowed_domains=[],
        chat_session_id="sess-1",
        assistant_message_id="msg-1",
        assistant_version_id="ver-1",
        source_message_id="src-1",
        disclosed_tool_names={"sandbox_bash"},
        tool_record=tool_record,
        run_id="run-1",
        cancelled=lambda: False,
    )
    chunks: list[str] = []
    while True:
        try:
            chunks.append(next(gen))
        except StopIteration as stop:
            result = stop.value
            break

    assert result == ('{"ok": true}', {"status": "completed"}, [])
