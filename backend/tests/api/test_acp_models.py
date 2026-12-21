from __future__ import annotations

import json
from pathlib import Path
import sys
import textwrap

import pytest
from sqlalchemy import func, select

from app.core.database import SessionLocal
from app.domain.acp_models import ACPAgentConfig, ACPSessionBinding
from app.domain.models import ChatSession, Message
from app.services.acp import acp_supervisor
from app.services.acp.internal_mcp import acp_mcp_token_registry
from app.services.acp.transport import PopenNdjsonTransport


def _model_agent_script(tmp_path: Path, source: str) -> tuple[Path, Path]:
    log = tmp_path / "requests.jsonl"
    result: dict = {"sessionId": "models-only-session"}
    if source == "legacy":
        result["models"] = {
            "currentModelId": "model-a",
            "availableModels": [{"modelId": "model-a", "name": "Model A"}, {"modelId": "model-b", "name": "Model B"}],
        }
    elif source in {"config", "grouped", "update"}:
        choices = [{"value": "model-a", "name": "Model A"}, {"value": "model-b", "name": "Model B"}]
        if source == "grouped":
            choices = [{"group": "models", "name": "Models", "options": choices}]
        result["configOptions"] = [{
            "id": "model", "name": "Model", "type": "select",
            "currentValue": "model-a", "options": choices,
        }]
    script = tmp_path / "model_discovery_agent.py"
    script.write_text(textwrap.dedent(r"""
        import json, sys
        new_result = __RESULT__
        source = __SOURCE__
        log_path = __LOG__

        def send(value):
            print(json.dumps(value), flush=True)

        for line in sys.stdin:
            if not line.strip():
                continue
            msg = json.loads(line)
            with open(log_path, "a", encoding="utf-8") as log:
                log.write(json.dumps(msg) + "\n")
            method = msg.get("method")
            if method == "initialize":
                result = {
                    "protocolVersion": 1, "agentInfo": {"name": "ModelsOnly", "version": "1.0"},
                    "agentCapabilities": {"sessionCapabilities": {"close": {}}},
                }
            elif method == "session/new":
                if source == "failure":
                    send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32000, "message": "cannot discover models"}})
                    continue
                result = dict(new_result)
                if source == "update":
                    config = result.pop("configOptions")
                    send({
                        "jsonrpc": "2.0", "method": "session/update",
                        "params": {"sessionId": result["sessionId"], "update": {"sessionUpdate": "config_option_update", "configOptions": config}},
                    })
            elif method == "session/close":
                result = {}
            else:
                send({"jsonrpc": "2.0", "id": msg.get("id"), "error": {"code": -32601, "message": "Unexpected request"}})
                continue
            send({"jsonrpc": "2.0", "id": msg["id"], "result": result})
    """).replace("__RESULT__", repr(result)).replace("__SOURCE__", repr(source)).replace("__LOG__", repr(str(log))), encoding="utf-8")
    return script, log


def _create_model_agent(client, register_user, auth_headers, tmp_path, source="legacy", approve=True):
    script, log = _model_agent_script(tmp_path, source)
    token, workspace, *_ = register_user("acp-models")
    headers = auth_headers(token, workspace)
    response = client.post("/api/v1/acp/agents", headers=headers, json={
        "agent_key": "models-agent", "display_name": "Models agent",
        "command": [sys.executable], "args": [str(script)], "default_cwd": str(tmp_path),
    })
    assert response.status_code == 201, response.text
    aid = response.json()["id"]
    if approve:
        assert client.post(f"/api/v1/acp/agents/{aid}/approve", headers=headers).status_code == 200
    return headers, workspace, aid, log


@pytest.mark.parametrize("source", ["legacy", "config", "grouped", "update", "empty"])
def test_agent_models_discovers_and_caches_without_chat_or_credentials(
    client, register_user, auth_headers, tmp_path, monkeypatch, source,
):
    headers, workspace, aid, log = _create_model_agent(client, register_user, auth_headers, tmp_path, source)
    supervisor = acp_supervisor()
    tokens_before = set(acp_mcp_token_registry()._tokens)
    connections_before = dict(supervisor._connections)
    closed_processes = []
    original_close = PopenNdjsonTransport.close

    async def record_close(transport):
        process = transport._proc
        await original_close(transport)
        if process is not None:
            closed_processes.append(process)

    monkeypatch.setattr(PopenNdjsonTransport, "close", record_close)
    with SessionLocal() as db:
        agent = db.get(ACPAgentConfig, aid)
        agent.capabilities_json = {"retained": "metadata"}
        db.commit()
    if source == "config":
        from app.services.authorization import AuthorizationService

        monkeypatch.setattr(AuthorizationService, "workspace_permissions", lambda *_: frozenset({"workspace.read"}))
    expected = {
        "current_model": None if source == "empty" else "model-a",
        "models": [] if source == "empty" else [{"id": "model-a", "name": "Model A"}, {"id": "model-b", "name": "Model B"}],
    }
    response = client.get(f"/api/v1/acp/agents/{aid}/models", headers=headers)
    assert response.status_code == 200, response.text
    assert response.json() == {"agent_id": aid, **expected}
    with SessionLocal() as db:
        assert db.get(ACPAgentConfig, aid).capabilities_json == {"retained": "metadata", "session_models": expected}
        for model in (ChatSession, ACPSessionBinding, Message):
            assert db.scalar(select(func.count()).select_from(model).where(model.workspace_id == workspace)) == 0
    assert set(acp_mcp_token_registry()._tokens) == tokens_before
    assert supervisor._connections == connections_before
    assert (workspace, aid) not in supervisor._model_probes
    assert len(closed_processes) == 1
    assert closed_processes[0].poll() is not None
    requests = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
    assert [request["method"] for request in requests] == ["initialize", "session/new", "session/close"]
    assert requests[1]["params"]["mcpServers"] == []
    client_caps = requests[0]["params"]["clientCapabilities"]
    assert not client_caps.get("fs")
    assert not client_caps.get("terminal")
    # Cached menu is exposed by ordinary agent reads, without starting a process.
    listed = client.get("/api/v1/acp/agents", headers=headers)
    assert listed.json()[0]["capabilities_json"]["session_models"] == expected
    assert len(closed_processes) == 1


