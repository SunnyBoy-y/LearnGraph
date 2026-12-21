from __future__ import annotations

import asyncio
from pathlib import Path
import runpy
import sys
import time

import pytest

from app.core.database import SessionLocal
from app.domain.acp_models import ACPAgentConfig, ACPSessionBinding
from app.domain.models import ChatSession, Message, User
from app.services.acp import acp_supervisor
from app.services.acp.internal_mcp import acp_mcp_token_registry
from app.services.acp.transport import ACPRPCError


def _attach_sessions(client, register_user, auth_headers, tmp_path, count=1):
    writer = runpy.run_path(str(Path(__file__).with_name("test_acp_router.py")))["_write_mock_acp_script"]
    script = writer(tmp_path)
    script.write_text(
        script.read_text(encoding="utf-8").replace(
            'sid = "ext-session-1"', 'sid = __import__("uuid").uuid4().hex',
        ), encoding="utf-8",
    )
    token, workspace, *_ = register_user("acp-lifecycle")
    headers = auth_headers(token, workspace)
    agent_resp = client.post("/api/v1/acp/agents", headers=headers, json={
        "agent_key": "lifecycle-agent", "display_name": "Lifecycle Agent",
        "command": [sys.executable], "args": [str(script)],
    })
    assert agent_resp.status_code == 201, agent_resp.text
    agent_id = agent_resp.json()["id"]
    assert client.post(f"/api/v1/acp/agents/{agent_id}/approve", headers=headers).status_code == 200
    sessions = []
    for index in range(count):
        sid = client.post("/api/v1/sessions", headers=headers, json={"title": f"Lifecycle {index}"}).json()["id"]
        attached = client.post(
            f"http://127.0.0.1/api/v1/acp/sessions/{sid}/attach", headers=headers,
            json={"agent_id": agent_id, "cwd": str(tmp_path)},
        )
        assert attached.status_code == 200, attached.text
        issued = [
            key for key, scope in acp_mcp_token_registry()._tokens.items()
            if scope.workspace_id == workspace and scope.chat_session_id == sid
        ]
        assert len(issued) == 1
        scope = acp_mcp_token_registry().resolve(issued[0])
        assert scope.agent_id == agent_id
        assert scope.launch_spec_hash
        sessions.append((sid, attached.json()["external_session_id"], issued[0]))
    return headers, workspace, agent_id, sessions


def _rename(client, token, title):
    return client.post("/api/v1/acp/mcp", headers={"Authorization": f"Bearer {token}"}, json={
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "lg_session_set_title", "arguments": {"title": title}},
    })


@pytest.mark.parametrize("action", ["revoke", "delete", "command", "disable", "disable_mcp"])
def test_agent_authority_changes_revoke_existing_mcp_token(
    client, register_user, auth_headers, tmp_path, action,
):
    headers, workspace, aid, sessions = _attach_sessions(client, register_user, auth_headers, tmp_path)
    sid, _, scoped = sessions[0]
    try:
        renamed = _rename(client, scoped, "Before authority change")
        assert renamed.status_code == 200, renamed.text
        assert renamed.json()["result"]["isError"] is False
        if action == "delete":
            changed = client.delete(f"/api/v1/acp/agents/{aid}", headers=headers)
            assert changed.status_code == 204, changed.text
        elif action == "revoke":
            changed = client.post(f"/api/v1/acp/agents/{aid}/revoke", headers=headers)
            assert changed.status_code == 200, changed.text
        else:
            payload = {
                "command": {"args": [str(tmp_path / "mock_acp_agent.py"), "--changed"]},
                "disable": {"enabled": False}, "disable_mcp": {"inject_learngraph_mcp": False},
            }[action]
            changed = client.patch(f"/api/v1/acp/agents/{aid}", headers=headers, json=payload)
            assert changed.status_code == 200, changed.text
        assert acp_mcp_token_registry().resolve(scoped) is None
        assert _rename(client, scoped, "Unauthorized title").status_code == 401
        assert client.get(f"/api/v1/sessions/{sid}", headers=headers).json()["title"] == "Before authority change"
        if action in {"revoke", "command"}:
            assert client.post(f"/api/v1/acp/agents/{aid}/approve", headers=headers).status_code == 200
            assert _rename(client, scoped, "Still unauthorized").status_code == 401
        assert (workspace, aid) not in acp_supervisor()._connections
    finally:
        client.delete(f"/api/v1/acp/agents/{aid}", headers=headers)
        acp_mcp_token_registry().revoke_session(sid)


