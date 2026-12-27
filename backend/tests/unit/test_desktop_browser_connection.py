"""Real loopback WebSocket I/O with a fake, owned browser process."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
from pathlib import Path
import threading
import time
from types import SimpleNamespace

import pytest
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.server import serve

from app.services import desktop_browser as browser, desktop_file_io


@pytest.fixture
def debugging_server(monkeypatch):
    state = SimpleNamespace(hold_handshake=False, rejection=None,
                            entered=threading.Event(), release=threading.Event(),
                            processes=[], profiles=[], attached=[])

    def process_request(connection, request):
        state.entered.set()
        if state.hold_handshake and not state.release.wait(6):
            return connection.respond(503, "Fixture handshake was not released")
        if state.rejection is not None:
            return connection.respond(state.rejection, "Fixture rejected the handshake")

    def handler(connection):
        try:
            for message in connection:
                request = json.loads(message)
                connection.send(json.dumps({"id": request["id"], "result": {"product": "fixture"}}))
        except ConnectionClosed:
            pass

    server = serve(handler, "127.0.0.1", 0, process_request=process_request, open_timeout=7)
    port = server.socket.getsockname()[1]
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()

    class Process:
        returncode = None

        def poll(self):
            return self.returncode

        def kill(self):
            self.returncode = -9

        def wait(self, timeout=None):
            assert self.returncode is not None
            return self.returncode

    def popen(arguments, **kwargs):
        profile = Path(next(arg.split("=", 1)[1] for arg in arguments if arg.startswith("--user-data-dir=")))
        (profile / "DevToolsActivePort").write_text(f"{port}\n/devtools/browser/fixture\n", encoding="utf-8")
        process = Process()
        state.processes.append(process)
        state.profiles.append(profile)
        return process

    @contextmanager
    def process_group():
        yield state.attached.append

    create_connection = browser.socket.create_connection

    def short_transport_timeout(address, **kwargs):
        assert address == ("127.0.0.1", port)
        connection = create_connection(address, **kwargs)
        connection.settimeout(0.05)
        return connection

    monkeypatch.setattr(browser, "subprocess", SimpleNamespace(Popen=popen,
        DEVNULL=browser.subprocess.DEVNULL,
        CREATE_NO_WINDOW=getattr(browser.subprocess, "CREATE_NO_WINDOW", 0)))
    monkeypatch.setattr(browser, "_resume", lambda process: None)
    monkeypatch.setattr(desktop_file_io, "_process_group", process_group)
    monkeypatch.setattr(browser, "socket", SimpleNamespace(create_connection=short_transport_timeout))
    try:
        yield state
    finally:
        state.release.set()
        server.shutdown()
        worker.join(timeout=2)
        assert all(process.poll() is not None for process in state.processes)
        assert state.attached == state.processes
        assert all(not profile.exists() for profile in state.profiles)


def test_debugging_handshake_uses_browser_budget_not_tcp_timeout(debugging_server):
    debugging_server.hold_handshake = True
    finished = threading.Event()
    deadline = time.monotonic() + 8

    def read_version():
        try:
            with browser._browser(Path("owned-browser"), deadline) as cdp:
                return cdp.call("Browser.getVersion")
        finally:
            finished.set()

    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(read_version)
        try:
            assert debugging_server.entered.wait(2)
            # A valid startup can exceed the old three-second handshake cap.
            assert not finished.wait(3.2), "Handshake ended before the browser budget expired"
        finally:
            debugging_server.release.set()
        # Allow the remaining operation budget and its bounded profile cleanup.
        assert pending.result(timeout=max(0, deadline - time.monotonic()) + 3) == {"product": "fixture"}


def test_debugging_connection_survives_idle_beyond_tcp_timeout(debugging_server):
    started = time.monotonic()
    with browser._browser(Path("owned-browser"), time.monotonic() + 5) as cdp:
        assert cdp.call("Browser.getVersion") == {"product": "fixture"}
        threading.Event().wait(0.15)
        assert cdp.call("Browser.getVersion") == {"product": "fixture"}
    assert time.monotonic() - started < 3, "Closing an idle reader must not wait for the server keepalive"


def test_debugging_handshake_still_obeys_browser_deadline(debugging_server):
    debugging_server.hold_handshake = True
    started = time.monotonic()
    try:
        with pytest.raises(TimeoutError):
            with browser._browser(Path("owned-browser"), started + 0.2):
                pytest.fail("A stalled handshake must not yield a browser connection")
    finally:
        debugging_server.release.set()
    assert time.monotonic() - started < 3


def test_debugging_handshake_rejection_is_not_bypassed(debugging_server):
    debugging_server.rejection = 403
    with pytest.raises(InvalidStatus):
        with browser._browser(Path("owned-browser"), time.monotonic() + 3):
            pytest.fail("A rejected handshake must not yield a browser connection")
