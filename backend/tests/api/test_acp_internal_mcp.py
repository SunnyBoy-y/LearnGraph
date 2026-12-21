from __future__ import annotations

import asyncio
import importlib.util
from pathlib import Path
import json

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.domain.acp_models import ACPAgentConfig
from app.domain.extension_models import MCPServer
from app.services.acp.internal_mcp import acp_mcp_token_registry
from app.services.acp.mcp_bridge import build_mcp_servers_for_session


def test_internal_mcp_auth_allowlist_and_tools_call(client, register_user, auth_headers) -> None:
    token, workspace, *_ = register_user("acp-mcp-owner")
    headers = auth_headers(token, workspace)
    me = client.get("/api/v1/auth/me", headers=headers).json()
    chat_session_id = client.post("/api/v1/sessions", headers=headers, json={"title": "MCP"}).json()["id"]

    # No token and invalid token must fail with 401.
    assert client.post("/api/v1/acp/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "initialize"}).status_code == 401
    assert (
        client.post(
            "/api/v1/acp/mcp",
            headers={"Authorization": "Bearer bad-token"},
            json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
        ).status_code
        == 401
    )

    scoped = acp_mcp_token_registry().issue(
        workspace_id=workspace,
        chat_session_id=chat_session_id,
        actor_id=me["id"],
        tenant_id=me["tenant_id"],
        permissions=frozenset({"workspace.read", "workspace.write"}),
    )
    mcp_headers = {"Authorization": f"Bearer {scoped}"}

    try:
        init_resp = client.post(
            "/api/v1/acp/mcp",
            headers=mcp_headers,
            json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        )
        assert init_resp.status_code == 200
        assert init_resp.json()["result"]["serverInfo"]["name"] == "learngraph"

        notif_resp = client.post(
            "/api/v1/acp/mcp",
            headers=mcp_headers,
            json={"jsonrpc": "2.0", "method": "notifications/initialized"},
        )
        assert notif_resp.status_code == 202

        list_resp = client.post(
            "/api/v1/acp/mcp",
            headers=mcp_headers,
            json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        )
        assert list_resp.status_code == 200
        names = {tool["name"] for tool in list_resp.json()["result"]["tools"]}
        assert "list_study_notes" in names
        assert "canvas_emit_trusted_component" in names
        assert "lg_graph_list" in names
        assert "lg_graph_read" in names
        assert "lg_session_set_title" in names
        assert not any(n.startswith("desktop_") or n.startswith("sandbox_") for n in names)

        # Call lg_session_set_title and confirm persisted session title updates.
        rename_resp = client.post(
            "/api/v1/acp/mcp",
            headers=mcp_headers,
            json={
                "jsonrpc": "2.0",
                "id": 20,
                "method": "tools/call",
                "params": {"name": "lg_session_set_title", "arguments": {"title": "ACP联调与自动命名"}},
            },
        )
        assert rename_resp.status_code == 200
        assert rename_resp.json()["result"]["isError"] is False
        assert json.loads(rename_resp.json()["result"]["content"][0]["text"])["title"] == "ACP联调与自动命名"
        assert client.get(f"/api/v1/sessions/{chat_session_id}", headers=headers).json()["title"] == "ACP联调与自动命名"

        # Call disallowed tool -> RPC error.
        denied_resp = client.post(
            "/api/v1/acp/mcp",
            headers=mcp_headers,
            json={
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "desktop_run_command", "arguments": {"command": "whoami"}},
            },
        )
        assert denied_resp.status_code == 200
        assert denied_resp.json()["error"]["code"] == -32602

        # Call real allowed tool: list_study_notes.
        notes_resp = client.post(
            "/api/v1/acp/mcp",
            headers=mcp_headers,
            json={
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": "list_study_notes", "arguments": {}},
            },
        )
        assert notes_resp.status_code == 200
        result = notes_resp.json()["result"]
        assert result["isError"] is False
        assert isinstance(json.loads(result["content"][0]["text"]), dict)

        # Call canvas_emit_trusted_component.
        card_resp = client.post(
            "/api/v1/acp/mcp",
            headers=mcp_headers,
            json={
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "canvas_emit_trusted_component",
                    "arguments": {
                        "component_type": "metric_card",
                        "props": {
                            "title": "学习进度",
                            "metrics": [{"label": "完成率", "value": "80%"}],
                        },
                    },
                },
            },
        )
        assert card_resp.status_code == 200
        assert card_resp.json()["result"]["isError"] is False
    finally:
        acp_mcp_token_registry().revoke_session(chat_session_id)


