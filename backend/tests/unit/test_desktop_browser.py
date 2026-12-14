"""Native browser contracts and real installed-browser checks against loopback fixtures."""
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from app.core.errors import AppError
from app.services import desktop_browser as browser, desktop_platform
from app.services.browser_page_read import BROWSER_READ_TOOL


def test_native_definition_preserves_schema_and_describes_host():
    tool = browser.definition()
    assert tool["function"]["name"] == "browser_read_page"
    assert tool["function"]["parameters"] == BROWSER_READ_TOOL["function"]["parameters"]
    assert "Chrome or Edge" in tool["function"]["description"]
    assert "host network" in tool["function"]["description"]
    tool["function"]["parameters"]["properties"]["url"]["maxLength"] = 1
    assert BROWSER_READ_TOOL["function"]["parameters"]["properties"]["url"]["maxLength"] == 8000


def test_registry_queries_preserve_windows_separators_and_both_views(monkeypatch):
    opened = []

    @contextmanager
    def open_key(hive, key, reserved, flags):
        opened.append((hive, key, flags))
        assert reserved == 0
        yield key

    registry = SimpleNamespace(HKEY_CURRENT_USER=1, HKEY_LOCAL_MACHINE=2,
        KEY_READ=4, KEY_WOW64_64KEY=8, KEY_WOW64_32KEY=16,
        OpenKey=open_key, QueryValueEx=lambda key, _: (key, 1))
    monkeypatch.setitem(sys.modules, "winreg", registry)
    paths = list(browser._registry_paths())
    expected = [rf"Software\Microsoft\Windows\CurrentVersion\App Paths\{name}"
                for name in ("chrome.exe", "msedge.exe")]
    assert paths == [path for path in expected for _ in range(4)]
    assert opened == [(hive, path, 4 | view) for path in expected
                      for hive in (1, 2) for view in (8, 16)]


@pytest.mark.parametrize("arguments, code", [
    ({}, "invalid_tool_arguments"),
    ({"url": ""}, "invalid_tool_arguments"),
    ({"url": "http://localhost/", "unknown": True}, "invalid_tool_arguments"),
    ({"url": "http://localhost/", "scroll_pages": True}, "invalid_tool_arguments"),
    ({"url": "http://localhost/", "scroll_pages": 6}, "invalid_tool_arguments"),
    ({"url": "http://localhost/", "wait_for_selector": "a" * 201}, "invalid_tool_arguments"),
    ({"url": "http://localhost/", "profile_id": []}, "invalid_tool_arguments"),
    ({"url": "http://localhost/", "profile_id": " "}, "invalid_tool_arguments"),
    ({"url": "http://localhost/", "use_user_session": True}, "browser_user_session_not_authorized"),
    ({"url": "http://localhost/", "use_user_session": "true"}, "invalid_tool_arguments"),
    ({"url": "file:///C:/private.txt"}, "fetch_url_blocked"),
    ({"url": "http://user:secret@localhost/"}, "fetch_url_blocked"),
    ({"url": "javascript:alert(1)"}, "fetch_url_blocked"),
    ({"url": "http://localhost:bad/"}, "fetch_url_blocked"),
])
def test_invalid_arguments_do_not_start_browser(monkeypatch, arguments, code):
    monkeypatch.setattr(browser, "available_browser", lambda: pytest.fail("Invalid requests must fail before browser discovery"))
    with pytest.raises(AppError) as error:
        browser.read_browser_page(arguments, allowed_domains=[], allow_all=True)
    assert error.value.code == code


@pytest.mark.parametrize("domains, code", [
    ([], "fetch_domain_not_authorized"),
    (["other.example"], "fetch_url_blocked"),
    (["localhost"], "browser_runtime_unavailable"),
])
def test_restricted_mode_fails_before_any_network(monkeypatch, domains, code):
    monkeypatch.setattr(browser, "available_browser", lambda: pytest.fail("Restricted browsing must fail closed"))
    with pytest.raises(AppError) as error:
        browser.read_browser_page({"url": "http://localhost/"}, allowed_domains=domains)
    assert error.value.code == code
    if domains == ["localhost"]:
        assert error.value.details["diagnostic"]["stage"] == "egress_unavailable"


