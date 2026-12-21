from __future__ import annotations

import json
import sys
import textwrap
from pathlib import Path

from app.core.database import SessionLocal
from app.domain.models import Message


def _write_mock_acp_script(tmp_path: Path) -> Path:
    script = tmp_path / "mock_acp_agent.py"
    script.write_text(
        textwrap.dedent(
            """
            import json, sys, time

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
                    send({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "protocolVersion": 1,
                            "agentInfo": {"name": "MockACP", "version": "0.1.0"},
                            "agentCapabilities": {
                                "loadSession": True,
                                "mcpCapabilities": {"http": True},
                            },
                            "authMethods": [],
                        },
                    })
                elif method == "session/new":
                    sid = "ext-session-1"
                    send({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "sessionId": sid,
                            "modes": {
                                "currentModeId": "default",
                                "availableModes": [
                                    {"id": "default", "name": "Default"},
                                    {"id": "plan", "name": "Plan"},
                                ],
                            },
                            "models": {
                                "currentModelId": "mock-model-1",
                                "availableModels": [{"modelId": "mock-model-1", "name": "Mock 1"}],
                            },
                            "configOptions": [
                                {
                                    "id": "model",
                                    "name": "Model",
                                    "type": "select",
                                    "currentValue": "mock-model-1",
                                    "options": [{"value": "mock-model-1", "name": "Mock 1"}],
                                }
                            ],
                        },
                    })
                    send({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "available_commands_update",
                                "availableCommands": [{"name": "compact", "description": "Compact"}],
                            },
                        },
                    })
                    send({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {"sessionUpdate": "usage_update", "used": 10, "size": 1000},
                        },
                    })
                elif method == "session/load":
                    send({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {"sessionId": params.get("sessionId")},
                    })
                elif method == "session/prompt":
                    sid = params.get("sessionId")
                    send({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "agent_thought_chunk",
                                "content": {"type": "text", "text": "Reasoning."},
                            },
                        },
                    })
                    send({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "tool_call",
                                "toolCallId": "tc-1",
                                "title": "Inspect README",
                                "kind": "read",
                                "status": "completed",
                            },
                        },
                    })
                    send({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": {"type": "text", "text": "Echo: "},
                            },
                        },
                    })
                    user_text = params.get("prompt", [{}])[-1].get("text", "")
                    send({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": sid,
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": {"type": "text", "text": user_text},
                            },
                        },
                    })
                    send({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {"stopReason": "end_turn"},
                    })
                elif method == "session/set_mode":
                    send({"jsonrpc": "2.0", "id": req_id, "result": {}})
                elif method == "session/set_config_option":
                    send({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "configOptions": [
                                {
                                    "id": params.get("configId"),
                                    "name": "Model",
                                    "type": "select",
                                    "currentValue": params.get("value"),
                                    "options": [
                                        {"value": "mock-model-1", "name": "Mock 1"},
                                        {"value": "mock-model-2", "name": "Mock 2"},
                                    ],
                                }
                            ]
                        },
                    })
                elif method == "session/cancel":
                    continue
            """
        ).strip()
        + "\n",
        encoding="utf-8",
    )
    return script