@pytest.mark.parametrize("change", ["revoke", "command", "disable_user", "close_session"])
def test_mcp_checks_live_authority_even_without_disconnect(
    client, register_user, auth_headers, tmp_path, change,
):
    headers, workspace, aid, sessions = _attach_sessions(client, register_user, auth_headers, tmp_path)
    sid, _, scoped = sessions[0]
    scope = acp_mcp_token_registry().resolve(scoped)
    try:
        with SessionLocal() as db:
            if change == "disable_user":
                db.get(User, scope.actor_id).status = "disabled"
            elif change == "close_session":
                db.get(ChatSession, sid).status = "closed"
            elif change == "revoke":
                db.get(ACPAgentConfig, aid).launch_status = "revoked"
            else:
                # A stale stored hash must not approve a changed command.
                db.get(ACPAgentConfig, aid).args = ["changed-without-reapproval"]
            db.commit()
        assert acp_mcp_token_registry().resolve(scoped) is not None
        assert _rename(client, scoped, "Unauthorized title").status_code == 401
        assert acp_mcp_token_registry().resolve(scoped) is None
        with SessionLocal() as db:
            db.get(User, scope.actor_id).status = "active"
            db.commit()
        assert client.get(f"/api/v1/sessions/{sid}", headers=headers).json()["title"] == "Lifecycle 0"
    finally:
        client.portal.call(acp_supervisor().disconnect_agent, workspace, aid)
        acp_mcp_token_registry().revoke_session(sid)


def test_mcp_rechecks_current_workspace_permissions(
    client, register_user, auth_headers, tmp_path, monkeypatch,
):
    from app.services.authorization import AuthorizationService

    headers, _, aid, sessions = _attach_sessions(client, register_user, auth_headers, tmp_path)
    sid, _, scoped = sessions[0]
    try:
        with monkeypatch.context() as patch:
            patch.setattr(AuthorizationService, "workspace_permissions", lambda *_: frozenset({"workspace.read"}))
            denied = _rename(client, scoped, "No longer allowed")
        assert denied.status_code == 200, denied.text
        assert denied.json()["result"]["isError"] is True
        assert client.get(f"/api/v1/sessions/{sid}", headers=headers).json()["title"] == "Lifecycle 0"
    finally:
        client.delete(f"/api/v1/acp/agents/{aid}", headers=headers)


def test_detach_checks_workspace_and_handles_never_attached_session(
    client, register_user, auth_headers, tmp_path,
):
    headers, _, aid, sessions = _attach_sessions(client, register_user, auth_headers, tmp_path)
    sid, _, scoped = sessions[0]
    other_token, other_workspace, *_ = register_user("acp-other-workspace")
    other_headers = auth_headers(other_token, other_workspace)
    try:
        assert client.delete(f"/api/v1/acp/sessions/{sid}", headers=other_headers).status_code == 404
        assert client.get(f"/api/v1/acp/sessions/{sid}", headers=headers).json() is not None
        assert _rename(client, scoped, "Still attached").json()["result"]["isError"] is False
        new_sid = client.post("/api/v1/sessions", headers=headers, json={"title": "Never attached"}).json()["id"]
        assert client.delete(f"/api/v1/acp/sessions/{new_sid}", headers=headers).status_code == 204
        assert client.delete("/api/v1/acp/sessions/missing-session", headers=headers).status_code == 404
    finally:
        client.delete(f"/api/v1/acp/agents/{aid}", headers=headers)


