"""Windows Release acceptance: launch the shipped EXE in an isolated profile."""
from __future__ import annotations

import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from urllib.error import URLError


def wait_for_page(port: int, launched: subprocess.Popen) -> None:
    from websockets.sync.client import connect

    deadline = time.monotonic() + 115
    while time.monotonic() < deadline:
        if launched.poll() is not None:
            raise RuntimeError(f"EXE exited before startup: {launched.returncode}")
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as response:
                tabs = json.load(response)
            for tab in tabs:
                if tab.get("type") != "page" or not tab.get("url", "").startswith("http://127.0.0.1:18762/"):
                    continue
                if "/__desktop/start/" in tab["url"]:
                    continue
                with connect(tab["webSocketDebuggerUrl"], open_timeout=3, close_timeout=1) as ws:
                    ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate", "params": {
                        "expression": """(async () => {
                            const token = sessionStorage.getItem('learngraph.access_token');
                            if (!token || !document.querySelector('#root')?.children.length) return false;
                            const result = await fetch('/api/v1/auth/me', {headers:{Authorization:'Bearer '+token}});
                            const profile = await (await fetch('/api/v1/deployment/profile')).json();
                            return result.ok && profile.single_user && !profile.sandbox_enabled;
                        })()""", "awaitPromise": True, "returnByValue": True}}))
                    while True:
                        frame = json.loads(ws.recv(timeout=4))
                        if frame.get("id") == 1:
                            if frame.get("result", {}).get("result", {}).get("value") is True:
                                return
                            break
        except (OSError, TimeoutError, URLError):
            pass
        time.sleep(1)
    raise RuntimeError("Release EXE did not load an authenticated React workspace before timeout.")


def wait_for_host_exit(log_path: Path) -> None:
    """Await the specific isolated Windows host, not just its listening socket."""
    import ctypes
    import ctypes.wintypes as wt
    import re

    if not log_path.is_file():
        return
    match = re.search(r"Started server process \[([0-9]+)\]", log_path.read_text(encoding="utf-8", errors="replace"))
    if not match:
        return
    api = ctypes.WinDLL("kernel32", use_last_error=True)
    api.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
    api.OpenProcess.restype = wt.HANDLE
    api.WaitForSingleObject.argtypes = [wt.HANDLE, wt.DWORD]
    api.WaitForSingleObject.restype = wt.DWORD
    api.CloseHandle.argtypes = [wt.HANDLE]
    handle = api.OpenProcess(0x00100000, False, int(match[1]))  # SYNCHRONIZE
    if not handle:
        if ctypes.get_last_error() == 87:  # ERROR_INVALID_PARAMETER: PID exited.
            return
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if api.WaitForSingleObject(handle, 15_000) != 0:
            raise RuntimeError("Released the HTTP port but the isolated desktop backend process did not exit.")
    finally:
        api.CloseHandle(handle)


def test_exe(release: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="LearnGraphRelease-") as root:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        env = dict(os.environ, LOCALAPPDATA=root, WEBVIEW2_USER_DATA_FOLDER=str(Path(root) / "WebView2"),
                   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={port} --remote-debugging-address=127.0.0.1",
                   LEARNGRAPH_DATABASE_URL="postgresql://invalid/must-not-be-used")
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        process = subprocess.Popen([str(release / "learngraph.exe")], cwd=release, env=env,
                                   startupinfo=startup, creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            wait_for_page(port, process)
            assert (Path(root) / "LearnGraphDesktop" / "learngraph.db").is_file()
        except Exception:
            log = Path(root) / "LearnGraphDesktop" / "startup.log"
            if log.exists():
                print(log.read_text(encoding="utf-8", errors="replace")[-5000:], file=sys.stderr)
            raise
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=15)
            for _ in range(100):
                try:
                    with socket.create_connection(("127.0.0.1", 18762), timeout=0.2):
                        pass
                except OSError:
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError("Window exited but its local backend remained reachable.")
            wait_for_host_exit(Path(root) / "LearnGraphDesktop" / "startup.log")
            time.sleep(2)  # Give WebView2 time to flush its isolated profile.
    print("PASS: Release EXE opened an authenticated local React workspace and stopped its backend on exit.")


if __name__ == "__main__":
    test_exe(Path(sys.argv[1]).resolve())
