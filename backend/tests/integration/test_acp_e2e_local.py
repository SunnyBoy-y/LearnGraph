from __future__ import annotations

import json
import os
import socket
import sys
import tempfile
import textwrap
import threading
import time
from pathlib import Path

import httpx
import pytest
import uvicorn

from app.core.database import SessionLocal
from app.domain.models import AuditEvent, Message


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _write_e2e_acp_agent(tmp_path: Path) -> Path:
    script = tmp_path / "e2e_acp_agent.py"
    script.write_text(
        textwrap.dedent(
            """
            import json, sys, urllib.request

            mcp_info = {"url": "", "auth": ""}

            def send(obj):
                sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
                sys.stdout.flush()

            def read_reply():
                while True:
                    line = sys.stdin.readline()
                    if not line:
                        return {}
                    line = line.strip()
                    if line:
                        return json.loads(line)

            def call_mcp(method, params=None, req_id=1):
                body = {"jsonrpc": "2.0", "method": method}
                if req_id is not None:
                    body["id"] = req_id
                if params is not None:
                    body["params"] = params
                req = urllib.request.Request(
                    mcp_info["url"],
                    data=json.dumps(body).encode("utf-8"),
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": mcp_info["auth"],
                    },
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=15) as resp:
                    raw = resp.read().decode("utf-8")
                    return json.loads(raw) if raw else {}

            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                msg = json.loads(line)
                req_id = msg.get("id")
                method = msg.get("method")
                params = msg.get("params") or {}

                if method == "initialize":
                    send({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "protocolVersion": 1,
                            "agentInfo": {"name": "E2E-ACP", "version": "1.0.0"},
                            "agentCapabilities": {
                                "loadSession": True,
                                "mcpCapabilities": {"http": True},
                            },
                        },
                    })
                elif method == "session/new":
                    for srv in params.get("mcpServers") or []:
                        if srv.get("name") == "learngraph" and srv.get("type") == "http":
                            mcp_info["url"] = srv["url"]
                            for hdr in srv.get("headers") or []:
                                if hdr.get("name", "").lower() == "authorization":
                                    mcp_info["auth"] = hdr.get("value", "")
                    send({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "sessionId": "e2e-ext-1",
                            "modes": {
                                "currentModeId": "default",
                                "availableModes": [{"id": "default", "name": "Default"}, {"id": "plan", "name": "Plan"}],
                            },
                        },
                    })
                elif method == "session/prompt":
                    sid = params["sessionId"]
                    # 1. Read local workspace file via ACP fs/read_text_file callback.
                    send({
                        "jsonrpc": "2.0",
                        "id": "fs-e2e",
                        "method": "fs/read_text_file",
                        "params": {"sessionId": sid, "path": "lesson.md"},
                    })
                    fs_reply = read_reply()
                    lesson_text = fs_reply.get("result", {}).get("content", "").strip()

                    # 2. Request user permission via ACP session/request_permission callback.
                    send({
                        "jsonrpc": "2.0",
                        "id": "perm-e2e",
                        "method": "session/request_permission",
                        "params": {
                            "sessionId": sid,
                            "toolCall": {"toolCallId": "tc-e2e-1", "title": "Call LearnGraph MCP", "kind": "execute"},
                            "options": [
                                {"optionId": "allow_once", "kind": "allow_once", "name": "Allow once"},
                                {"optionId": "reject_once", "kind": "reject_once", "name": "Deny"},
                            ],
                        },
                    })
                    perm_reply = read_reply()
                    chosen = perm_reply.get("result", {}).get("outcome", {}).get("optionId", "")

                    # 3. Call injected LearnGraph HTTP MCP server (initialize -> tools/list -> tools/call).
                    init_res = call_mcp("initialize", {}, req_id=1)
                    tools_res = call_mcp("tools/list", {}, req_id=2)
                    tool_names = [t["name"] for t in tools_res.get("result", {}).get("tools", [])]
                    notes_res = call_mcp("tools/call", {"name": "list_study_notes", "arguments": {}}, req_id=3)
                    notes_ok = not notes_res.get("result", {}).get("isError", True)

                    send({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": {
                                    "type": "text",
                                    "text": f"lesson={lesson_text}|perm={chosen}|mcp={init_res['result']['serverInfo']['name']}|tools={len(tool_names)}|notes_ok={notes_ok}",
                                },
                            },
                        },
                    })
                    send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})
            """
        ).strip()
        + "\n",
        encoding="utf-8",
    )
    return script