def test_no_browser_and_busy_slot_have_bounded_failures(monkeypatch):
    slots = threading.BoundedSemaphore(1)
    monkeypatch.setattr(browser, "_SLOTS", slots)
    monkeypatch.setattr(browser, "available_browser", lambda: None)
    for _ in range(2):
        with pytest.raises(AppError, match="Install Chrome or Edge") as error:
            browser.read_browser_page({"url": "http://localhost/"}, allowed_domains=[], allow_all=True)
        assert error.value.code == "browser_runtime_unavailable"
    slots.acquire()
    try:
        with pytest.raises(AppError, match="capacity is busy"):
            browser.read_browser_page({"url": "http://localhost/"}, allowed_domains=[], allow_all=True)
    finally:
        slots.release()


def test_profile_authorization_failure_releases_slot(monkeypatch):
    slots = threading.BoundedSemaphore(1)
    monkeypatch.setattr(browser, "_SLOTS", slots)
    monkeypatch.setattr(browser, "available_browser", lambda: Path("browser.exe"))
    for resolver in (None, lambda *_: None):
        with pytest.raises(AppError) as error:
            browser.read_browser_page({"url": "http://localhost/", "profile_id": "saved"},
                                      allowed_domains=[], allow_all=True, profile_resolver=resolver)
        assert error.value.code == "browser_user_session_not_authorized"
    assert slots.acquire(blocking=False)
    slots.release()


def test_two_concurrent_readers_reject_a_third_without_waiting(monkeypatch):
    monkeypatch.setattr(browser, "_SLOTS", threading.BoundedSemaphore(2))
    monkeypatch.setattr(browser, "available_browser", lambda: Path("browser.exe"))
    entered = threading.Barrier(3)
    release = threading.Event()

    @contextmanager
    def blocked_browser(*_):
        entered.wait(timeout=3)
        assert release.wait(timeout=3)
        yield None

    monkeypatch.setattr(browser, "_browser", blocked_browser)
    monkeypatch.setattr(browser, "_render", lambda *args: {"url": "http://localhost/",
        "html": "<html><title>Concurrent fixture</title><article>Two native readers completed successfully.</article></html>"})
    with ThreadPoolExecutor(max_workers=2) as pool:
        pending = [pool.submit(browser.read_browser_page, {"url": "http://localhost/"},
                   allowed_domains=[], allow_all=True) for _ in range(2)]
        try:
            entered.wait(timeout=3)
            with pytest.raises(AppError, match="capacity is busy"):
                browser.read_browser_page({"url": "http://localhost/"}, allowed_domains=[], allow_all=True)
        finally:
            release.set()
        assert all(job.result(timeout=3)[0]["page_read"] for job in pending)
    assert browser._SLOTS.acquire(blocking=False)
    assert browser._SLOTS.acquire(blocking=False)
    browser._SLOTS.release()
    browser._SLOTS.release()


@pytest.mark.skipif(os.name != "nt", reason="Windows browser discovery")
class TestWindowsDiscovery:
    @pytest.fixture(autouse=True)
    def isolated(self, monkeypatch):
        for name in ("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH", "CHROMIUM_PATH",
                     "PROGRAMFILES", "PROGRAMFILES(X86)", "ProgramW6432", "LOCALAPPDATA"):
            monkeypatch.delenv(name, raising=False)
        monkeypatch.setattr(browser, "_registry_paths", lambda: iter(()))

    def test_environment_priority_and_invalid_override_fallback(self, monkeypatch, tmp_path):
        first, second = tmp_path / "chrome.exe", tmp_path / "edge.exe"
        first.touch()
        second.touch()
        monkeypatch.setenv("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH", f'"{first}"')
        monkeypatch.setenv("CHROMIUM_PATH", str(second))
        assert browser.available_browser() == first
        first.unlink()
        assert browser.available_browser() == second

    @pytest.mark.parametrize("variable, relative", [
        ("PROGRAMFILES", "Google/Chrome/Application/chrome.exe"),
        ("PROGRAMFILES(X86)", "Microsoft/Edge/Application/msedge.exe"),
        ("LOCALAPPDATA", "Google/Chrome/Application/chrome.exe"),
    ])
    def test_standard_installations(self, monkeypatch, tmp_path, variable, relative):
        executable = tmp_path / relative
        executable.parent.mkdir(parents=True)
        executable.touch()
        monkeypatch.setenv(variable, str(tmp_path))
        assert browser.available_browser() == executable

    def test_registry_installation(self, monkeypatch, tmp_path):
        executable = tmp_path / "msedge.exe"
        executable.touch()
        monkeypatch.setattr(browser, "_registry_paths", lambda: iter([str(executable)]))
        assert browser.available_browser() == executable

    def test_absent_installation(self):
        assert browser.available_browser() is None


