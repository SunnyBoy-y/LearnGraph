"""Install, upgrade and uninstall two -SmokeIdentity NSIS builds with a disposable user profile."""
from __future__ import annotations

from contextlib import closing, contextmanager
import json
import os
import queue
import threading
import urllib.request
from urllib.parse import urlsplit
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import winreg

from smoke_exe import wait_for_host_exit, wait_for_page


INSTALL_KEY = "LearnGraphDesktop-InstallerQA"
KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall" + "\\" + INSTALL_KEY
MARKER = "LearnGraph installer test workspace"


def reg_info():
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, KEY) as key:
        return tuple(winreg.QueryValueEx(key, name)[0] for name in (
            "DisplayName", "DisplayVersion", "InstallLocation"))


def registered():
    try:
        reg_info()
    except FileNotFoundError:
        return False
    return True


def cancel_upgrade_prompt(setup: Path):
    import ctypes
    import ctypes.wintypes as wt
    user = ctypes.WinDLL('user32', use_last_error=True)
    callback = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    user.EnumWindows.argtypes = [callback, wt.LPARAM]
    user.EnumChildWindows.argtypes = [wt.HWND, callback, wt.LPARAM]
    user.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
    user.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
    user.PostMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
    process = subprocess.Popen([str(setup)])
    found = []
    @callback
    def visit(hwnd, _):
        owner = wt.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value != process.pid:
            return True
        lines = []
        @callback
        def read(child, _):
            text = ctypes.create_unicode_buffer(4096)
            user.GetWindowTextW(child, text, len(text))
            lines.append(text.value)
            return True
        user.EnumChildWindows(hwnd, read, 0)
        text = '\n'.join(lines)
        if ('检测到已安装版本' in text and '保留' in text and '关闭' in text) or (
                'Installed version' in text and 'keep' in text and 'close' in text):
            found.append(text)
            user.PostMessageW(hwnd, 0x0111, 2, 0)  # IDCANCEL
        return True
    try:
        for _ in range(100):
            user.EnumWindows(visit, 0)
            if found or process.poll() is not None:
                break
            time.sleep(.1)
        assert found, 'Native upgrade prompt must explain replacement, data retention and process shutdown'
        process.wait(timeout=10)
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=10)


