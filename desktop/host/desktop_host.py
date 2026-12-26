"""Entry point for the standalone desktop distribution, never the Web server."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager, nullcontext
import json
import mimetypes
import os
from pathlib import Path
import secrets
import socket
import sys
import threading
from time import perf_counter
from zipfile import ZipFile

from starlette.responses import HTMLResponse, PlainTextResponse, Response
from starlette.requests import HTTPConnection
from starlette.concurrency import run_in_threadpool

if sys.platform == "darwin":
    import mimetypes

    # App Sandbox denies /etc/apache2/mime.types; built-in types plus the one
    # desktop asset type it lacks are enough for the bundled UI.
    mimetypes.knownfiles = []
    mimetypes.add_type("font/woff2", ".woff2")

PORT = 18762
COOKIE = "learngraph_desktop_launch"


def bind_local_socket(sock, root: Path, port: int) -> None:
    """Keep the WebView origin stable per profile, yielding on real conflicts."""
    if port:
        sock.bind(('127.0.0.1', port))
        return
    path = root / 'desktop-port.txt'
    preferred = 0
    redirected = path.resolve() != path
    if not redirected:
        try:
            with path.open('rb') as handle:
                value = handle.read(16).decode('ascii').strip()
            preferred = int(value) if value.isdecimal() and 1024 <= int(value) <= 65535 else 0
        except (OSError, ValueError, UnicodeError):
            pass
    try:
        sock.bind(('127.0.0.1', preferred))
    except OSError:
        if not preferred:
            raise
        sock.bind(('127.0.0.1', 0))
    if not redirected:
        temporary = root / f'.desktop-port-{secrets.token_hex(8)}.tmp'
        try:
            temporary.write_text(str(sock.getsockname()[1]), encoding='ascii')
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def desktop_bootstrap_script(values: dict[str, str]) -> str:
    # Values are server generated. Never allow a profile name to close <script>.
    payload = json.dumps(values, ensure_ascii=True).replace("<", "\\u003c")
    return ("window.__LEARNGRAPH_DESKTOP__=true;try{for(const [k,v] of Object.entries("
            + payload + "))sessionStorage.setItem(k,v);}catch{};")


class DesktopBoundary:
    def __init__(self, app, *, authority: str, ticket: str, make_session, emoji: ZipFile | None = None,
                 ui: Path | None = None):
        self.app = app
        self.emoji = emoji
        self.authority = authority
        self.ticket = ticket
        self.make_session = make_session
        self.cookie = secrets.token_urlsafe(32)
        self.used = False
        self.values: dict[str, str] | None = None
        self.ui = ui

    async def __call__(self, scope, receive, send):
        if scope["type"] not in {"http", "websocket"}:
            return await self.app(scope, receive, send)
        req = HTTPConnection(scope)
        path = req.url.path.rstrip("/")
        origin = req.headers.get("origin")
        if (scope["type"] == "http" and scope["method"] in {"GET", "HEAD", "OPTIONS"}
                and req.headers.get("host") == self.authority
                and path.startswith("/api/v1/runtime-libs/")):
            # Opaque-origin HTML canvases load the shipped public ES modules with Origin:null.
            return await self.app(scope, receive, send)
        denied = (
            req.headers.get("host") != self.authority
            or (origin is not None and origin != f"http://{self.authority}")
            or req.headers.get("sec-fetch-site") in {"cross-site", "same-site"}
        )
        denied_reason = (
            "host_mismatch" if req.headers.get("host") != self.authority
            else "origin_mismatch" if (origin is not None and origin != f"http://{self.authority}")
            else "sec_fetch_site"
        )

        async def reject(status=403, reason="rejected"):
            method = scope.get("method", "HTTP") if scope["type"] == "http" else "WS"
            safe_path = '/__desktop/start/[redacted]' if path.startswith('/__desktop/start/') else path
            print(
                f"DesktopBoundary rejected {method} {safe_path or '/'} -> {status} ({reason})",
                file=sys.stderr,
                flush=True,
            )
            if scope["type"] == "websocket":
                return await send({"type": "websocket.close", "code": 1008})
            return await PlainTextResponse("LearnGraph Desktop", status)(scope, receive, send)

        if denied:
            return await reject(reason=denied_reason)
        if scope["type"] == "http" and scope["method"] == "GET" and path.startswith("/__desktop/start/"):
            received = path.removeprefix("/__desktop/start/").encode()
            if self.used or not secrets.compare_digest(received, self.ticket.encode()):
                return await reject(404, "invalid_start_ticket")
            self.used = True
            values = await run_in_threadpool(self.make_session)
            self.values = values
            nonce = secrets.token_urlsafe(24)
            response = HTMLResponse(
                "<!doctype html><meta charset=utf-8><title>LearnGraph</title>"
                f'<script nonce="{nonce}">{desktop_bootstrap_script(values)}'
                "location.replace('/');</script>",
                headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
                         "Content-Security-Policy": f"default-src 'none'; script-src 'nonce-{nonce}'"},
            )
            response.set_cookie(COOKIE, self.cookie, httponly=True, samesite="strict")
            return await response(scope, receive, send)
        if (
            scope["type"] == "http"
            and path == "/api/v1/acp/mcp"
            and req.headers.get("host") == self.authority
        ):
            from app.services.acp.internal_mcp import is_valid_acp_mcp_token
            if is_valid_acp_mcp_token(req.headers.get("authorization")):
                return await self.app(scope, receive, send)
            return await reject(reason="invalid_acp_mcp_token")
        received_cookie = req.cookies.get(COOKIE, "")
        if not secrets.compare_digest(received_cookie.encode(), self.cookie.encode()):
            return await reject(reason="cookie_missing" if not received_cookie else "cookie_mismatch")
        if self.values is None:
            return await reject(reason="desktop_not_started")
        workspace_id = req.headers.get("x-workspace-id")
        if workspace_id is not None and workspace_id != "admin-workspace":
            return await reject(reason="desktop_workspace_mismatch")
        if path == "/__desktop/session" and scope["type"] == "http":
            if scope["method"] != "GET":
                return await reject(405, "method_not_allowed")
            from starlette.responses import JSONResponse
            return await JSONResponse(self.values, headers={"Cache-Control": "no-store"})(scope, receive, send)
        if (self.emoji is not None and scope['type'] == 'http' and scope['method'] in ('GET', 'HEAD')
                and path.startswith('/fluent-emoji/') and path.endswith('.webp')):
            try:
                info = self.emoji.getinfo(path[1:])
            except KeyError:
                return await Response(status_code=404)(scope, receive, send)
            content = b'' if scope['method'] == 'HEAD' else await run_in_threadpool(self.emoji.read, info)
            return await Response(content, media_type='image/webp', headers={
                'Content-Length': str(info.file_size), 'Cache-Control': 'private, max-age=86400',
            })(scope, receive, send)
        if path == "/api/v1/sandbox/bootstrap" or path.startswith("/api/v1/sandbox/bootstrap/"):
            return await reject(404, "blocked_route")
        # Desktop has one local owner, never a Web account/session lifecycle.
        if scope["type"] == "http" and (
            path.startswith("/api/v1/auth/") and not (
                path == "/api/v1/auth/me" or path == "/api/v1/auth/profile"
                or path.startswith("/api/v1/auth/profile/"))
            or any(path == prefix or path.startswith(prefix + "/")
                   for prefix in ("/api/v1/users", "/api/v1/organizations", "/api/v1/acl"))
            or path.startswith("/api/v1/workspaces/")
        ):
            return await reject(404, "blocked_route")
        if path == "/api/v1/deployment/profile" and scope["type"] == "http" and scope["method"] == "GET":
            from starlette.responses import JSONResponse
            from app.services.desktop_platform import runtime
            native = runtime()
            return await JSONResponse({
                "deployment_profile": "personal_desktop", "single_user": True,
                "native_runtime": native or "unsupported",
                "native_project_directories": native is not None,
                "registration_enabled": False, "demo_login_enabled": False, "sandbox_enabled": False,
            }, headers={"Cache-Control": "no-store"})(scope, receive, send)
        if self.ui is not None and scope["type"] == "http" and scope["method"] in {"GET", "HEAD"}:
            from app.frontend_static import _is_reserved_api_path, _safe_dist_file
            relative = req.url.path.lstrip("/")
            if not _is_reserved_api_path(relative) and (
                relative in {"", "index.html"} or _safe_dist_file(self.ui, relative) is None
            ):
                document = await run_in_threadpool((self.ui / "index.html").read_text, encoding="utf-8")
                script = "<script>" + desktop_bootstrap_script(self.values) + "</script>"
                document = document.replace("<head>", "<head>" + script, 1)
                response = HTMLResponse(document, headers={"Cache-Control": "no-store"})
                if scope["method"] == "HEAD":
                    response.body = b""
                return await response(scope, receive, send)
        from app.services.desktop_identity import desktop_identity_scope
        # Shared media-ticket endpoints still carry a bearer value. Supply the
        # host's transport identifier so empty/stale WebView storage cannot
        # break them; only the validated native boundary establishes identity.
        scope = dict(scope)
        scope["headers"] = [(key, value) for key, value in scope["headers"]
                            if key.lower() not in {b"authorization", b"x-workspace-id"}] + [
            (b"authorization", ("Bearer " + self.values["learngraph.access_token"]).encode("ascii")),
            (b"x-workspace-id", b"admin-workspace"),
        ]
        with desktop_identity_scope(self.values):
            return await self.app(scope, receive, send)


@contextmanager
def lock_profile(root: Path):
    if os.name == "nt":
        import msvcrt
    else:
        import fcntl

    with (root / "desktop.lock").open("a+b") as handle:
        handle.seek(0, 2)
        if handle.tell() == 0:
            handle.write(b"\0")
            handle.flush()
        handle.seek(0)
        try:
            if os.name == "nt":
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise RuntimeError("Another LearnGraph Desktop instance owns this profile.") from exc
        yield


def session_values() -> dict[str, str]:
    from app.core.database import SessionLocal
    from app.core.config import get_settings
    from app.core.security import new_session_token
    from app.domain.models import AuthSession, new_id
    from sqlalchemy import delete
    from app.services.desktop_identity import ensure_desktop_owner

    with SessionLocal() as db:
        user = ensure_desktop_owner(db, get_settings())
        user.must_change_password = False
        # Keep transport identifiers for the shared frontend and scoped media
        # tickets. They do not establish an expiring Web login on Desktop.
        token = new_session_token()
        session_id = new_id()
        db.execute(delete(AuthSession).where(AuthSession.user_id == user.id))
        db.commit()
        from app.services.desktop_shell import register_login
        register_login(session_id, Path.cwd())
        return {
            "learngraph.access_token": token, "learngraph.workspace_id": "admin-workspace",
            "learngraph.user_id": user.id, "learngraph.username": user.username,
            "learngraph.display_name": user.display_name or user.username,
            "learngraph.session_id": session_id, "learngraph.must_change_password": "false",
        }


def portable_keyring_service(root: Path) -> str:
    """Called under the profile lock. Keep the credential namespace across moves."""
    identifier = root / 'profile-id.txt'
    if not identifier.exists():
        pending = root / 'profile-id.tmp'
        pending.write_text(secrets.token_hex(16), encoding='ascii')
        pending.replace(identifier)
    value = identifier.read_text(encoding='ascii').strip()
    if len(value) != 32 or any(c not in '0123456789abcdef' for c in value):
        raise RuntimeError('Invalid portable profile-id.txt. Restore the file from backup.')
    return f'LearnGraph-Portable-{value}'


def run(root: Path, dist: Path, *, port: int = PORT, portable: bool = False) -> None:
    start = perf_counter()

    def stage(name: str) -> None:
        print(f'[boot] {int((perf_counter() - start) * 1000)} ms  {name}', file=sys.stderr, flush=True)

    import uvicorn

    # File associations in the Windows registry can mislabel JS modules as
    # text/plain. WebView2 will reject them even when the HTTP response is 200.
    for suffix, media in (('.js', 'text/javascript'), ('.mjs', 'text/javascript'),
                          ('.css', 'text/css'), ('.html', 'text/html'), ('.wasm', 'application/wasm')):
        mimetypes.add_type(media, suffix)

    if not (dist / "index.html").is_file():
        raise RuntimeError("The Desktop bundle is missing its UI.")
    root.mkdir(parents=True, exist_ok=True)
    os.chdir(root)
    # Never inherit a Web deployment's database, queues, proxy, or sandbox settings.
    for name in list(os.environ):
        if name.upper().startswith("LEARNGRAPH_"):
            del os.environ[name]
    os.environ.update({
        "LEARNGRAPH_DEPLOYMENT_PROFILE": "personal_desktop",
        "LEARNGRAPH_DESKTOP_PACKAGE": "portable" if portable else "setup",
        "LEARNGRAPH_DATABASE_URL": "sqlite:///./learngraph.db",
        "LEARNGRAPH_STORAGE_ROOT": str(root / "storage"),
        "LEARNGRAPH_MEMORY_ROOT": str(root / "memory"),
        "LEARNGRAPH_FRONTEND_DIST": str(dist),
        "LEARNGRAPH_RUNTIME_LIBS_ROOT": str(Path(__file__).resolve().parent / "runtime-libs"),
        "LEARNGRAPH_SANDBOX_NET_ENABLED": "true",
        "LEARNGRAPH_ENABLE_DEMO_SEED": "false",
        "LEARNGRAPH_ENABLE_DEMO_LOGIN": "false",
        "LEARNGRAPH_SANDBOX_ENABLED": "false",
        "LEARNGRAPH_SANDBOX_AGENT_ENABLED": "false",
        "LEARNGRAPH_SANDBOX_CLEANUP_SCHEDULER_ENABLED": "false",
        "LEARNGRAPH_SANDBOX_EXECUTION_SCHEDULER_ENABLED": "false",
    })
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    ticket = secrets.token_urlsafe(32)

    async def serve(sock: socket.socket) -> None:
        config = uvicorn.Config(DesktopBoundary(app, authority=authority, ticket=ticket,
                                                make_session=session_values, emoji=emoji, ui=dist),
                                lifespan="on", access_log=False, proxy_headers=False, ws="auto",
                                timeout_graceful_shutdown=5)
        server = uvicorn.Server(config)
        from app.preview import preview_app
        preview_server = uvicorn.Server(uvicorn.Config(
            preview_app, lifespan="off", access_log=False, proxy_headers=False,
            timeout_graceful_shutdown=5,
        ))
        stopped = threading.Event()

        def parent_guard():
            try:
                sys.stdin.buffer.read()
            finally:
                stopped.set()

        threading.Thread(target=parent_guard, daemon=True).start()
        task = asyncio.create_task(server.serve(sockets=[sock]))
        preview_task = asyncio.create_task(preview_server.serve(sockets=[preview_sock]))
        while not task.done() and not server.started and not stopped.is_set():
            await asyncio.sleep(0.05)
        while not preview_task.done() and not preview_server.started and not stopped.is_set():
            await asyncio.sleep(0.05)
        if preview_task.done() and not preview_server.started:
            server.should_exit = True
            await task
            await preview_task
            raise RuntimeError("LearnGraph Desktop preview server did not become ready.")
        if server.started and not stopped.is_set():
            stage('listening')
            print(json.dumps({"url": f"http://{authority}/__desktop/start/{ticket}"}), flush=True)
        while not task.done() and not preview_task.done() and not stopped.is_set():
            await asyncio.sleep(0.2)
        server.should_exit = True
        preview_server.should_exit = True
        await task
        await preview_task
        from app.services.desktop_shell import shutdown
        await asyncio.to_thread(shutdown)
        if not server.started:
            raise RuntimeError("LearnGraph Desktop backend did not become ready.")

    with lock_profile(root), socket.socket() as sock, socket.socket() as preview_sock:
        if portable:
            os.environ['LEARNGRAPH_KEYRING_SERVICE_NAME'] = portable_keyring_service(root)
        # SO_EXCLUSIVEADDRUSE is Windows-only; macOS keeps the profile lock as its guard.
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        bind_local_socket(sock, root, port)
        authority = f"127.0.0.1:{sock.getsockname()[1]}"
        sock.listen()
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            preview_sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        preview_sock.bind(("127.0.0.1", 0))
        preview_sock.listen()
        os.environ["LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN"] = f"http://127.0.0.1:{preview_sock.getsockname()[1]}"
        stage('imports')
        from app.main import app
        stage('database')
        emoji_path = dist.parent / 'fluent-emoji.zip'
        with (ZipFile(emoji_path) if emoji_path.is_file() else nullcontext()) as emoji:
            asyncio.run(serve(sock))


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("profile", type=Path)
    parser.add_argument("ui", type=Path)
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument('--portable', action='store_true')
    args = parser.parse_args()
    run(args.profile.resolve(), args.ui.resolve(), port=args.port, portable=args.portable)