@pytest.fixture
def local_site():
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            requests.append((self.path, self.headers.get("Cookie", "")))
            if self.path == "/redirect":
                self.send_response(302)
                self.send_header("Location", "/page")
                self.end_headers()
                return
            content_type = "text/html; charset=utf-8"
            status = 200
            if self.path == "/client.js":
                content_type = "text/javascript"
                body = """setTimeout(() => {
                    document.querySelector('article').innerHTML = '<h1>Native JavaScript fixture</h1>' +
                        '<p id=ready>Rendered by the installed desktop browser. Dynamic script execution ' +
                        'has produced the article used as page evidence in this local verification.</p>';
                    document.body.style.minHeight = '6000px';
                    addEventListener('scroll', () => {
                        if (!document.querySelector('#scrolled')) document.querySelector('article')
                            .insertAdjacentHTML('beforeend', '<p id=scrolled>Scroll event loaded additional native content.</p>');
                    });
                }, 90);"""
            elif self.path == "/storage":
                body = """<html><head><title>Saved profile fixture</title></head><body><article></article>
                    <script>document.querySelector('article').textContent = 'Saved session evidence ' +
                    'cookie=' + document.cookie + ' storage=' + localStorage.getItem('proof') +
                    '. This text is rendered within the newly created browser context.';</script></body></html>"""
            elif self.path == "/endless":
                body = "<html><body><script>setTimeout(() => { while (true) {} }, 0)</script></body></html>"
            elif self.path == "/large":
                body = "<html><title>Large native fixture</title><article>" + (
                    "<p>Installed browser rendering produces a substantial paragraph of text for testing output truncation.</p>" * 6000) + "</article></html>"
            elif self.path == "/error":
                status = 503
                body = "<html><body>Service unavailable for the local browser error fixture.</body></html>"
            elif self.path == "/empty":
                body = "<html><head></head><body></body></html>"
            else:
                body = """<html><head><title>Native fixture</title>
                    <meta name=description content='Installed browser integration proof'></head>
                    <body><article>Loading</article><a href='/storage'>Saved session</a>
                    <script src='/client.js'></script></body></html>"""
            data = body.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        yield SimpleNamespace(url=f"http://127.0.0.1:{server.server_port}", requests=requests)
    finally:
        server.shutdown()
        server.server_close()
        worker.join(timeout=2)


@pytest.fixture
def installed_browser(monkeypatch):
    executable = browser.available_browser()
    if executable is None:
        pytest.skip("An installed Windows Chrome or Edge is required")
    processes, profiles = [], []
    original_popen = browser.subprocess.Popen
    original_mkdtemp = browser.tempfile.mkdtemp

    def record_popen(*args, **kwargs):
        process = original_popen(*args, **kwargs)
        processes.append(process)
        return process

    def record_profile(*args, **kwargs):
        path = original_mkdtemp(*args, **kwargs)
        profiles.append(Path(path))
        return path

    monkeypatch.setattr(browser.subprocess, "Popen", record_popen)
    monkeypatch.setattr(browser.tempfile, "mkdtemp", record_profile)
    yield SimpleNamespace(executable=executable, processes=processes, profiles=profiles)
    assert all(process.poll() is not None for process in processes), "Owned browser processes must exit"
    assert all(not path.exists() for path in profiles), "Disposable browser profiles must be removed"


def test_installed_browser_executes_local_javascript_redirects_and_scrolls(installed_browser, local_site):
    result, sources = browser.read_browser_page(
        {"url": local_site.url + "/redirect", "wait_for_selector": "#ready", "scroll_pages": 1},
        allowed_domains=[], allow_all=True)
    assert result["url"] == local_site.url + "/page"
    assert "Native JavaScript fixture" in result["content"]
    assert "Scroll event loaded" in result["content"]
    assert result["description"] == "Installed browser integration proof"
    assert result["runtime_mode"] == desktop_platform.runtime_mode()
    assert result["session_mode"] == "isolated"
    assert result["page_read"] is True
    assert sources[0]["provider_id"] == "desktop_browser"
    assert sources[0]["source_type"] == "browser_page"
    assert sources[0]["content"] == result["content"]
    assert any(path == "/client.js" for path, _ in local_site.requests)
    print(f"installed browser={installed_browser.executable} rendered={result['url']} content_chars={len(result['content'])}")