def launch(program: Path, profile: Path):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = dict(os.environ, LOCALAPPDATA=str(profile),
               WEBVIEW2_USER_DATA_FOLDER=str(profile / "WebView2"),
               WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-port={port} --remote-debugging-address=127.0.0.1",
               LEARNGRAPH_DATABASE_URL="postgresql://invalid/must-not-be-used")
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    worker = subprocess.Popen([str(program / "learngraph.exe")], cwd=program, env=env, startupinfo=startup,
                              creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        wait_for_page(port, worker)
    except Exception:
        log = profile / "LearnGraphDesktop" / "startup.log"
        if log.exists():
            failure_log = Path(tempfile.gettempdir()) / f"{profile.name}-failure.log"
            failure_log.write_bytes(log.read_bytes())
            print(f"Installer app startup trace: {failure_log}", file=sys.stderr)
        raise
    finally:
        if worker.poll() is None:
            worker.terminate()
            worker.wait(timeout=15)
        port_file = profile / "LearnGraphDesktop" / "desktop-port.txt"
        backend_port = int(port_file.read_text().strip()) if port_file.is_file() else None
        for _ in range(150 if backend_port else 0):
            try:
                with socket.create_connection(("127.0.0.1", backend_port), timeout=0.2):
                    pass
            except OSError:
                break
            time.sleep(0.1)
        else:
            if backend_port:
                raise RuntimeError("Installed application did not shut down its backend")
        wait_for_host_exit(profile / "LearnGraphDesktop" / "startup.log")
        time.sleep(2)


@contextmanager
def running_host(program: Path, profile: Path):
    bundle = program / "desktop-host"
    root = profile / "LearnGraphDesktop"
    root.mkdir(exist_ok=True)
    log = Path(tempfile.gettempdir()) / f"{profile.name}-host.log"
    with log.open("ab", buffering=0) as errors:
        worker = subprocess.Popen([str(bundle / "python/python.exe"), "-I", "-u",
            str(bundle / "desktop_host.py"), str(root), str(bundle / "ui")],
            cwd=bundle, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errors)
        lines = queue.Queue()
        threading.Thread(target=lambda: lines.put(worker.stdout.readline()), daemon=True).start()
        try:
            url = json.loads(lines.get(timeout=230))["url"]
            location = urlsplit(url)
            assert location.scheme == 'http' and location.hostname == '127.0.0.1'
            assert location.port and location.path.startswith('/__desktop/start/')
            with urllib.request.urlopen(url, timeout=15) as response:
                assert response.status == 200
                assert b"learngraph.access_token" in response.read()
            yield worker
        except Exception:
            print(f"Installed host trace: {log}", file=sys.stderr)
            raise
        finally:
            try:
                worker.stdin.close()
            except OSError:
                pass
            try:
                worker.wait(timeout=25)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait(timeout=10)
                raise


def launch_host(program: Path, profile: Path):
    with running_host(program, profile) as worker:
        pass
    assert worker.returncode == 0


def test_setup(old_setup: Path, new_setup: Path, old_version: str, new_version: str):
    if "Installer QA" not in os.environ.get("LEARNGRAPH_TEST_SETUP_IDENTITY", ""):
        raise RuntimeError("Use only separate -SmokeIdentity builds.")
    open_installed = launch_host if "--host-only" in sys.argv[5:] else launch
    if registered():
        raise RuntimeError("Remove the previous Installer QA copy before re-running.")
    # Build harness additionally inspects each test installer's user-facing product name
    # immediately after installing; production packages must never be passed here.
    with tempfile.TemporaryDirectory(prefix="lgq-", ignore_cleanup_errors=True) as tmp:
        profile = Path(tmp)
        try:
            target = profile / '安装目录 with spaces' / INSTALL_KEY
            command = subprocess.list2cmdline([str(old_setup), '/S']) + ' /D=' + str(target)
            subprocess.run(command, executable=str(old_setup), check=True, timeout=240)
            name, version, install = reg_info()
            assert name == "LearnGraph Installer QA" and version == old_version
            root = Path(install)
            assert root == target, 'Installer must honor the selected installation directory'
            assert root.name == INSTALL_KEY
            program = root / "program"
            open_installed(program, profile)
            db = profile / "LearnGraphDesktop" / "learngraph.db"
            assert db.is_file()
            with closing(sqlite3.connect(db)) as conn:
                assert conn.execute("UPDATE workspaces SET name=?", (MARKER,)).rowcount > 0
                conn.commit()
            obsolete = program / "obsolete-old-version.txt"
            obsolete.write_text("only present in the old installed program", encoding="utf-8")

            with running_host(program, profile) as running:
                cancel_upgrade_prompt(new_setup)
                assert running.poll() is None, 'Canceling the upgrade prompt must leave the current app running'
                subprocess.run([str(new_setup), "/S"], check=True, timeout=240)
                assert running.poll() is not None, 'Upgrade must close the running installed backend'
            assert reg_info() == (name, new_version, install)
            assert not obsolete.exists()
            open_installed(program, profile)
            with closing(sqlite3.connect(db)) as conn:
                assert conn.execute("SELECT name FROM workspaces WHERE name=?", (MARKER,)).fetchone() == (MARKER,)
            print("PASS: custom Unicode installation path, startup, running-process shutdown, in-place upgrade, stale-file replacement and SQLite data retention.")
        finally:
            if registered():
                name, _, install = reg_info()
                root = Path(install)
                assert name == "LearnGraph Installer QA" and root.name == INSTALL_KEY
                uninstaller = root / "Uninstall.exe"
                subprocess.run([str(uninstaller), "/S"], check=True, timeout=120)
                for _ in range(60):
                    if not registered() and not (root / "program").exists() and not uninstaller.exists():
                        break
                    time.sleep(0.5)
                else:
                    raise RuntimeError("QA uninstaller did not remove package and registration")

        with closing(sqlite3.connect(db)) as conn:
            assert conn.execute("SELECT name FROM workspaces WHERE name=?", (MARKER,)).fetchone() == (MARKER,)
        print("PASS: uninstaller removes program files and registration, and retains the application database.")


if __name__ == "__main__":
    test_setup(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), sys.argv[3], sys.argv[4])
