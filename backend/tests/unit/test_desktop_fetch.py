"""Desktop HTTP retrieval, redirect policy and server-runtime separation."""
import asyncio
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
import time
from types import SimpleNamespace
from unittest.mock import MagicMock

import httpx
import pytest

from app.core.config import Settings
from app.providers.desktop_fetch import DesktopFetchProvider
from app.providers.remote.fetch import FetchProviderError, FetchProviderTimeout, UnsafeFetchURL
from app.services.agent_runtime import AgentToolRuntime


def test_native_http_reads_loopback_and_redirected_html():
    requested = []

    def respond(request):
        requested.append(str(request.url))
        if request.url.path == "/start":
            return httpx.Response(302, headers={"Location": "http://127.0.0.1:8200/article"})
        return httpx.Response(200, headers={"Content-Type": "text/html; charset=utf-8"},
                              text="<html><title>本机网页</title><body><h1>正文</h1><p>本机网络抓取测试。</p></body></html>")

    provider = DesktopFetchProvider(transport=httpx.MockTransport(respond))
    document = provider.fetch("http://localhost/start")
    assert document.source_url == "http://localhost/start"
    assert document.final_url == "http://127.0.0.1:8200/article"
    assert document.title == "本机网页"
    assert "本机网络抓取测试" in document.content
    assert len(requested) == 2


def test_native_domain_policy_checks_redirect_before_contacting_target():
    requested = []

    def respond(request):
        requested.append(str(request.url))
        return httpx.Response(302, headers={"Location": "http://outside.test/private"})

    provider = DesktopFetchProvider(allow_all=False, transport=httpx.MockTransport(respond))
    with pytest.raises(UnsafeFetchURL):
        provider.fetch("http://allowed.test/start", allowed_domains=["allowed.test"])
    assert requested == ["http://allowed.test/start"]


def test_restricted_native_fetch_with_no_authorized_domains_never_connects():
    provider = DesktopFetchProvider(allow_all=False, transport=httpx.MockTransport(
        lambda _: pytest.fail("An empty restricted policy must fail before network access")))
    with pytest.raises(UnsafeFetchURL):
        provider.fetch("http://unlisted.test/")


def test_native_worker_stops_a_trickling_response_at_the_wall_time_limit():
    contacted = threading.Event()

    class Trickle(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            contacted.set()
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            try:
                for _ in range(2000):
                    self.wfile.write(b"x")
                    self.wfile.flush()
                    time.sleep(.03)
            except OSError:
                pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Trickle)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        started = time.monotonic()
        with pytest.raises(FetchProviderTimeout):
            DesktopFetchProvider(timeout_seconds=3).fetch(f"http://127.0.0.1:{server.server_port}/")
        assert contacted.is_set()
        assert time.monotonic() - started < 8
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


@pytest.mark.parametrize("url", ["file:///C:/secret", "javascript:alert(1)", "http://user:pass@localhost/"])
def test_desktop_network_still_requires_http_urls(url):
    with pytest.raises(UnsafeFetchURL):
        DesktopFetchProvider().fetch(url)


def test_native_http_bounds_decoded_response():
    provider = DesktopFetchProvider(max_bytes=20, transport=httpx.MockTransport(
        lambda _: httpx.Response(200, headers={"Content-Type": "text/plain"}, text="x" * 21)))
    with pytest.raises(FetchProviderError, match="size limit"):
        provider.fetch("http://localhost/")


def test_desktop_channel_ignores_container_gates_and_remote_configuration(monkeypatch):
    from app.providers import factory
    monkeypatch.setattr("app.services.desktop_shell.is_native_host", lambda *_: True)
    monkeypatch.setattr(factory, "access_allow_all", lambda *_: True)
    monkeypatch.setattr(factory, "_web_fetch_policy_domains", lambda *_: frozenset())
    monkeypatch.setattr(factory, "_sandbox_fetch_provider", lambda *_: pytest.fail("Desktop entered container path"))
    settings = Settings(_env_file=None, deployment_profile="personal_desktop", sandbox_web_fetch_enabled=False)
    channel, provider = factory.resolve_fetch_channel(MagicMock(), "ws", settings, ["sandbox", "remote", "hosted"])
    assert channel == "native" and isinstance(provider, DesktopFetchProvider)


