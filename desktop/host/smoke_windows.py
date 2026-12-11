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


def test_host(bundle: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="LearnGraphStandalone-") as tmp:
        profile = Path(tmp)
        environment = dict(os.environ, LEARNGRAPH_DATABASE_URL="postgresql://invalid/must-not-be-used",
                           LEARNGRAPH_SANDBOX_ENABLED="true")
        for launch in range(2):
            args = [str(bundle / "python/python.exe"), "-I", "-u", str(bundle / "desktop_host.py"),
                    str(profile), str(bundle / "ui")]
            with (profile / "stderr.log").open("ab") as error_log:
                p = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=error_log, env=environment)
                try:
                    line = p.stdout.readline()
                    assert line, (profile / "stderr.log").read_text(errors="replace")
                    launch_url = json.loads(line)["url"]
                    base = "http://127.0.0.1:18762"
                    jar = http.cookiejar.CookieJar()
                    browser = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
                    def get(path, status=200, *, headers=None, method="GET"):
                        try:
                            with browser.open(urllib.request.Request(base + path, headers=headers or {},
                                                                      method=method), timeout=10) as r:
                                assert r.status == status, (r.status, path)
                                return r.read().decode("utf-8")
                        except urllib.error.HTTPError as exc:
                            assert exc.code == status, (exc.code, path)
                    get("/", 403)
                    get("/api/v1/deployment/profile", 403)
                    get("/__desktop/start/not-the-token", 404)
                    get(launch_url.removeprefix(base), 403, headers={"Origin": "https://example.org"})
                    document = get(launch_url.removeprefix(base))
                    session = json.loads(html.unescape(re.search(r"Object.entries\((\{.*?\})\)", document).group(1)))
                    get(launch_url.removeprefix(base), 404)
                    get("/", headers={"Sec-Fetch-Site": "same-origin"})
                    profile_data = json.loads(get("/api/v1/deployment/profile"))
                    assert profile_data["single_user"] and not profile_data["registration_enabled"]
                    assert not profile_data["sandbox_enabled"]
                    get("/api/v1/auth/register", 404, method="POST")
                    get("/api/v1/users", 404, method="POST")
                    get("/api/v1/organizations", 404, method="POST")
                    get("/api/v1/auth/delete-account", 404, method="POST")
                    get("/api/v1/auth/me", 401)
                    me = json.loads(get("/api/v1/auth/me", headers={
                        "Authorization": "Bearer " + session["learngraph.access_token"]}))
                    assert me["id"] == "bootstrap-admin" and not me["must_change_password"]
                    assert (profile / "learngraph.db").exists()
                    with socket.socket() as sock:
                        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                        try:
                            sock.bind(("127.0.0.1", 18762))
                        except OSError:
                            pass
                        else:
                            raise AssertionError("Port did not have an exclusive owner")
                    if launch:
                        get("/api/v1/auth/me", 401, headers={"Authorization": "Bearer " + previous})
                    previous = session["learngraph.access_token"]
                finally:
                    p.stdin.close()
                    try:
                        p.wait(timeout=16)
                    except subprocess.TimeoutExpired:
                        p.kill()
                        p.wait()
                        raise
            assert p.returncode == 0, (profile / "stderr.log").read_text(errors="replace")
    print("PASS: two launches, real SQLite, built UI, single-user login, localhost/origin checks, disabled registration/sandbox, clean shutdown")


if __name__ == "__main__":
    test_host(Path(sys.argv[1]).resolve())
