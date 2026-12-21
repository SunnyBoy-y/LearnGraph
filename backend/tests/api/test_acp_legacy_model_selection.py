from __future__ import annotations

import json
from pathlib import Path
import sys
import textwrap

import pytest

from app.core.database import SessionLocal
from app.domain.acp_models import ACPSessionBinding
from app.services.acp import acp_supervisor


def _attach_legacy_agent(client, register_user, auth_headers, tmp_path, behavior="accept"):
    log = tmp_path / "legacy-model-requests.jsonl"
    script = tmp_path / "legacy_model_agent.py"
    script.write_text(textwrap.dedent(r"""
        import json, sys, uuid
        log_path = __LOG__
        behavior = __BEHAVIOR__
        sessions = {}
        available = [{"modelId": "model-a", "name": "Model A"}, {"modelId": "model-b", "name": "Model B"}]

        def send(value):
            print(json.dumps(value), flush=True)

        for line in sys.stdin:
            if not line.strip():
                continue
            msg = json.loads(line)
            with open(log_path, "a", encoding="utf-8") as output:
                output.write(json.dumps(msg) + chr(10))
            method = msg.get("method")
            params = msg.get("params") or {}
            if method == "initialize":
                result = {"protocolVersion": 1, "agentInfo": {"name": "LegacyModels"}, "agentCapabilities": {}}
            elif method == "session/new":
                sid = uuid.uuid4().hex
                sessions[sid] = "model-a"
                result = {"sessionId": sid, "models": {"currentModelId": "model-a", "availableModels": available}}
            elif method == "session/set_model":
                if behavior != "accept":
                    code = -32601 if behavior == "unsupported" else -32000
                    send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": code, "message": "Model switch rejected"}})
                    continue
                if params.get("modelId") not in {"model-a", "model-b"}:
                    send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32602, "message": "Unknown model"}})
                    continue
                sessions[params["sessionId"]] = params["modelId"]
                result = {}
            elif method == "session/prompt":
                sid = params["sessionId"]
                send({"jsonrpc": "2.0", "method": "session/update", "params": {
                    "sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "using:" + sessions[sid]}}
                }})
                result = {"stopReason": "end_turn"}
            elif method == "session/cancel":
                continue
            else:
                send({"jsonrpc": "2.0", "id": msg.get("id"), "error": {"code": -32601, "message": "Unexpected request: " + str(method)}})
                continue
            send({"jsonrpc": "2.0", "id": msg["id"], "result": result})
    """).replace("__LOG__", repr(str(log))).replace("__BEHAVIOR__", repr(behavior)), encoding="utf-8")
    token, workspace, *_ = register_user("acp-legacy-model")
    headers = auth_headers(token, workspace)
    created = client.post("/api/v1/acp/agents", headers=headers, json={
        "agent_key": "legacy-model", "display_name": "Legacy model agent",
        "command": [sys.executable], "args": [str(script)], "inject_learngraph_mcp": False,
    })
    assert created.status_code == 201, created.text
    aid = created.json()["id"]
    assert client.post(f"/api/v1/acp/agents/{aid}/approve", headers=headers).status_code == 200
    sid = client.post("/api/v1/sessions", headers=headers, json={"title": "Legacy models"}).json()["id"]
    attached = client.post(f"/api/v1/acp/sessions/{sid}/attach", headers=headers, json={"agent_id": aid, "cwd": str(tmp_path)})
    assert attached.status_code == 200, attached.text
    assert attached.json()["config_options_json"] == []
    assert attached.json()["models_json"]["currentModelId"] == "model-a"
    return headers, workspace, aid, sid, attached.json()["external_session_id"], log


def _assert_model_state(client, headers, workspace, aid, sid, ext_sid, model_id):
    response = client.get(f"/api/v1/acp/sessions/{sid}", headers=headers)
    assert response.status_code == 200, response.text
    binding = response.json()
    assert binding["current_model"] == model_id
    assert binding["models_json"]["currentModelId"] == model_id
    assert len(binding["models_json"]["availableModels"]) == 2
    assert binding["config_options_json"] == []
    with SessionLocal() as db:
        persisted = db.query(ACPSessionBinding).filter_by(workspace_id=workspace, chat_session_id=sid).one()
        assert persisted.current_model == model_id
        assert persisted.models_json == binding["models_json"]
    metadata = acp_supervisor()._connections[(workspace, aid)].meta_buffers[ext_sid]
    assert metadata["current_model"] == model_id
    assert metadata["models"] == binding["models_json"]