def test_desktop_boundary_allows_valid_acp_mcp_token_only() -> None:
    desktop_host_path = Path(__file__).resolve().parents[3] / "desktop" / "host" / "desktop_host.py"
    spec = importlib.util.spec_from_file_location("desktop_host_test", desktop_host_path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    async def dummy_app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    boundary = module.DesktopBoundary(
        dummy_app,
        authority="127.0.0.1:18762",
        ticket="ticket-1",
        make_session=lambda: {},
    )
    scoped = acp_mcp_token_registry().issue(
        workspace_id="w1",
        chat_session_id="s1",
        actor_id="u1",
        tenant_id="t1",
        permissions=frozenset({"workspace.read"}),
    )

    async def call(path: str, auth: str | None) -> int:
        headers = [(b"host", b"127.0.0.1:18762")]
        if auth:
            headers.append((b"authorization", auth.encode("ascii")))
        status_holder: list[int] = []

        async def send(msg):
            if msg["type"] == "http.response.start":
                status_holder.append(msg["status"])

        async def receive():
            return {"type": "http.request", "body": b"{}", "more_body": False}

        await boundary({"type": "http", "method": "POST", "path": path, "headers": headers}, receive, send)
        return status_holder[0]

    try:
        assert asyncio.run(call("/api/v1/acp/mcp", f"Bearer {scoped}")) == 200
        assert asyncio.run(call("/api/v1/acp/mcp", "Bearer wrong")) == 403
        assert asyncio.run(call("/api/v1/acp/mcp", None)) == 403
        assert asyncio.run(call("/api/v1/sessions", f"Bearer {scoped}")) == 403
    finally:
        acp_mcp_token_registry().revoke_session("s1")


def test_mcp_bridge_injects_internal_and_passthrough(register_user) -> None:
    _, workspace, *_ = register_user("acp-bridge-user")
    with SessionLocal() as db:
        ext_http = MCPServer(
            workspace_id=workspace,
            server_key="ext-http",
            display_name="Ext HTTP",
            source="test",
            version="1.0",
            transport="http",
            endpoint_url="http://127.0.0.1:9999/mcp",
            manifest_hash="h1",
            enabled=True,
            status="active",
        )
        ext_stdio_unapproved = MCPServer(
            workspace_id=workspace,
            server_key="ext-unapproved",
            display_name="Ext Unapproved",
            source="test",
            version="1.0",
            transport="stdio",
            launch_command=["node", "srv.js"],
            launch_status="unapproved",
            manifest_hash="h2",
            enabled=True,
            status="active",
        )
        ext_stdio_approved = MCPServer(
            workspace_id=workspace,
            server_key="ext-approved",
            display_name="Ext Approved",
            source="test",
            version="1.0",
            transport="stdio",
            launch_command=["node", "ok.js"],
            launch_status="approved",
            manifest_hash="h3",
            enabled=True,
            status="active",
        )
        db.add_all([ext_http, ext_stdio_unapproved, ext_stdio_approved])
        db.commit()

        agent = ACPAgentConfig(
            workspace_id=workspace,
            agent_key="agy-test",
            display_name="agy",
            command=["agy"],
            args=["acp", "--stdio"],
            inject_learngraph_mcp=True,
            passthrough_external_mcp=True,
        )
        servers, issued = build_mcp_servers_for_session(
            db,
            get_settings(),
            workspace_id=workspace,
            chat_session_id="chat-bridge-1",
            actor_id="u1",
            tenant_id="t1",
            permissions=frozenset({"workspace.read"}),
            agent=agent,
            agent_capabilities={"mcpCapabilities": {"http": True}},
            internal_mcp_url="http://127.0.0.1:18762/api/v1/acp/mcp",
        )
        try:
            names = [s["name"] for s in servers]
            assert names == ["learngraph", "ext-http", "ext-approved"]
            assert issued is not None
            assert servers[0]["headers"] == [{"name": "Authorization", "value": f"Bearer {issued}"}]
        finally:
            acp_mcp_token_registry().revoke_session("chat-bridge-1")


def test_internal_mcp_lg_graph_list_and_permission_gate(client, register_user, auth_headers) -> None:
    from app.domain.models import Goal, Graph, GraphNode

    token, workspace, *_ = register_user("acp-graph-list-owner")
    headers = auth_headers(token, workspace)
    me = client.get("/api/v1/auth/me", headers=headers).json()
    chat_session_id = client.post("/api/v1/sessions", headers=headers, json={"title": "Graphs"}).json()["id"]

    with SessionLocal() as db:
        goal = Goal(workspace_id=workspace, title="Study Plan", raw_prompt="Learn math and history")
        db.add(goal)
        db.flush()
        g1 = Graph(workspace_id=workspace, goal_id=goal.id, title="Linear Algebra", status="ready")
        g2 = Graph(workspace_id=workspace, goal_id=goal.id, title="World History", status="candidate")
        db.add_all([g1, g2])
        db.flush()
        db.add_all([
            GraphNode(workspace_id=workspace, graph_id=g1.id, label="Vector", description=""),
            GraphNode(workspace_id=workspace, graph_id=g1.id, label="Matrix", description=""),
        ])
        db.commit()

    scoped_read = acp_mcp_token_registry().issue(
        workspace_id=workspace,
        chat_session_id=chat_session_id,
        actor_id=me["id"],
        tenant_id=me["tenant_id"],
        permissions=frozenset({"workspace.read"}),
    )
    try:
        resp_all = client.post(
            "/api/v1/acp/mcp",
            headers={"Authorization": f"Bearer {scoped_read}"},
            json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "lg_graph_list", "arguments": {}}},
        )
        assert resp_all.status_code == 200
        body_all = resp_all.json()["result"]
        assert body_all["isError"] is False
        parsed_all = json.loads(body_all["content"][0]["text"])
        assert parsed_all["ok"] is True
        assert parsed_all["total"] >= 2
        by_title = {item["title"]: item for item in parsed_all["graphs"]}
        assert by_title["Linear Algebra"]["node_count"] == 2
        assert by_title["World History"]["node_count"] == 0

        resp_filtered = client.post(
            "/api/v1/acp/mcp",
            headers={"Authorization": f"Bearer {scoped_read}"},
            json={
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": "lg_graph_list", "arguments": {"query": "matrix"}},
            },
        )
        assert resp_filtered.status_code == 200
        parsed_filtered = json.loads(resp_filtered.json()["result"]["content"][0]["text"])
        assert [item["title"] for item in parsed_filtered["graphs"]] == ["Linear Algebra"]

        scoped_no_graph = acp_mcp_token_registry().issue(
            workspace_id=workspace,
            chat_session_id=chat_session_id,
            actor_id=me["id"],
            tenant_id=me["tenant_id"],
            permissions=frozenset(),
        )
        list_no_graph = client.post(
            "/api/v1/acp/mcp",
            headers={"Authorization": f"Bearer {scoped_no_graph}"},
            json={"jsonrpc": "2.0", "id": 3, "method": "tools/list"},
        )
        assert "lg_graph_list" not in {t["name"] for t in list_no_graph.json()["result"]["tools"]}

        call_denied = client.post(
            "/api/v1/acp/mcp",
            headers={"Authorization": f"Bearer {scoped_no_graph}"},
            json={"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "lg_graph_list", "arguments": {}}},
        )
        assert call_denied.status_code == 200
        assert call_denied.json()["result"]["isError"] is True
        assert json.loads(call_denied.json()["result"]["content"][0]["text"])["error"] == "permission_denied"
    finally:
        acp_mcp_token_registry().revoke_session(chat_session_id)