@pytest.mark.integration
def test_acp_full_stack_http_sse_mcp_e2e(tmp_path: Path) -> None:
    """Real loopback uvicorn server exercising auth, ACP attach, fs callback,
    permission approval, and injected HTTP MCP roundtrip end to end.
    """
    from app.main import app

    (tmp_path / "lesson.md").write_text("LearnGraph ACP E2E", encoding="utf-8")
    agent_script = _write_e2e_acp_agent(tmp_path)
    port = _free_port()
    base_url = f"http://127.0.0.1:{port}"

    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        for _ in range(100):
            if server.started:
                break
            time.sleep(0.05)
        assert server.started, "uvicorn server did not start"

        with httpx.Client(base_url=base_url, timeout=30.0) as client:
            reg = client.post(
                "/api/v1/auth/register",
                json={
                    "username": "acp_e2e_user",
                    "password": "StrongPassword123!",
                    "display_name": "E2E User",
                },
            )
            assert reg.status_code in {200, 201}, reg.text
            auth_data = reg.json()
            token = auth_data["access_token"]
            ws_resp = client.get(
                "/api/v1/workspaces",
                headers={"Authorization": f"Bearer {token}"},
            )
            assert ws_resp.status_code == 200, ws_resp.text
            workspace_id = ws_resp.json()[0]["id"]
            headers = {
                "Authorization": f"Bearer {token}",
                "X-Workspace-ID": workspace_id,
            }

            created = client.post(
                "/api/v1/acp/agents",
                headers=headers,
                json={
                    "agent_key": "e2e-acp",
                    "display_name": "E2E ACP Agent",
                    "command": [sys.executable],
                    "args": [str(agent_script)],
                    "inject_learngraph_mcp": True,
                },
            )
            assert created.status_code == 201, created.text
            agent_id = created.json()["id"]
            assert client.post(f"/api/v1/acp/agents/{agent_id}/approve", headers=headers).status_code == 200

            chat_session_id = client.post(
                "/api/v1/sessions",
                headers=headers,
                json={"title": "E2E ACP"},
            ).json()["id"]

            attach = client.post(
                f"/api/v1/acp/sessions/{chat_session_id}/attach",
                headers=headers,
                json={"agent_id": agent_id, "cwd": str(tmp_path)},
            )
            assert attach.status_code == 200, attach.text

            stop_poll = threading.Event()
            approved: list[str] = []

            def approver() -> None:
                deadline = time.time() + 15.0
                with httpx.Client(base_url=base_url, timeout=10.0) as poll_client:
                    while not stop_poll.is_set() and time.time() < deadline:
                        r = poll_client.get(
                            f"/api/v1/acp/sessions/{chat_session_id}/permissions",
                            headers=headers,
                        )
                        if r.status_code == 200 and r.json():
                            req_id = r.json()[0]["request_id"]
                            dec = poll_client.post(
                                f"/api/v1/acp/sessions/{chat_session_id}/permissions/{req_id}",
                                headers=headers,
                                json={"outcome": "selected", "option_id": "allow_once"},
                            )
                            if dec.status_code == 200:
                                approved.append(req_id)
                                return
                        time.sleep(0.05)

            approver_thread = threading.Thread(target=approver, daemon=True)
            approver_thread.start()
            try:
                with client.stream(
                    "POST",
                    f"/api/v1/acp/sessions/{chat_session_id}/prompt",
                    headers=headers,
                    json={"content": "run full e2e"},
                ) as sse:
                    assert sse.status_code == 200
                    body = "".join(sse.iter_text())
            finally:
                stop_poll.set()
                approver_thread.join(timeout=5.0)

            assert len(approved) == 1
            assert "lesson=LearnGraph ACP E2E" in body
            assert "perm=allow_once" in body
            assert "mcp=learngraph" in body
            assert "notes_ok=True" in body
            assert "event: message.completed" in body

            with SessionLocal() as db:
                msg = (
                    db.query(Message)
                    .filter(
                        Message.workspace_id == workspace_id,
                        Message.session_id == chat_session_id,
                        Message.role == "assistant",
                    )
                    .first()
                )
                assert msg is not None
                assert "notes_ok=True" in msg.content
                audit = (
                    db.query(AuditEvent)
                    .filter(
                        AuditEvent.workspace_id == workspace_id,
                        AuditEvent.action == "acp.permission_decision",
                    )
                    .first()
                )
                assert audit is not None

            client.delete(f"/api/v1/acp/agents/{agent_id}", headers=headers)
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)