def test_agent_models_requires_approval_and_workspace_access(
    client, register_user, auth_headers, tmp_path,
):
    headers, _, aid, log = _create_model_agent(client, register_user, auth_headers, tmp_path, approve=False)
    assert client.get(f"/api/v1/acp/agents/{aid}/models", headers=headers).status_code == 403
    assert not log.exists()
    other_token, other_workspace, *_ = register_user("models-other")
    assert client.get(f"/api/v1/acp/agents/{aid}/models", headers=auth_headers(other_token, other_workspace)).status_code == 404
    assert client.get(f"/api/v1/acp/agents/{aid}/models").status_code == 401
    assert not log.exists()


def test_agent_models_allows_read_permission_and_cleans_up_failures(
    client, register_user, auth_headers, tmp_path, monkeypatch,
):
    from app.services.authorization import AuthorizationService

    headers, workspace, aid, log = _create_model_agent(client, register_user, auth_headers, tmp_path, source="failure")
    closed_processes = []
    original_close = PopenNdjsonTransport.close

    async def record_close(transport):
        process = transport._proc
        await original_close(transport)
        if process is not None:
            closed_processes.append(process)

    monkeypatch.setattr(PopenNdjsonTransport, "close", record_close)
    monkeypatch.setattr(AuthorizationService, "workspace_permissions", lambda *_: frozenset({"workspace.read"}))
    response = client.get(f"/api/v1/acp/agents/{aid}/models", headers=headers)
    assert response.status_code == 502, response.text
    assert "cannot discover models" in response.text
    assert len(closed_processes) == 1
    assert closed_processes[0].poll() is not None
    assert (workspace, aid) not in acp_supervisor()._model_probes
    assert (workspace, aid) not in acp_supervisor()._connections
    with SessionLocal() as db:
        assert "session_models" not in db.get(ACPAgentConfig, aid).capabilities_json
    assert [json.loads(line)["method"] for line in log.read_text(encoding="utf-8").splitlines()] == ["initialize", "session/new"]


def test_probe_keeps_cached_models_and_launch_change_invalidates_them(
    client, register_user, auth_headers, tmp_path,
):
    headers, _, aid, _ = _create_model_agent(client, register_user, auth_headers, tmp_path)
    try:
        model_response = client.get(f"/api/v1/acp/agents/{aid}/models", headers=headers)
        assert model_response.status_code == 200, model_response.text
        expected = {key: value for key, value in model_response.json().items() if key != "agent_id"}
        probe = client.post(f"/api/v1/acp/agents/{aid}/probe", headers=headers)
        assert probe.status_code == 200, probe.text
        assert set(probe.json()) == {"protocol_version", "agent_info", "agent_capabilities", "auth_methods"}
        assert client.get(f"/api/v1/acp/agents/{aid}", headers=headers).json()["capabilities_json"]["session_models"] == expected
        changed = client.patch(f"/api/v1/acp/agents/{aid}", headers=headers, json={"args": ["changed"]})
        assert changed.status_code == 200, changed.text
        assert "session_models" not in changed.json()["capabilities_json"]
        assert client.get(f"/api/v1/acp/agents/{aid}/models", headers=headers).status_code == 403
    finally:
        client.delete(f"/api/v1/acp/agents/{aid}", headers=headers)


def test_model_discovery_preserves_live_session_and_its_mcp_token(
    client, register_user, auth_headers, tmp_path,
):
    import runpy

    helpers = runpy.run_path(str(Path(__file__).with_name("test_acp_lifecycle_security.py")))
    headers, workspace, aid, sessions = helpers["_attach_sessions"](client, register_user, auth_headers, tmp_path)
    sid, ext_sid, token = sessions[0]
    supervisor = acp_supervisor()
    conn = supervisor._connections[(workspace, aid)]
    scope = acp_mcp_token_registry().resolve(token)
    try:
        response = client.get(f"/api/v1/acp/agents/{aid}/models", headers=headers)
        assert response.status_code == 200, response.text
        assert response.json() == {
            "agent_id": aid, "current_model": "mock-model-1",
            "models": [{"id": "mock-model-1", "name": "Mock 1"}],
        }
        assert supervisor._connections[(workspace, aid)] is conn
        assert conn.transport.running
        assert supervisor._chat_to_ext[sid] == ext_sid
        assert acp_mcp_token_registry().resolve(token) is scope
        assert helpers["_rename"](client, token, "Existing session still works").json()["result"]["isError"] is False
        with SessionLocal() as db:
            assert db.scalar(select(func.count()).select_from(ChatSession).where(ChatSession.workspace_id == workspace)) == 1
            assert db.scalar(select(func.count()).select_from(ACPSessionBinding).where(ACPSessionBinding.workspace_id == workspace)) == 1
            assert db.scalar(select(func.count()).select_from(Message).where(Message.workspace_id == workspace)) == 0
    finally:
        client.delete(f"/api/v1/acp/agents/{aid}", headers=headers)
