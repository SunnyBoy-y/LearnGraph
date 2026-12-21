from __future__ import annotations

import json
import sys
import textwrap
import threading
import time
from pathlib import Path

from app.core.database import SessionLocal
from app.domain.models import AuditEvent


def _write_permission_acp_script(tmp_path: Path) -> Path:
    script = tmp_path / "perm_acp_agent.py"
    script.write_text(
        textwrap.dedent(
            """
            import json, sys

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
                            "agentInfo": {"name": "PermACP", "version": "1.0.0"},
                            "agentCapabilities": {},
                        },
                    })
                elif method == "session/new":
                    send({"jsonrpc": "2.0", "id": req_id, "result": {"sessionId": "perm-ext-1"}})
                elif method == "session/prompt":
                    sid = params["sessionId"]
                    send({
                        "jsonrpc": "2.0",
                        "id": "fs-1",
                        "method": "fs/read_text_file",
                        "params": {"sessionId": sid, "path": "hello.txt"},
                    })
                    fs_reply = read_reply()
                    file_text = fs_reply.get("result", {}).get("content", "")

                    send({
                        "jsonrpc": "2.0",
                        "id": "perm-1",
                        "method": "session/request_permission",
                        "params": {
                            "sessionId": sid,
                            "toolCall": {"toolCallId": "tc-perm-1", "title": "Confirm read", "kind": "read"},
                            "options": [
                                {"optionId": "allow_once", "kind": "allow_once", "name": "Allow once"},
                                {"optionId": "deny", "kind": "reject_once", "name": "Deny"},
                            ],
                        },
                    })
                    perm_reply = read_reply()
                    outcome = perm_reply.get("result", {}).get("outcome", {})
                    send({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": {"type": "text", "text": f"{file_text}:{outcome.get('optionId')}"},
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


def test_acp_permission_and_fs_roundtrip(client, register_user, auth_headers, tmp_path: Path) -> None:
    (tmp_path / "hello.txt").write_text("workspace-data", encoding="utf-8")
    script = _write_permission_acp_script(tmp_path)
    token, workspace, *_ = register_user("acp-perm-user")
    headers = auth_headers(token, workspace)

    agent = client.post(
        "/api/v1/acp/agents",
        headers=headers,
        json={
            "agent_key": "perm-mock",
            "display_name": "Perm Mock",
            "command": [sys.executable],
            "args": [str(script)],
        },
    ).json()
    agent_id = agent["id"]
    assert client.post(f"/api/v1/acp/agents/{agent_id}/approve", headers=headers).status_code == 200
    chat_session_id = client.post("/api/v1/sessions", headers=headers, json={"title": "Perm"}).json()["id"]
    attach = client.post(
        f"/api/v1/acp/sessions/{chat_session_id}/attach",
        headers=headers,
        json={"agent_id": agent_id, "cwd": str(tmp_path)},
    )
    assert attach.status_code == 200, attach.text

    # Approve asynchronously while the prompt SSE stream waits on the Future.
    approved_ids: list[str] = []
    stop_poll = threading.Event()

    def approver() -> None:
        deadline = time.time() + 10.0
        while not stop_poll.is_set() and time.time() < deadline:
            resp = client.get(f"/api/v1/acp/sessions/{chat_session_id}/permissions", headers=headers)
            if resp.status_code == 200:
                items = resp.json()
                if items:
                    req_id = items[0]["request_id"]
                    dec = client.post(
                        f"/api/v1/acp/sessions/{chat_session_id}/permissions/{req_id}",
                        headers=headers,
                        json={"outcome": "selected", "option_id": "allow_once"},
                    )
                    if dec.status_code == 200:
                        approved_ids.append(req_id)
                        return
            time.sleep(0.05)

    worker = threading.Thread(target=approver, daemon=True)
    worker.start()
    try:
        with client.stream(
            "POST",
            f"/api/v1/acp/sessions/{chat_session_id}/prompt",
            headers=headers,
            json={"content": "read and confirm"},
        ) as stream_resp:
            assert stream_resp.status_code == 200
            raw_sse = "".join(stream_resp.iter_text())
    finally:
        stop_poll.set()
        worker.join(timeout=5.0)

    assert len(approved_ids) == 1
    assert "event: acp.permission_request" in raw_sse
    assert "workspace-data:allow_once" in raw_sse
    assert "event: message.completed" in raw_sse

    with SessionLocal() as db:
        audit = (
            db.query(AuditEvent)
            .filter(
                AuditEvent.workspace_id == workspace,
                AuditEvent.action == "acp.permission_decision",
            )
            .first()
        )
        assert audit is not None
        assert audit.details["option_id"] == "allow_once"

    client.delete(f"/api/v1/acp/agents/{agent_id}", headers=headers)
