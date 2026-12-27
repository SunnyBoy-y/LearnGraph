"""Exercise the real standalone process and persisted local identity on Windows."""
import html
import http.cookiejar
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from urllib.parse import urlsplit
from zipfile import ZipFile


def test_host(bundle: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="LearnGraphStandalone-") as tmp:
        profile = Path(tmp)
        environment = dict(os.environ, LEARNGRAPH_DATABASE_URL="postgresql://invalid/must-not-be-used",
                           LEARNGRAPH_SANDBOX_ENABLED="true")
        previous = None
        previous_cookie = None
        previous_port = None
        for launch in range(2):
            args = [str(bundle / "python/python.exe"), "-I", "-u", str(bundle / "desktop_host.py"),
                    str(profile), str(bundle / "ui"), "--port", "0"]
            with (profile / "stderr.log").open("ab") as error_log:
                p = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=error_log, env=environment)
                try:
                    line = p.stdout.readline()
                    assert line, (profile / "stderr.log").read_text(errors="replace")
                    launch_url = json.loads(line)["url"]
                    address = urlsplit(launch_url)
                    if launch:
                        assert address.port == previous_port, "The profile origin changed after restarting"
                    base = f"http://{address.netloc}"
                    jar = http.cookiejar.CookieJar()
                    browser = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
                    def get(path, status=200, *, headers=None, method="GET"):
                        try:
                            with browser.open(urllib.request.Request(base + path, headers=headers or {},
                                                                      method=method), timeout=30 if path == '/api/v1/updates/status' else 10) as r:
                                assert r.status == status, (r.status, path)
                                return r.read().decode("utf-8")
                        except urllib.error.HTTPError as exc:
                            assert exc.code == status, (exc.code, path,
                                (profile / "stderr.log").read_text(encoding="utf-8", errors="replace")[-8000:])
                    get("/", 403)
                    get("/api/v1/deployment/profile", 403)
                    get("/__desktop/start/not-the-token", 404)
                    get(launch_url.removeprefix(base), 403, headers={"Origin": "https://example.org"})
                    document = get(launch_url.removeprefix(base))
                    session = json.loads(html.unescape(re.search(r"Object.entries\((\{.*?\})\)", document).group(1)))
                    get(launch_url.removeprefix(base), 404)
                    get("/", headers={"Sec-Fetch-Site": "same-origin"})
                    if (bundle / 'fluent-emoji.zip').is_file():
                        with ZipFile(bundle / 'fluent-emoji.zip') as archive:
                            name = next(path for path in archive.namelist() if path.endswith('/1f9e0.webp'))
                            assert not (bundle / 'ui' / name).exists()
                            with browser.open(f'{base}/{name}', timeout=10) as response:
                                assert response.headers.get_content_type() == 'image/webp'
                                assert response.read() == archive.read(name)
                        get('/fluent-emoji/missing.webp', 404)
                    profile_data = json.loads(get("/api/v1/deployment/profile"))
                    assert profile_data["single_user"] and not profile_data["registration_enabled"]
                    assert not profile_data["sandbox_enabled"]
                    assert profile_data["native_runtime"] == "windows" and profile_data["native_project_directories"]
                    assert json.loads(get("/api/v1/version"))["runtime_mode"] == "desktop"
                    get("/api/v1/auth/register", 404, method="POST")
                    get("/api/v1/users", 404, method="POST")
                    get("/api/v1/organizations", 404, method="POST")
                    get("/api/v1/auth/delete-account", 404, method="POST")
                    get("/api/v1/sandbox/bootstrap/status", 404)
                    native_me = json.loads(get("/api/v1/auth/me"))
                    assert native_me["id"] == "bootstrap-admin" and not native_me["must_change_password"]
                    assert json.loads(get("/__desktop/session")) == session
                    me = json.loads(get("/api/v1/auth/me", headers={
                        "Authorization": "Bearer " + session["learngraph.access_token"]}))
                    assert me["id"] == "bootstrap-admin" and not me["must_change_password"]
                    auth = {"Authorization": "Bearer " + session["learngraph.access_token"],
                            "X-Workspace-ID": "admin-workspace"}
                    fetch = json.loads(get("/api/v1/fetch-authorizations/settings", headers=auth))
                    assert fetch["native_effective"] and fetch["effective_channel"] == "native", fetch
                    assert fetch["allow_all"] and not fetch["sandbox_effective"], fetch
                    libraries = json.loads(get("/api/v1/runtime-libs/manifest.json"))
                    assert "three" in libraries["imports"], libraries
                    module_request = urllib.request.Request(base + "/api/v1/runtime-libs/" + libraries["imports"]["three"],
                        headers={"Origin": "null", "Sec-Fetch-Site": "cross-site"})
                    with urllib.request.urlopen(module_request, timeout=10) as response:
                        assert response.status == 200 and response.headers.get("Access-Control-Allow-Origin") == "*"
                    preview = json.loads(get("/api/v1/sandbox/preview-config", headers=auth))
                    preview_origin = preview["origin"]
                    assert urlsplit(preview_origin).hostname == "127.0.0.1"
                    assert urlsplit(preview_origin).port != address.port
                    with urllib.request.urlopen(preview_origin + "/api/v1/runtime-libs/manifest.json", timeout=10) as response:
                        assert "three" in json.load(response)["imports"]
                    readiness = json.loads(get("/api/v1/sandbox/agent/readiness", headers={
                        "Authorization": "Bearer " + session["learngraph.access_token"],
                        "X-Workspace-ID": "admin-workspace"}))
                    assert readiness["available"] and readiness["backend_id"] == "desktop", readiness
                    assert not readiness["sandbox_enabled"] and "native_shell" in readiness["capabilities"]
                    assert 'automatic_execution' in readiness['capabilities']
                    assert 'user_confirmation' not in readiness['capabilities']
                    updates = json.loads(get("/api/v1/updates/status", headers={
                        "Authorization": "Bearer " + session["learngraph.access_token"],
                        "X-Workspace-ID": "admin-workspace"}))
                    assert updates["runtime_mode"] == "desktop" and not updates["manual_download"]
                    assert not updates["auto_install"] and updates["auto_check"] and updates["jobs"] == []
                    assert updates['package'] == 'setup' and updates['channel'] == 'stable'
                    assert (profile / "learngraph.db").exists()
                    with socket.socket() as sock:
                        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                        try:
                            sock.bind(("127.0.0.1", address.port))
                        except OSError:
                            pass
                        else:
                            raise AssertionError("Port did not have an exclusive owner")
                    if launch:
                        assert previous is not None and previous_cookie is not None
                        old_bearer_me = json.loads(get("/api/v1/auth/me", headers={"Authorization": "Bearer " + previous}))
                        assert old_bearer_me["id"] == native_me["id"]
                        assert old_bearer_me["session_id"] == session["learngraph.session_id"]
                        get("/api/v1/auth/me", 403, headers={
                            "Cookie": "learngraph_desktop_launch=" + previous_cookie,
                            "Authorization": "Bearer " + session["learngraph.access_token"],
                        })
                    previous = session["learngraph.access_token"]
                    previous_cookie = next(cookie.value for cookie in jar if cookie.name == "learngraph_desktop_launch")
                    previous_port = address.port
                finally:
                    p.stdin.close()
                    try:
                        p.wait(timeout=16)
                    except subprocess.TimeoutExpired:
                        p.kill()
                        p.wait()
                        raise
            assert p.returncode == 0, (profile / "stderr.log").read_text(errors="replace")
            with socket.socket() as probe:
                assert probe.connect_ex(("127.0.0.1", urlsplit(preview_origin).port)) != 0, "Native preview server survived host shutdown"
    print("PASS: two launches, stable profile origin, real SQLite, built UI, permanent local owner, "
          "localhost/origin checks, native capabilities/in-app updater, disabled registration/sandbox, clean shutdown")


if __name__ == "__main__":
    test_host(Path(sys.argv[1]).resolve())
