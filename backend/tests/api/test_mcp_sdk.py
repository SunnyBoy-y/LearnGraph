"""Optional second implementation: LEARNGRAPH_TEST_MCP_SDK=1 uv run pytest tests/api/test_mcp_sdk.py.

Each peer/client runs with its own isolated SDK dependencies, outside the app process.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def _run_uvicorn(app) -> None:
    import socket
    import threading
    import time

    import uvicorn

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(app, log_level="error"))

        def supervise() -> None:
            while not server.started:
                time.sleep(0.05)
            print(listener.getsockname()[1], flush=True)
            sys.stdin.readline()
            server.should_exit = True

        threading.Thread(target=supervise, daemon=True).start()
        server.run(sockets=[listener])


class _RequireHeadersASGI:
    """Pure ASGI auth check (avoids Starlette BaseHTTPMiddleware streaming bugs)."""

    def __init__(self, app, on_request=None) -> None:
        self.app = app
        self.on_request = on_request

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers: dict[bytes, list[bytes]] = {}
        for key, value in scope.get("headers", []):
            headers.setdefault(key.lower(), []).append(value)
        if (
            headers.get(b"authorization") != [b"Bearer sdk-test-only"]
            or headers.get(b"x-team") != [b"team-bravo"]
        ):
            body = b'{"error":"unauthorized"}'
            await send({
                "type": "http.response.start",
                "status": 401,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode("ascii")),
                ],
            })
            await send({"type": "http.response.body", "body": body})
            return
        if self.on_request is not None:
            def get_header(name: bytes) -> str | None:
                vals = headers.get(name)
                return vals[0].decode("latin1") if vals else None
            self.on_request(get_header)
        await self.app(scope, receive, send)


def serve_v1(transport: str) -> None:
    from mcp.server.fastmcp import FastMCP

    service = FastMCP("Order service", host="127.0.0.1")

    @service.tool()
    def lookup_order(order: int) -> dict[str, int]:
        """查询订单金额"""
        return {"amount": order * 2}

    app = service.streamable_http_app() if transport == "streamable_http" else service.sse_app()
    _run_uvicorn(_RequireHeadersASGI(app))


def serve_modern(response_mode: str) -> None:
    from typing import Annotated

    from mcp.server.mcpserver import MCPServer
    from pydantic import Field

    service = MCPServer("Modern order service")
    seen_routing: list[dict[str, str | None]] = []

    @service.tool()
    def lookup_order(
        order: int,
        region: Annotated[str, Field(json_schema_extra={"x-mcp-header": "Region"})],
    ) -> dict[str, int | str]:
        """查询订单金额与区域"""
        return {"amount": order * 2, "region": region}

    @service.tool()
    def get_routing_log() -> dict[str, list[dict[str, str | None]]]:
        """返回收到的路由请求头记录"""
        return {"requests": seen_routing}

    def record_headers(get_header) -> None:
        seen_routing.append({
            "version": get_header(b"mcp-protocol-version"),
            "method": get_header(b"mcp-method"),
            "name": get_header(b"mcp-name"),
            "region": get_header(b"mcp-param-region"),
            "session": get_header(b"mcp-session-id"),
        })

    app = service.streamable_http_app(
        stateless_http=True,
        json_response=response_mode == "json",
        host="127.0.0.1",
    )
    _run_uvicorn(_RequireHeadersASGI(app, on_request=record_headers))


def serve_stdio_v1() -> None:
    from mcp.server.fastmcp import FastMCP

    service = FastMCP("Stdio order service")

    @service.tool()
    def lookup_order(order: int) -> dict[str, int]:
        """查询订单金额"""
        return {"amount": order * 2}

    service.run(transport="stdio")


def serve_stdio_modern() -> None:
    from mcp.server.mcpserver import MCPServer

    service = MCPServer("Modern stdio order service")

    @service.tool()
    def lookup_order(order: int) -> dict[str, int]:
        """查询订单金额"""
        return {"amount": order * 2}

    service.run(transport="stdio")


def probe_internal_client_v1(url: str, token: str) -> None:
    import asyncio

    from mcp.client.session import ClientSession
    from mcp.client.streamable_http import streamablehttp_client

    async def main() -> dict[str, object]:
        async with streamablehttp_client(
            url,
            headers={"Authorization": f"Bearer {token}"},
        ) as (read, write, _):
            async with ClientSession(read, write) as session:
                init = await session.initialize()
                tools_result = await session.list_tools()
                tool_names = [tool.name for tool in tools_result.tools]
                call_result = await session.call_tool(
                    "lg_session_set_title",
                    {"title": "OfficialSDKv1联调"},
                )
                text = call_result.content[0].text if call_result.content else ""
                return {
                    "protocol_version": init.protocolVersion,
                    "tool_names": tool_names,
                    "is_error": bool(call_result.isError),
                    "call_text": text,
                }

    print(json.dumps(asyncio.run(main()), ensure_ascii=False), flush=True)


def probe_internal_client_v2(url: str, token: str) -> None:
    import asyncio

    import httpx2
    from mcp import Client
    from mcp.client.streamable_http import streamable_http_client

    async def main() -> dict[str, object]:
        http_client = httpx2.AsyncClient(
            headers={"Authorization": f"Bearer {token}"},
            timeout=httpx2.Timeout(15.0),
        )
        async with http_client:
            transport = streamable_http_client(url, http_client=http_client)
            async with Client(transport) as mcp_client:
                tools_result = await mcp_client.list_tools()
                tool_names = [tool.name for tool in tools_result.tools]
                call_result = await mcp_client.call_tool(
                    "lg_session_set_title",
                    {"title": "OfficialSDKv2联调"},
                )
                text = call_result.content[0].text if call_result.content else ""
                return {
                    "protocol_version": mcp_client.protocol_version,
                    "tool_names": tool_names,
                    "is_error": bool(call_result.is_error),
                    "call_text": text,
                }

    print(json.dumps(asyncio.run(main()), ensure_ascii=False), flush=True)


if __name__ == "__main__":
    mode = sys.argv[1]
    if mode in {"streamable_http", "legacy_http_sse"}:
        serve_v1(mode)
    elif mode == "modern":
        serve_modern(sys.argv[2])
    elif mode == "stdio_v1":
        serve_stdio_v1()
    elif mode == "stdio_v2":
        serve_stdio_modern()
    elif mode == "internal_client_v1":
        probe_internal_client_v1(sys.argv[2], sys.argv[3])
    elif mode == "internal_client_v2":
        probe_internal_client_v2(sys.argv[2], sys.argv[3])
    else:
        raise ValueError(f"Unknown mode: {mode}")
else:
    import pytest

    def _spawn_peer(sdk_spec: str, *args: str):
        err_file = tempfile.TemporaryFile(mode="w+", encoding="utf-8")
        proc = subprocess.Popen(
            [
                "uv", "run", "--no-project", "--isolated", "--with", sdk_spec,
                "python", str(Path(__file__).resolve()), *args,
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=err_file,
            text=True,
            encoding="utf-8",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return proc, err_file

    def _read_stderr(err_file) -> str:
        err_file.seek(0)
        return err_file.read()

    def _stop_peer(peer, err_file) -> None:
        try:
            if peer.stdin:
                peer.stdin.close()
            try:
                peer.wait(timeout=15)
            except subprocess.TimeoutExpired:
                peer.kill()
                peer.wait(timeout=5)
        finally:
            err_file.close()

    def _read_port(peer, err_file) -> int:
        from concurrent.futures import ThreadPoolExecutor

        with ThreadPoolExecutor(max_workers=1) as reader:
            line = reader.submit(peer.stdout.readline).result(timeout=60)
        if not line.strip():
            raise AssertionError(f"SDK peer exited before listening: {_read_stderr(err_file)}")
        return int(line)

    @pytest.mark.skipif(os.getenv("LEARNGRAPH_TEST_MCP_SDK") != "1", reason="opt-in isolated MCP SDK peer")
    @pytest.mark.parametrize("transport,path", [("streamable_http", "/mcp"), ("legacy_http_sse", "/sse")])
    def test_sdk_peer(client, register_user, auth_headers, transport, path):
        peer, err_file = _spawn_peer("mcp==1.30.0", transport)
        try:
            port = _read_port(peer, err_file)
            token, workspace, *_ = register_user("sdk-peer")
            headers = auth_headers(token, workspace)
            endpoint = f"http://127.0.0.1:{port}{path}"
            response = client.post("/api/v1/mcp/servers", headers=headers, json={
                "display_name": "SDK Orders", "transport": transport, "endpoint_url": endpoint,
                "headers": {"Authorization": "Bearer sdk-test-only", "X-Team": "team-bravo"},
                "timeout_ms": 15000,
            })
            assert response.status_code == 201 and "sdk-test-only" not in response.text
            server = response.json()
            assert server["discovered_tools"] == ["lookup_order"], server["last_error"]
            root = "/api/v1/mcp/servers/" + server["id"]
            client.post(root + "/authorize", headers=headers, json={
                "decision": "always", "permissions": server["required_permissions"]}).raise_for_status()
            result = client.post(root + "/invoke", headers=headers, json={
                "tool_name": "lookup_order", "arguments": {"order": 21}})
            assert result.status_code == 201, f"{result.text}\npeer stderr:\n{_read_stderr(err_file)}"
            payload = result.json()["result_json"]
            assert payload["structuredContent"] == {"amount": 42}
            assert json.loads(payload["content"][0]["text"]) == {"amount": 42}
        finally:
            _stop_peer(peer, err_file)

    @pytest.mark.skipif(os.getenv("LEARNGRAPH_TEST_MCP_SDK") != "1", reason="opt-in isolated MCP SDK peer")
    @pytest.mark.parametrize("response_mode", ["json", "sse"])
    @pytest.mark.parametrize("region", ["us-east", "华东\n区域"])
    def test_sdk_modern_peer(client, register_user, auth_headers, response_mode, region):
        peer, err_file = _spawn_peer("mcp==2.4.1", "modern", response_mode)
        try:
            port = _read_port(peer, err_file)
            token, workspace, *_ = register_user("sdk-modern")
            headers = auth_headers(token, workspace)
            endpoint = f"http://127.0.0.1:{port}/mcp"
            response = client.post("/api/v1/mcp/servers", headers=headers, json={
                "display_name": f"SDK Modern {response_mode}",
                "transport": "streamable_http",
                "endpoint_url": endpoint,
                "headers": {"Authorization": "Bearer sdk-test-only", "X-Team": "team-bravo"},
                "timeout_ms": 15000,
            })
            assert response.status_code == 201 and "sdk-test-only" not in response.text
            server = response.json()
            assert set(server["discovered_tools"]) == {"lookup_order", "get_routing_log"}, server["last_error"]
            root = "/api/v1/mcp/servers/" + server["id"]
            snapshots = client.get(root + "/snapshots", headers=headers)
            assert snapshots.status_code == 200 and snapshots.json()[0]["protocol_version"] == "2026-07-28"
            client.post(root + "/authorize", headers=headers, json={
                "decision": "always", "permissions": server["required_permissions"]}).raise_for_status()
            result = client.post(root + "/invoke", headers=headers, json={
                "tool_name": "lookup_order", "arguments": {"order": 21, "region": region}})
            assert result.status_code == 201, f"{result.text}\npeer stderr:\n{_read_stderr(err_file)}"
            payload = result.json()["result_json"]
            assert payload["structuredContent"] == {"amount": 42, "region": region}
            assert json.loads(payload["content"][0]["text"]) == {"amount": 42, "region": region}
            routing = client.post(root + "/invoke", headers=headers, json={
                "tool_name": "get_routing_log", "arguments": {}})
            assert routing.status_code == 201, routing.text
            requests = routing.json()["result_json"]["structuredContent"]["requests"]
            call_headers = [r for r in requests if r["method"] == "tools/call" and r["name"] == "lookup_order"]
            assert call_headers
            assert all(r["version"] == "2026-07-28" and r["session"] is None for r in call_headers)
            assert call_headers[-1]["region"] is not None
        finally:
            _stop_peer(peer, err_file)

    @pytest.mark.skipif(os.getenv("LEARNGRAPH_TEST_MCP_SDK") != "1", reason="opt-in isolated MCP SDK client")
    @pytest.mark.parametrize(
        "sdk_spec,mode,expected_title",
        [
            ("mcp==1.30.0", "internal_client_v1", "OfficialSDKv1联调"),
            ("mcp==2.4.1", "internal_client_v2", "OfficialSDKv2联调"),
        ],
    )
    def test_sdk_client_against_internal_mcp(client, register_user, auth_headers, sdk_spec, mode, expected_title):
        import socket
        import threading
        import time

        import uvicorn

        from app.services.acp.internal_mcp import acp_mcp_token_registry

        token, workspace, *_ = register_user("acp-sdk-client")
        headers = auth_headers(token, workspace)
        me = client.get("/api/v1/auth/me", headers=headers).json()
        chat_session_id = client.post("/api/v1/sessions", headers=headers, json={"title": "Init"}).json()["id"]
        scoped = acp_mcp_token_registry().issue(
            workspace_id=workspace,
            chat_session_id=chat_session_id,
            actor_id=me["id"],
            tenant_id=me["tenant_id"],
            permissions=frozenset({"workspace.read", "workspace.write"}),
        )

        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
            server = uvicorn.Server(uvicorn.Config(client.app, log_level="error"))
            thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
            thread.start()
            try:
                deadline = time.monotonic() + 10
                while not server.started and time.monotonic() < deadline:
                    time.sleep(0.05)
                assert server.started
                proc = subprocess.run(
                    [
                        "uv", "run", "--no-project", "--isolated", "--with", sdk_spec,
                        "python", str(Path(__file__).resolve()),
                        mode, f"http://127.0.0.1:{port}/api/v1/acp/mcp", scoped,
                    ],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    timeout=90,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                assert proc.returncode == 0, f"stdout={proc.stdout}\nstderr={proc.stderr}"
                data = json.loads(proc.stdout.strip().splitlines()[-1])
                assert data["protocol_version"] == "2025-03-26"
                assert "lg_session_set_title" in data["tool_names"]
                assert data["is_error"] is False
                assert json.loads(data["call_text"])["title"] == expected_title
                assert client.get(f"/api/v1/sessions/{chat_session_id}", headers=headers).json()["title"] == expected_title
            finally:
                server.should_exit = True
                thread.join(timeout=10)
                acp_mcp_token_registry().revoke(scoped)

    @pytest.mark.skipif(os.getenv("LEARNGRAPH_TEST_MCP_SDK") != "1", reason="opt-in isolated MCP SDK stdio peer")
    @pytest.mark.parametrize(
        "sdk_spec,mode,expected_version",
        [
            ("mcp==1.30.0", "stdio_v1", "2025-11-25"),
            ("mcp==2.4.1", "stdio_v2", "2026-07-28"),
        ],
    )
    def test_sdk_stdio_peer(sdk_spec, mode, expected_version):
        import importlib.util

        spec = importlib.util.spec_from_file_location(
            "mcp_session_sdk_interop",
            Path(__file__).resolve().parents[2] / "sandbox/mcp_session.py",
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        command = [
            "uv", "run", "--no-project", "--isolated", "--with", sdk_spec,
            "python", str(Path(__file__).resolve()), mode,
        ]
        discover = module.execute_session(
            command,
            {"jsonrpc": "2.0", "id": 1, "method": "learngraph/discover", "params": {}},
            timeout=60,
        )
        assert discover["result"]["protocol_version"] == expected_version
        assert [tool["name"] for tool in discover["result"]["tools"]] == ["lookup_order"]
        call = module.execute_session(
            command,
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": "lookup_order", "arguments": {"order": 21}},
            },
            timeout=60,
        )
        assert call["result"]["structuredContent"] == {"amount": 42}
        assert json.loads(call["result"]["content"][0]["text"]) == {"amount": 42}