def test_detach_persists_and_only_cleans_up_target_session(
    client, register_user, auth_headers, tmp_path,
):
    headers, workspace, aid, sessions = _attach_sessions(client, register_user, auth_headers, tmp_path, count=2)
    sid, ext_sid, scoped = sessions[0]
    other_sid, other_ext, other_token = sessions[1]
    supervisor = acp_supervisor()
    conn = supervisor._connections[(workspace, aid)]

    async def wait_for_permission():
        return await supervisor.permissions.request_permission(
            workspace_id=workspace, chat_session_id=sid, external_session_id=ext_sid,
            tool_call={"kind": "read", "title": "Pending read"},
            options=[{"optionId": "allow", "kind": "allow_always"}], timeout=0,
        )

    pending = client.portal.start_task_soon(wait_for_permission)
    try:
        client.portal.call(asyncio.sleep, 0)
        assert supervisor.permissions.list_pending(workspace, sid)
        supervisor.permissions._remembered[(sid, "read:remembered")] = "allow"
        supervisor.permissions._remembered[(other_sid, "read:remembered")] = "allow"
        response = client.delete(f"/api/v1/acp/sessions/{sid}", headers=headers)
        assert response.status_code == 204, response.text
        assert response.content == b""
        assert client.delete(f"/api/v1/acp/sessions/{sid}", headers=headers).status_code == 204
        assert client.get(f"/api/v1/acp/sessions/{sid}", headers=headers).json() is None
        with SessionLocal() as db:
            assert db.query(ACPSessionBinding).filter_by(workspace_id=workspace, chat_session_id=sid).first() is None
        assert pending.result(timeout=5) == {"outcome": {"outcome": "cancelled"}}
        assert supervisor.permissions.list_pending(workspace, sid) == []
        assert (sid, "read:remembered") not in supervisor.permissions._remembered
        assert (other_sid, "read:remembered") in supervisor.permissions._remembered
        assert sid not in supervisor._chat_to_ext
        assert ext_sid not in supervisor._ext_to_conn
        assert ext_sid not in conn.meta_buffers
        with pytest.raises(ACPRPCError):
            supervisor.bridge._require_session(ext_sid)
        assert _rename(client, scoped, "Unauthorized title").status_code == 401
        assert supervisor._connections[(workspace, aid)] is conn
        assert conn.transport.running
        assert supervisor._chat_to_ext[other_sid] == other_ext
        renamed = _rename(client, other_token, "Other session still works")
        assert renamed.status_code == 200, renamed.text
        assert renamed.json()["result"]["isError"] is False
        prompt = client.post(f"/api/v1/acp/sessions/{other_sid}/prompt", headers=headers, json={"content": "still attached"})
        assert prompt.status_code == 200, prompt.text
        assert "message.completed" in prompt.text
    finally:
        client.delete(f"/api/v1/acp/agents/{aid}", headers=headers)


def test_detach_cancels_running_prompt_and_pending_permission(
    client, register_user, auth_headers, tmp_path,
):
    writer = runpy.run_path(str(Path(__file__).with_name("test_acp_permissions.py")))["_write_permission_acp_script"]
    script = writer(tmp_path)
    (tmp_path / "hello.txt").write_text("data", encoding="utf-8")
    token, workspace, *_ = register_user("acp-detach-running")
    headers = auth_headers(token, workspace)
    aid = client.post("/api/v1/acp/agents", headers=headers, json={
        "agent_key": "detach-running", "display_name": "Detach running",
        "command": [sys.executable], "args": [str(script)],
    }).json()["id"]
    assert client.post(f"/api/v1/acp/agents/{aid}/approve", headers=headers).status_code == 200
    sid = client.post("/api/v1/sessions", headers=headers, json={"title": "Running"}).json()["id"]
    attached = client.post(f"/api/v1/acp/sessions/{sid}/attach", headers=headers, json={"agent_id": aid, "cwd": str(tmp_path)})
    assert attached.status_code == 200, attached.text
    supervisor = acp_supervisor()

    async def consume_prompt():
        return await asyncio.to_thread(
            client.post, f"/api/v1/acp/sessions/{sid}/prompt", headers=headers,
            json={"content": "read and wait for approval"},
        )

    running = client.portal.start_task_soon(consume_prompt)
    try:
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            pending = client.get(f"/api/v1/acp/sessions/{sid}/permissions", headers=headers).json()
            if pending:
                break
            time.sleep(0.02)
        assert pending, "Prompt never requested permission"
        response = client.delete(f"/api/v1/acp/sessions/{sid}", headers=headers)
        assert response.status_code == 204, response.text
        prompt_response = running.result(timeout=5)
        assert prompt_response.status_code == 200, prompt_response.text
        assert "event: message.cancelled" in prompt_response.text
        assert supervisor.permissions.list_pending(workspace, sid) == []
        assert not any(key[2] == sid for key in supervisor._prompt_tasks)
        with SessionLocal() as db:
            messages = db.query(Message).filter_by(workspace_id=workspace, session_id=sid, role="assistant").all()
            assert len(messages) == 1
            assert messages[0].status == "cancelled"
    finally:
        client.delete(f"/api/v1/acp/agents/{aid}", headers=headers)
