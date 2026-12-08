"""Entry point for the standalone Windows distribution, never the Web server."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from datetime import timedelta
import json
import os
from pathlib import Path
import secrets
import socket
import sys
import threading

from starlette.responses import HTMLResponse, PlainTextResponse
from starlette.requests import HTTPConnection
from starlette.concurrency import run_in_threadpool

PORT = 18762
COOKIE = "learngraph_desktop_launch"


class DesktopBoundary:
    def __init__(self, app, *, authority: str, ticket: str, make_session):
        self.app = app
        self.authority = authority
        self.ticket = ticket
        self.make_session = make_session
        self.cookie = secrets.token_urlsafe(32)
        self.used = False

    async def __call__(self, scope, receive, send):
        if scope["type"] not in {"http", "websocket"}:
            return await self.app(scope, receive, send)
        req = HTTPConnection(scope)
        path = req.url.path.rstrip("/")
        origin = req.headers.get("origin")
        denied = (
            req.headers.get("host") != self.authority
            or (origin is not None and origin != f"http://{self.authority}")
            or req.headers.get("sec-fetch-site") in {"cross-site", "same-site"}
        )

        async def reject(status=403):
            if scope["type"] == "websocket":
                return await send({"type": "websocket.close", "code": 1008})
            return await PlainTextResponse("LearnGraph Desktop", status)(scope, receive, send)

        if denied:
            return await reject()
        if scope["type"] == "http" and scope["method"] == "GET" and path.startswith("/__desktop/start/"):
            received = path.removeprefix("/__desktop/start/").encode()
            if self.used or not secrets.compare_digest(received, self.ticket.encode()):
                return await reject(404)
            self.used = True
            values = await run_in_threadpool(self.make_session)
            # Only server-generated JSON; escape < to prevent ending the script element.
            payload = json.dumps(values, ensure_ascii=True).replace("<", "\\u003c")
            nonce = secrets.token_urlsafe(24)
            response = HTMLResponse(
                "<!doctype html><meta charset=utf-8><title>LearnGraph</title>"
                f'<script nonce="{nonce}">for (const [k,v] of Object.entries({payload})) '
                "sessionStorage.setItem(k,v); location.replace('/');</script>",
                headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
                         "Content-Security-Policy": f"default-src 'none'; script-src 'nonce-{nonce}'"},
            )
            response.set_cookie(COOKIE, self.cookie, httponly=True, samesite="strict")
            return await response(scope, receive, send)
        if not secrets.compare_digest(req.cookies.get(COOKIE, "").encode(), self.cookie.encode()):
            return await reject()
        if scope["type"] == "http" and (
            path in {"/api/v1/auth/register", "/api/v1/auth/demo-login", "/api/v1/auth/delete-account"}
            or scope["method"] not in {"GET", "HEAD", "OPTIONS"}
            and (path == "/api/v1/users" or path.startswith("/api/v1/users/")
                 or path == "/api/v1/organizations" or path.startswith("/api/v1/organizations/"))
        ):
            return await reject(404)
        if path == "/api/v1/deployment/profile" and scope["type"] == "http" and scope["method"] == "GET":
            from starlette.responses import JSONResponse
            return await JSONResponse({
                "deployment_profile": "personal_desktop", "single_user": True,
                "registration_enabled": False, "demo_login_enabled": False, "sandbox_enabled": False,
            })(scope, receive, send)
        return await self.app(scope, receive, send)


@contextmanager
def lock_profile(root: Path):
    import msvcrt

    with (root / "desktop.lock").open("a+b") as handle:
        handle.seek(0, 2)
        if handle.tell() == 0:
            handle.write(b"\0")
            handle.flush()
        handle.seek(0)
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            raise RuntimeError("Another LearnGraph Desktop instance owns this profile.") from exc
        yield


def session_values() -> dict[str, str]:
    from app.core.database import SessionLocal
    from app.core.security import hash_session_token, new_session_token
    from app.domain.models import AuthSession, User, new_id, utc_now
    from sqlalchemy import delete

    with SessionLocal() as db:
        user = db.get(User, "bootstrap-admin")
        if user is None or user.status != "active":
            raise RuntimeError("Desktop owner account is unavailable.")
        user.must_change_password = False
        now = utc_now()
        token = new_session_token()
        session_id = new_id()
        db.execute(delete(AuthSession).where(AuthSession.user_id == user.id))
        db.add(AuthSession(id=session_id, user_id=user.id, tenant_id=user.tenant_id,
                           token_hash=hash_session_token(token), expires_at=now + timedelta(days=7),
                           last_seen_at=now, user_agent="LearnGraph Windows Desktop",
                           ip_address="127.0.0.1"))
        db.commit()
        from app.services.desktop_shell import register_login
        register_login(session_id, Path.cwd())
        return {
            "learngraph.access_token": token, "learngraph.workspace_id": "admin-workspace",
            "learngraph.user_id": user.id, "learngraph.username": user.username,
            "learngraph.display_name": user.display_name or user.username,
            "learngraph.session_id": session_id, "learngraph.must_change_password": "false",
        }


def run(root: Path, dist: Path) -> None:
    import uvicorn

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
        "LEARNGRAPH_DATABASE_URL": "sqlite:///./learngraph.db",
        "LEARNGRAPH_STORAGE_ROOT": str(root / "storage"),
        "LEARNGRAPH_MEMORY_ROOT": str(root / "memory"),
        "LEARNGRAPH_FRONTEND_DIST": str(dist),
        "LEARNGRAPH_ENABLE_DEMO_SEED": "false",
        "LEARNGRAPH_ENABLE_DEMO_LOGIN": "false",
        "LEARNGRAPH_BOOTSTRAP_ADMIN_PASSWORD": "Lg1" + secrets.token_urlsafe(36),
        "LEARNGRAPH_SANDBOX_ENABLED": "false",
        "LEARNGRAPH_SANDBOX_CLEANUP_SCHEDULER_ENABLED": "false",
        "LEARNGRAPH_SANDBOX_EXECUTION_SCHEDULER_ENABLED": "false",
    })
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from app.main import app
    ticket = secrets.token_urlsafe(32)
    authority = f"127.0.0.1:{PORT}"

    async def serve(sock: socket.socket) -> None:
        config = uvicorn.Config(DesktopBoundary(app, authority=authority, ticket=ticket,
                                                make_session=session_values),
                                lifespan="on", access_log=False, proxy_headers=False, ws="auto")
        server = uvicorn.Server(config)
        stopped = threading.Event()

        def parent_guard():
            try:
                sys.stdin.buffer.read()
            finally:
                stopped.set()

        threading.Thread(target=parent_guard, daemon=True).start()
        task = asyncio.create_task(server.serve(sockets=[sock]))
        while not task.done() and not server.started and not stopped.is_set():
            await asyncio.sleep(0.05)
        if server.started and not stopped.is_set():
            print(json.dumps({"url": f"http://{authority}/__desktop/start/{ticket}"}), flush=True)
        while not task.done() and not stopped.is_set():
            await asyncio.sleep(0.2)
        server.should_exit = True
        await task
        if not server.started:
            raise RuntimeError("LearnGraph Desktop backend did not become ready.")

    with lock_profile(root), socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind(("127.0.0.1", PORT))
        sock.listen()
        asyncio.run(serve(sock))


if __name__ == "__main__":
    run(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
