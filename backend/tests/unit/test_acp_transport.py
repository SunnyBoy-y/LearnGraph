from __future__ import annotations

import asyncio
import sys
import textwrap
from pathlib import Path

from acp.connection import Connection
from acp.exceptions import RequestError

from app.services.acp.transport import PopenNdjsonTransport


def _write_fake_acp_server(tmp_path: Path) -> Path:
    script = tmp_path / "fake_acp_server.py"
    script.write_text(
        textwrap.dedent(
            """
            import json, sys

            def send(obj):
                sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
                sys.stdout.flush()

            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                msg = json.loads(line)
                req_id = msg.get("id")
                method = msg.get("method")
                params = msg.get("params") or {}
                if method == "initialize":
                    send({"jsonrpc": "2.0", "id": req_id, "result": {"protocolVersion": 1, "agentInfo": {"name": "FakeACP"}}})
                elif method == "echo_big":
                    send({"jsonrpc": "2.0", "id": req_id, "result": {"blob": "x" * 200000}})
                elif method == "trigger_reverse":
                    send({"jsonrpc": "2.0", "id": "rev-1", "method": "fs/read_text_file", "params": {"path": "/demo.txt"}})
                    reply_line = sys.stdin.readline().strip()
                    reply = json.loads(reply_line)
                    send({"jsonrpc": "2.0", "id": req_id, "result": {"reply": reply}})
                elif method == "trigger_unhandled":
                    send({"jsonrpc": "2.0", "id": "rev-2", "method": "unknown/op", "params": {}})
                    reply_line = sys.stdin.readline().strip()
                    reply = json.loads(reply_line)
                    send({"jsonrpc": "2.0", "id": req_id, "result": {"reply": reply}})
                elif method == "emit_update":
                    send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hello"}}}})
                    send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})
                elif method == "fail_rpc":
                    send({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32001, "message": "boom"}})
            """
        ).strip()
        + "\n",
        encoding="utf-8",
    )
    return script


def test_popen_transport_with_official_sdk_connection(tmp_path: Path) -> None:
    script = _write_fake_acp_server(tmp_path)

    async def scenario() -> None:
        notifications: list[tuple[str, dict]] = []

        async def handler(method: str, params: dict | None, is_notification: bool):
            payload = params or {}
            if is_notification:
                notifications.append((method, payload))
                return None
            if method == "fs/read_text_file":
                return {"content": f"read:{payload['path']}"}
            raise RequestError.method_not_found(method)

        transport = PopenNdjsonTransport([sys.executable], [str(script)])
        await transport.start()
        conn = Connection(handler, transport)
        try:
            init = await conn.send_request("initialize", {"protocolVersion": 1})
            assert init["agentInfo"]["name"] == "FakeACP"

            big = await conn.send_request("echo_big", {})
            assert len(big["blob"]) == 200000

            rev = await conn.send_request("trigger_reverse", {})
            assert rev["reply"]["result"] == {"content": "read:/demo.txt"}

            unhandled = await conn.send_request("trigger_unhandled", {})
            assert unhandled["reply"]["error"]["code"] == -32601

            emitted = await conn.send_request("emit_update", {})
            assert emitted["stopReason"] == "end_turn"
            await asyncio.sleep(0.05)
            assert len(notifications) == 1
            assert notifications[0][0] == "session/update"

            try:
                await conn.send_request("fail_rpc", {})
                raise AssertionError("Expected RequestError")
            except RequestError as exc:
                assert exc.code == -32001
                assert "boom" in str(exc)
        finally:
            await conn.close()
            await transport.close()
        assert not transport.running

    asyncio.run(scenario())