def test_acp_router_full_lifecycle(client, register_user, auth_headers, tmp_path: Path) -> None:
    script = _write_mock_acp_script(tmp_path)
    token, workspace, *_ = register_user("acp-owner")
    headers = auth_headers(token, workspace)

    # Create agent (default unapproved; secret env must never be echoed).
    create_resp = client.post(
        "/api/v1/acp/agents",
        headers=headers,
        json={
            "agent_key": "mock-agy",
            "display_name": "Mock ACP",
            "command": [sys.executable],
            "args": [str(script)],
            "env": {"SECRET_TOKEN": "top-secret-value"},
        },
    )
    assert create_resp.status_code == 201, create_resp.text
    agent = create_resp.json()
    agent_id = agent["id"]
    assert agent["launch_status"] == "unapproved"
    assert agent["env_keys"] == ["SECRET_TOKEN"]
    assert "top-secret-value" not in create_resp.text

    # Unapproved agent must fail closed.
    probe_denied = client.post(f"/api/v1/acp/agents/{agent_id}/probe", headers=headers)
    assert probe_denied.status_code == 403

    # Create a chat session.
    sess_resp = client.post(
        "/api/v1/sessions",
        headers=headers,
        json={"title": "ACP 测试会话"},
    )
    assert sess_resp.status_code in {200, 201}, sess_resp.text
    chat_session_id = sess_resp.json()["id"]

    attach_denied = client.post(
        f"/api/v1/acp/sessions/{chat_session_id}/attach",
        headers=headers,
        json={"agent_id": agent_id},
    )
    assert attach_denied.status_code == 403

    # Approve and probe.
    approve_resp = client.post(f"/api/v1/acp/agents/{agent_id}/approve", headers=headers)
    assert approve_resp.status_code == 200
    assert approve_resp.json()["launch_status"] == "approved"

    probe_resp = client.post(f"/api/v1/acp/agents/{agent_id}/probe", headers=headers)
    assert probe_resp.status_code == 200, probe_resp.text
    probe = probe_resp.json()
    assert probe["protocol_version"] == 1
    assert probe["agent_capabilities"]["mcpCapabilities"]["http"] is True

    # Attach session and verify metadata captured.
    attach_resp = client.post(
        f"/api/v1/acp/sessions/{chat_session_id}/attach",
        headers=headers,
        json={"agent_id": agent_id, "cwd": str(tmp_path)},
    )
    assert attach_resp.status_code == 200, attach_resp.text
    binding = attach_resp.json()
    assert binding["external_session_id"] == "ext-session-1"
    assert binding["current_mode"] == "default"
    assert binding["usage_json"] == {"used": 10, "size": 1000}
    assert binding["available_commands_json"][0]["name"] == "compact"

    # Stream a prompt over SSE and verify persisted messages.
    with client.stream(
        "POST",
        f"/api/v1/acp/sessions/{chat_session_id}/prompt",
        headers=headers,
        json={"content": "hello learn graph"},
    ) as stream_resp:
        assert stream_resp.status_code == 200
        raw_sse = "".join(stream_resp.iter_text())

    assert "event: message.started" in raw_sse
    assert "event: part.delta" in raw_sse
    assert "event: part.updated" in raw_sse
    assert "event: message.completed" in raw_sse
    assert "hello learn graph" in raw_sse

    with SessionLocal() as db:
        messages = (
            db.query(Message)
            .filter(Message.workspace_id == workspace, Message.session_id == chat_session_id)
            .order_by(Message.created_at.asc())
            .all()
        )
        assert len(messages) == 2
        assert messages[0].role == "user"
        assert messages[0].content == "hello learn graph"
        assert messages[1].role == "assistant"
        assert messages[1].status == "completed"
        assert messages[1].content == "Echo: hello learn graph"
        assert [p["type"] for p in messages[1].parts] == [
            "reasoning_content",
            "tool_call",
            "text",
        ]

    # Update mode and config option.
    cfg_resp = client.patch(
        f"/api/v1/acp/sessions/{chat_session_id}/config",
        headers=headers,
        json={"mode_id": "plan", "config_id": "model", "value": "mock-model-2"},
    )
    assert cfg_resp.status_code == 200, cfg_resp.text
    updated_binding = cfg_resp.json()
    assert updated_binding["current_mode"] == "plan"
    assert updated_binding["config_options_json"][0]["currentValue"] == "mock-model-2"
    assert updated_binding["current_model"] == "mock-model-2"
    assert updated_binding["models_json"]["currentModelId"] == "mock-model-2"
    from app.services.acp import acp_supervisor

    model_meta = acp_supervisor()._connections[(workspace, agent_id)].meta_buffers[updated_binding["external_session_id"]]
    assert model_meta["current_model"] == "mock-model-2"
    assert model_meta["models"]["currentModelId"] == "mock-model-2"

    # Cancel endpoint responds cleanly.
    cancel_resp = client.post(
        f"/api/v1/acp/sessions/{chat_session_id}/cancel",
        headers=headers,
    )
    assert cancel_resp.status_code == 200
    assert cancel_resp.json() == {"cancelled": True}

    # Changing command/args resets approval status.
    patch_resp = client.patch(
        f"/api/v1/acp/agents/{agent_id}",
        headers=headers,
        json={"args": [str(script), "--changed"]},
    )
    assert patch_resp.status_code == 200
    assert patch_resp.json()["launch_status"] == "unapproved"

    # Delete agent.
    del_resp = client.delete(f"/api/v1/acp/agents/{agent_id}", headers=headers)
    assert del_resp.status_code == 204
    assert client.get("/api/v1/acp/agents", headers=headers).json() == []


