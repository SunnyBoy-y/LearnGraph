"""Optional second implementation: LEARNGRAPH_TEST_MCP_SDK=1 uv run pytest tests/api/test_mcp_sdk.py.

The peer runs with its own isolated SDK dependencies, outside the app process.
"""
import json
import os
from pathlib import Path
import subprocess
import sys


def serve():
    import socket
    import threading

    from mcp.server.fastmcp import FastMCP
    from starlette.middleware.base import BaseHTTPMiddleware
    from starlette.responses import JSONResponse
    import uvicorn

    service = FastMCP("Order service", host="127.0.0.1")

    @service.tool()
    def lookup_order(order: int) -> dict[str, int]:
        """查询订单金额"""
        return {"amount": order * 2}

    class RequireHeaders(BaseHTTPMiddleware):
        async def dispatch(self, request, call_next):
            if (request.headers.getlist("authorization") != ["Bearer sdk-test-only"]
                    or request.headers.get("x-team") != "team-bravo"):
                return JSONResponse({"error": "unauthorized"}, status_code=401)
            return await call_next(request)

    app = service.streamable_http_app() if sys.argv[1] == "streamable_http" else service.sse_app()
    app.add_middleware(RequireHeaders)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
        def supervise():
            import time
            while not server.started:
                time.sleep(0.05)
            print(listener.getsockname()[1], flush=True)
            sys.stdin.readline()
            server.should_exit = True
        threading.Thread(target=supervise, daemon=True).start()
        server.run(sockets=[listener])


if __name__ == "__main__":
    serve()
else:
    import pytest

    @pytest.mark.skipif(os.getenv("LEARNGRAPH_TEST_MCP_SDK") != "1", reason="opt-in isolated MCP SDK peer")
    @pytest.mark.parametrize("transport,path", [("streamable_http", "/mcp"), ("legacy_http_sse", "/sse")])
    def test_sdk_peer(client, register_user, auth_headers, transport, path):
        from concurrent.futures import ThreadPoolExecutor

        with subprocess.Popen(
            ["uv", "run", "--no-project", "--isolated", "--with", "mcp==1.30.0",
             "python", str(Path(__file__).resolve()), transport],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ) as peer:
            reader = ThreadPoolExecutor(max_workers=1)
            try:
                port = int(reader.submit(peer.stdout.readline).result(timeout=60))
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
                assert result.status_code == 201, result.text
                payload = result.json()["result_json"]
                assert payload["structuredContent"] == {"amount": 42}
                assert json.loads(payload["content"][0]["text"]) == {"amount": 42}
            finally:
                peer.stdin.close()
                try:
                    peer.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    peer.kill()
                reader.shutdown(wait=False)