def test_agent_dispatch_reads_real_native_browser(installed_browser, local_site, monkeypatch):
    from app.services.agent_runtime import AgentToolRuntime

    monkeypatch.setattr("app.services.desktop_shell.enabled", lambda _: True)
    monkeypatch.setattr("app.providers.factory.access_allow_all", lambda *_: True)
    runtime = AgentToolRuntime(workspace_id="ws", actor_id="owner", sandbox=None,
        search_provider=None, fetch_provider=None, sandbox_authorized=False,
        extensions=SimpleNamespace(db=MagicMock(), list_servers=lambda: []))
    runtime._web_fetch_policy = lambda: {"allowed_domains": [], "allow_without_confirmation": True}
    content, meta, sources = runtime.execute({"id": "native-browser-integration", "function": {
        "name": "browser_read_page", "arguments": json.dumps({"url": local_site.url + "/page",
        "wait_for_selector": "#ready"})}}, allowed_domains=[], chat_session_id="native-chat",
        disclosed_tool_names={"browser_read_page"})
    result = json.loads(content)
    assert "Native JavaScript fixture" in result["content"]
    assert meta["provider_id"] == "desktop_browser"
    assert result["runtime_mode"] == desktop_platform.runtime_mode()
    assert sources[0]["page_read"] is True


def test_saved_profile_import_and_next_call_isolation(installed_browser, local_site):
    calls = []

    def resolve(profile, url):
        calls.append((profile, url))
        return {"cookies": [{"name": "saved", "value": "authorized-cookie", "domain": "127.0.0.1",
                             "path": "/", "expires": -1, "secure": False, "httpOnly": False, "sameSite": "Lax"}],
                "origins": [{"origin": local_site.url, "localStorage": [{"name": "proof", "value": "authorized-storage"}]}]}

    result, _ = browser.read_browser_page({"url": local_site.url + "/storage", "profile_id": "saved-profile",
        "use_user_session": True}, allowed_domains=[], allow_all=True, profile_resolver=resolve)
    assert result["session_mode"] == "authorized_profile"
    assert "saved=authorized-cookie" in result["content"]
    assert "authorized-storage" in result["content"]
    assert calls == [("saved-profile", local_site.url + "/storage")]
    result, _ = browser.read_browser_page({"url": local_site.url + "/storage"}, allowed_domains=[], allow_all=True)
    assert result["session_mode"] == "isolated"
    assert "authorized-cookie" not in result["content"]
    assert "storage=null" in result["content"]


def test_installed_browser_output_is_bounded(installed_browser, local_site):
    result, sources = browser.read_browser_page({"url": local_site.url + "/large"}, allowed_domains=[], allow_all=True)
    assert 0 < len(result["content"]) <= 48000
    assert result["content_truncated"] is True
    assert len(sources[0]["content"]) <= 48000
    assert len(json.dumps([result, sources]).encode()) < 500_000


@pytest.mark.parametrize("path, stage", [("/error", "http_status_error"), ("/empty", "empty_js_shell")])
def test_installed_browser_read_failures_cleanup(installed_browser, local_site, path, stage):
    with pytest.raises(AppError) as error:
        browser.read_browser_page({"url": local_site.url + path}, allowed_domains=[], allow_all=True)
    assert error.value.code == "browser_read_failed"
    assert error.value.details["diagnostic"]["stage"] == stage


def test_installed_browser_timeout_cleans_process_and_profile(installed_browser, local_site, monkeypatch):
    monkeypatch.setattr(browser, "_TIMEOUT_SECONDS", 2.5)
    started = time.monotonic()
    with pytest.raises(AppError) as error:
        browser.read_browser_page({"url": local_site.url + "/endless"}, allowed_domains=[], allow_all=True)
    assert error.value.code == "browser_read_failed"
    assert error.value.status_code == 504
    assert error.value.details["diagnostic"]["stage"] == "browser_timeout"
    assert time.monotonic() - started < 7
    assert installed_browser.processes
    print(f"timeout cleanup seconds={time.monotonic() - started:.2f}")