@pytest.mark.parametrize("profile", ["self_hosted_team", "personal_desktop", "cloud_saas"])
def test_web_channel_resolution_preserves_existing_order(monkeypatch, profile):
    from app.providers import factory
    expected = SimpleNamespace(provider_id="remote")
    monkeypatch.setattr(factory, "_sandbox_fetch_provider", lambda *_: None)
    monkeypatch.setattr(factory, "_remote_fetch_provider", lambda *_: expected)
    settings = Settings(_env_file=None, deployment_profile=profile)
    assert factory.resolve_fetch_channel(MagicMock(), "ws", settings, ["sandbox", "remote"]) == ("remote", expected)


def test_agent_native_fetch_uses_normal_tool_entry_and_records_evidence():
    provider = DesktopFetchProvider(transport=httpx.MockTransport(
        lambda _: httpx.Response(200, headers={"Content-Type": "text/plain"}, text="Native application text.")))
    runtime = AgentToolRuntime(
        workspace_id="ws", actor_id="user", search_provider=None, fetch_provider=provider,
        extensions=SimpleNamespace(db=MagicMock(), list_servers=lambda: []), sandbox=None,
        sandbox_authorized=False,
    )
    runtime._web_fetch_policy = lambda: {"allowed_domains": [], "allow_without_confirmation": True}
    content, meta, sources = runtime.execute(
        {"id": "native-fetch", "function": {"name": "fetch_web_page", "arguments": json.dumps({"url": "http://127.0.0.1:8200/"})}},
        allowed_domains=[], chat_session_id="chat", disclosed_tool_names={"fetch_web_page"},
    )
    assert "Native application text." in content
    assert meta["provider_id"] == "desktop_web_fetch"
    from app.services import desktop_platform
    assert json.loads(content)["runtime"] == f"native_{desktop_platform.runtime() or 'desktop'}"
    assert sources[0]["page_read"] is True
    assert sources[0]["url"] == "http://127.0.0.1:8200/"


@pytest.mark.parametrize("native", [False, True])
def test_canvas_network_relay_uses_host_network_only_in_registered_desktop(monkeypatch, native):
    from app.api.routers import sandbox_net
    from app.providers import factory
    from app.core.errors import AppError

    monkeypatch.setattr("app.services.desktop_shell.is_native_host", lambda *_: native)
    monkeypatch.setattr(factory, "access_allow_all", lambda *_: True)
    monkeypatch.setattr(factory, "access_allowlist_domains", lambda *_: frozenset())
    monkeypatch.setattr(sandbox_net, "system_resolver", lambda *_: ["127.0.0.1"])
    monkeypatch.setattr(sandbox_net, "_service", lambda *_: MagicMock())

    async def relay_once(*_, **kwargs):
        assert kwargs["url"] == "http://127.0.0.1:8200/api"
        return httpx.Response(200, text="local API response")

    monkeypatch.setattr(sandbox_net, "_relay_once", relay_once)
    payload = sandbox_net.SandboxNetProxyRequest(url="http://127.0.0.1:8200/api", method="GET")
    context = SimpleNamespace(workspace_id="ws", principal=SimpleNamespace(user_id="user"))
    settings = Settings(_env_file=None, sandbox_net_enabled=True)
    call = sandbox_net.relay_sandbox_net_request(payload, MagicMock(), context, settings)
    if native:
        assert asyncio.run(call).status == 200
    else:
        with pytest.raises(AppError) as error:
            asyncio.run(call)
        assert error.value.code == "sandbox_net_ssrf_blocked"
