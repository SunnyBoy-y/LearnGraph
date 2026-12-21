from __future__ import annotations

import asyncio
import sys
from pathlib import Path

from app.services.acp.client_bridge import ACPClientBridge
from app.services.acp.permission_gate import ACPPermissionGate
from app.services.acp.transport import ACPRPCError


def test_client_bridge_fs_and_terminal_confined(tmp_path: Path) -> None:
    async def scenario() -> None:
        gate = ACPPermissionGate()
        bridge = ACPClientBridge(gate)
        bridge.register_session(
            workspace_id="ws-1",
            chat_session_id="chat-1",
            external_session_id="ext-1",
            cwd=str(tmp_path),
        )
        try:
            # Write & read inside root with line slicing.
            await bridge.handle_request(
                "fs/write_text_file",
                {"sessionId": "ext-1", "path": "sub/demo.txt", "content": "l1\nl2\nl3\nl4\n"},
            )
            full = await bridge.handle_request(
                "fs/read_text_file",
                {"sessionId": "ext-1", "path": "sub/demo.txt"},
            )
            assert full == {"content": "l1\nl2\nl3\nl4\n"}

            sliced = await bridge.handle_request(
                "fs/read_text_file",
                {"sessionId": "ext-1", "path": "sub/demo.txt", "line": 2, "limit": 2},
            )
            assert sliced == {"content": "l2\nl3\n"}

            # Path traversal must be rejected.
            for method, extra in (
                ("fs/read_text_file", {"path": "../escape.txt"}),
                ("fs/write_text_file", {"path": "../escape.txt", "content": "nope"}),
            ):
                try:
                    await bridge.handle_request(method, {"sessionId": "ext-1", **extra})
                    raise AssertionError(f"Expected traversal error for {method}")
                except ACPRPCError as exc:
                    assert exc.code == -32602

            # Terminal create -> wait_for_exit -> output -> release.
            created = await bridge.handle_request(
                "terminal/create",
                {
                    "sessionId": "ext-1",
                    "command": sys.executable,
                    "args": ["-c", "print('acp-term-ok')"],
                },
            )
            tid = created["terminalId"]
            exited = await bridge.handle_request("terminal/wait_for_exit", {"terminalId": tid})
            assert exited["exitCode"] == 0
            out = await bridge.handle_request("terminal/output", {"terminalId": tid})
            assert "acp-term-ok" in out["output"]
            assert out["exitStatus"]["exitCode"] == 0
            await bridge.handle_request("terminal/release", {"terminalId": tid})

            # Long-running terminal kill & release.
            long_created = await bridge.handle_request(
                "terminal/create",
                {
                    "sessionId": "ext-1",
                    "command": sys.executable,
                    "args": ["-c", "import time; time.sleep(30)"],
                },
            )
            long_tid = long_created["terminalId"]
            await bridge.handle_request("terminal/kill", {"terminalId": long_tid})
            await bridge.handle_request("terminal/release", {"terminalId": long_tid})
        finally:
            await bridge.close_all()

    asyncio.run(scenario())


def test_permission_gate_select_remember_and_cancel() -> None:
    async def scenario() -> None:
        gate = ACPPermissionGate()
        emitted: list[dict] = []
        options = [
            {"optionId": "once", "kind": "allow_once", "name": "Allow once"},
            {"optionId": "always", "kind": "allow_always", "name": "Always allow"},
            {"optionId": "deny", "kind": "reject_once", "name": "Deny"},
        ]

        # 1. Explicit allow_always remembers for the session.
        task = asyncio.create_task(
            gate.request_permission(
                workspace_id="ws-1",
                chat_session_id="chat-1",
                external_session_id="ext-1",
                tool_call={"kind": "edit", "title": "Write demo.py"},
                options=options,
                emit_event=emitted.append,
                timeout=5.0,
            )
        )
        await asyncio.sleep(0.02)
        assert len(emitted) == 1
        req_id = emitted[0]["request_id"]
        assert gate.resolve(
            workspace_id="ws-1",
            chat_session_id="chat-1",
            request_id=req_id,
            outcome="selected",
            option_id="always",
        )
        res = await task
        assert res == {"outcome": {"outcome": "selected", "optionId": "always"}}

        # Subsequent matching call auto-resolves without emitting.
        emitted.clear()
        res2 = await gate.request_permission(
            workspace_id="ws-1",
            chat_session_id="chat-1",
            external_session_id="ext-1",
            tool_call={"kind": "edit", "title": "Write demo.py"},
            options=options,
            emit_event=emitted.append,
            timeout=1.0,
        )
        assert emitted == []
        assert res2 == {"outcome": {"outcome": "selected", "optionId": "always"}}

        # 2. Timeout returns cancelled.
        res_timeout = await gate.request_permission(
            workspace_id="ws-1",
            chat_session_id="chat-1",
            external_session_id="ext-1",
            tool_call={"kind": "execute", "title": "Run rm"},
            options=options,
            timeout=0.05,
        )
        assert res_timeout == {"outcome": {"outcome": "cancelled"}}

    asyncio.run(scenario())