def test_acp_auto_recovers_after_disconnect_and_resolves_repo_root_cwd(
    client, register_user, auth_headers, tmp_path: Path, monkeypatch
) -> None:
    import asyncio
    from types import SimpleNamespace
    from app.services.acp import acp_supervisor

    # Verify resolve_default_cwd climbs from <repo>/backend to <repo>.
    fake_repo = tmp_path / "repo"
    (fake_repo / "backend").mkdir(parents=True)
    (fake_repo / "frontend").mkdir(parents=True)
    monkeypatch.chdir(fake_repo / "backend")
    resolved_cwd = acp_supervisor().resolve_default_cwd(
        None,
        workspace_id="ws",
        chat_session=SimpleNamespace(project_id=None),
        agent=SimpleNamespace(default_cwd=None),
        requested_cwd=None,
    )
    assert Path(resolved_cwd) == fake_repo.resolve()

    script = _write_mock_acp_script(tmp_path)
    token, workspace, *_ = register_user("acp-recover-owner")
    headers = auth_headers(token, workspace)
    agent_id = client.post(
        "/api/v1/acp/agents",
        headers=headers,
        json={
            "agent_key": "mock-recover",
            "display_name": "Mock Recover",
            "command": [sys.executable],
            "args": [str(script)],
        },
    ).json()["id"]
    assert client.post(f"/api/v1/acp/agents/{agent_id}/approve", headers=headers).status_code == 200
    chat_session_id = client.post("/api/v1/sessions", headers=headers, json={"title": "Recover"}).json()["id"]

    attach_resp = client.post(
        f"/api/v1/acp/sessions/{chat_session_id}/attach",
        headers=headers,
        json={"agent_id": agent_id, "cwd": str(tmp_path)},
    )
    assert attach_resp.status_code == 200, attach_resp.text

    # Simulate backend/subprocess restart: drop active in-memory connection.
    asyncio.run(acp_supervisor().disconnect_agent(workspace, agent_id))

    # Next config update and prompt must auto-reattach cleanly.
    cfg_resp = client.patch(
        f"/api/v1/acp/sessions/{chat_session_id}/config",
        headers=headers,
        json={"mode_id": "plan"},
    )
    assert cfg_resp.status_code == 200, cfg_resp.text
    assert cfg_resp.json()["current_mode"] == "plan"

    asyncio.run(acp_supervisor().disconnect_agent(workspace, agent_id))
    with client.stream(
        "POST",
        f"/api/v1/acp/sessions/{chat_session_id}/prompt",
        headers=headers,
        json={"content": "after restart"},
    ) as stream_resp:
        assert stream_resp.status_code == 200
        raw_sse = "".join(stream_resp.iter_text())
    assert "event: message.completed" in raw_sse
    assert "after restart" in raw_sse

    assert client.delete(f"/api/v1/acp/agents/{agent_id}", headers=headers).status_code == 204
