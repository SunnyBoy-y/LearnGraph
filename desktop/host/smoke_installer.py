"""Install, upgrade and uninstall two -SmokeIdentity NSIS builds with a disposable user profile."""
from __future__ import annotations

from contextlib import closing
import json
import os
import queue
import threading
import urllib.request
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
        for _ in range(150):
            try:
                with socket.create_connection(("127.0.0.1", 18762), timeout=0.2):
                    pass
            except OSError:
                break
            time.sleep(0.1)
        else:
            raise RuntimeError("Installed application did not shut down its backend")
        wait_for_host_exit(profile / "LearnGraphDesktop" / "startup.log")
        time.sleep(2)


def launch_host(program: Path, profile: Path):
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
            assert url.startswith("http://127.0.0.1:18762/__desktop/start/")
            with urllib.request.urlopen(url, timeout=15) as response:
                assert response.status == 200
                assert b"learngraph.access_token" in response.read()
        except Exception:
            print(f"Installed host trace: {log}", file=sys.stderr)
            raise
        finally:
            worker.stdin.close()
            try:
                worker.wait(timeout=25)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait(timeout=10)
                raise
        assert worker.returncode == 0, log


def test_setup(old_setup: Path, new_setup: Path, old_version: str, new_version: str):
    if "Installer QA" not in os.environ.get("LEARNGRAPH_TEST_SETUP_IDENTITY", ""):
        raise RuntimeError("Use only separate -SmokeIdentity builds.")
    open_installed = launch_host if "--host-only" in sys.argv[5:] else launch
    if registered():
        raise RuntimeError("Remove the previous Installer QA copy before re-running.")
    # Build harness additionally inspects each test installer's user-facing product name
    # immediately after installing; production packages must never be passed here.
    with tempfile.TemporaryDirectory(prefix="LearnGraph-SetupData-", ignore_cleanup_errors=True) as tmp:
        profile = Path(tmp)
        try:
            subprocess.run([str(old_setup), "/S"], check=True, timeout=180)
            name, version, install = reg_info()
            assert name == "LearnGraph Installer QA" and version == old_version
            root = Path(install)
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

            subprocess.run([str(new_setup), "/S"], check=True, timeout=180)
            assert reg_info() == (name, new_version, install)
            assert not obsolete.exists()
            open_installed(program, profile)
            with closing(sqlite3.connect(db)) as conn:
                assert conn.execute("SELECT name FROM workspaces WHERE name=?", (MARKER,)).fetchone() == (MARKER,)
            print("PASS: installed application opens, upgrades in place, replaces stale program files, and keeps SQLite data.")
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