def test_legacy_models_only_switch_uses_real_sdk_rpc_and_syncs_state(
    client, register_user, auth_headers, tmp_path,
):
    headers, workspace, aid, sid, ext_sid, log = _attach_legacy_agent(client, register_user, auth_headers, tmp_path)
    try:
        response = client.patch(f"/api/v1/acp/sessions/{sid}/config", headers=headers, json={"model_id": "model-b"})
        assert response.status_code == 200, response.text
        assert response.json()["current_model"] == "model-b"
        assert response.json()["models_json"]["currentModelId"] == "model-b"
        _assert_model_state(client, headers, workspace, aid, sid, ext_sid, "model-b")
        prompt = client.post(f"/api/v1/acp/sessions/{sid}/prompt", headers=headers, json={"content": "report selected model"})
        assert prompt.status_code == 200, prompt.text
        assert "using:model-b" in prompt.text
        assert "message.completed" in prompt.text
        _assert_model_state(client, headers, workspace, aid, sid, ext_sid, "model-b")
        for invalid in ({}, {"model_id": ""}, {"model_id": "model-a", "config_id": "model", "value": "model-a"}):
            assert client.patch(f"/api/v1/acp/sessions/{sid}/config", headers=headers, json=invalid).status_code == 422
        requests = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
        switches = [req for req in requests if req.get("method") == "session/set_model"]
        assert len(switches) == 1
        assert switches[0]["params"] == {"sessionId": ext_sid, "modelId": "model-b"}
        assert not any(req.get("method") in {"_session/set_model", "session/set_config_option"} for req in requests)
    finally:
        client.delete(f"/api/v1/acp/agents/{aid}", headers=headers)


@pytest.mark.parametrize("behavior", ["reject", "unsupported"])
def test_legacy_model_switch_rpc_failure_preserves_persisted_and_live_model(
    client, register_user, auth_headers, tmp_path, behavior,
):
    headers, workspace, aid, sid, ext_sid, log = _attach_legacy_agent(client, register_user, auth_headers, tmp_path, behavior)
    try:
        response = client.patch(f"/api/v1/acp/sessions/{sid}/config", headers=headers, json={"model_id": "model-b"})
        assert response.status_code == 502, response.text
        assert "acp_config_failed" in response.text
        _assert_model_state(client, headers, workspace, aid, sid, ext_sid, "model-a")
        requests = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
        assert any(req.get("method") == "session/set_model" for req in requests)
    finally:
        client.delete(f"/api/v1/acp/agents/{aid}", headers=headers)


def test_legacy_selected_model_replays_after_real_process_restart(
    client, register_user, auth_headers, tmp_path,
):
    headers, workspace, aid, sid, old_ext, log = _attach_legacy_agent(client, register_user, auth_headers, tmp_path)
    try:
        changed = client.patch(f"/api/v1/acp/sessions/{sid}/config", headers=headers, json={"model_id": "model-b"})
        assert changed.status_code == 200, changed.text
        client.portal.call(acp_supervisor().disconnect_agent, workspace, aid)
        prompt = client.post(f"/api/v1/acp/sessions/{sid}/prompt", headers=headers, json={"content": "report selected model after restart"})
        assert prompt.status_code == 200, prompt.text
        assert "using:model-b" in prompt.text
        assert "message.completed" in prompt.text
        new_ext = client.get(f"/api/v1/acp/sessions/{sid}", headers=headers).json()["external_session_id"]
        assert new_ext != old_ext
        _assert_model_state(client, headers, workspace, aid, sid, new_ext, "model-b")
        requests = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
        assert sum(req.get("method") == "session/new" for req in requests) == 2
        assert sum(req.get("method") == "session/set_model" for req in requests) == 2
    finally:
        client.delete(f"/api/v1/acp/agents/{aid}", headers=headers)
