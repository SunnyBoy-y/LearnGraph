"""HTTP regressions for the native host's cookie-scoped permanent identity."""
from __future__ import annotations

import asyncio
from datetime import timedelta
from http.cookies import SimpleCookie
import importlib.util
import json
from pathlib import Path
import re
from types import SimpleNamespace as NS
from typing import Annotated

from fastapi import Depends, FastAPI, Request
from fastapi.security import HTTPAuthorizationCredentials
from fastapi.testclient import TestClient
import httpx
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.api import deps
from app.api.routers import auth
from app.core import config, database
from app.core.database import Base, get_db
from app.core.errors import install_error_handlers
from app.core.security import hash_session_token
from app.domain.models import (
    AdminSetupClaim, AuthSession, Membership, Tenant, User, Workspace, utc_now,
)
from app.frontend_static import install_frontend_static
from app.services import desktop_identity, desktop_platform, desktop_shell


AUTHORITY = "127.0.0.1:18762"
ORIGIN = f"http://{AUTHORITY}"
DISPLAY_NAME = '</script><script>alert("profile")</script> <owner>'


@pytest.fixture
def host():
    path = Path(__file__).resolve().parents[3] / "desktop/host/desktop_host.py"
    spec = importlib.util.spec_from_file_location("desktop_boundary_identity_test_host", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def sessions(tmp_path):
    engine = create_engine(
        f"sqlite:///{(tmp_path / 'boundary.db').as_posix()}",
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(engine, tables=[
        model.__table__ for model in (Tenant, User, Workspace, AdminSetupClaim, AuthSession)
    ])
    try:
        yield sessionmaker(bind=engine, expire_on_commit=False)
    finally:
        engine.dispose()


@pytest.fixture
def desktop(host, sessions, tmp_path, monkeypatch):
    settings = config.Settings(
        _env_file=None, deployment_profile="personal_desktop",
        storage_root=tmp_path / "storage", memory_root=tmp_path / "memory",
    )
    original_get_settings = config.get_settings
    monkeypatch.setattr(config, "get_settings", lambda: settings)
    # authenticate_principal calls its imported function directly, outside Depends.
    monkeypatch.setattr(deps, "get_settings", lambda: settings)
    monkeypatch.setattr(auth, "get_settings", lambda: settings)
    monkeypatch.setattr(database, "SessionLocal", sessions)
    monkeypatch.setattr(desktop_platform, "runtime", lambda: "windows")
    monkeypatch.setattr(desktop_shell, "_login", None)
    monkeypatch.chdir(tmp_path)

    app = FastAPI()
    install_error_handlers(app)
    app.include_router(auth.router, prefix="/api/v1")

    def override_db():
        with sessions() as db:
            yield db

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[original_get_settings] = lambda: settings

    @app.api_route("/api/v1/protected", methods=["GET", "POST", "PATCH", "DELETE"])
    async def protected(principal: deps.CurrentPrincipal):
        return {"id": principal.user_id, "session_id": principal.session_id}

    @app.get("/api/v1/transport")
    async def transport(
        request: Request, context: deps.CurrentWorkspace,
        credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(deps.bearer)],
    ):
        return {
            "id": context.principal.user_id, "session_id": context.principal.session_id,
            "workspace_id": context.workspace.id,
            "authorization": request.headers.get("authorization"),
            "workspace_header": request.headers.get("x-workspace-id"),
            "credentials": credentials.credentials if credentials is not None else None,
        }

    @app.get("/api/v1/explode")
    async def explode(principal: deps.CurrentPrincipal):
        raise RuntimeError("intentional downstream failure")

    ui = tmp_path / "ui"
    ui.mkdir()
    (ui / "index.html").write_text(
        '<!doctype html><html><head><title>Boundary fixture</title></head>'
        '<body><div id="root"></div></body></html>', encoding="utf-8",
    )
    install_frontend_static(app, ui)
    issued = []

    def make_session():
        values = host.session_values()
        issued.append(values.copy())
        return values

    boundary = host.DesktopBoundary(
        app, authority=AUTHORITY, ticket="one-use-launch-ticket",
        make_session=make_session, ui=ui,
    )
    return NS(
        host=host, app=app, boundary=boundary, sessions=sessions, settings=settings,
        issued=issued, launch_path="/__desktop/start/one-use-launch-ticket",
    )


def injected_values(document):
    match = re.search(r"Object.entries\((\{.*?\})\)", document)
    assert match is not None, document
    return json.loads(match.group(1))


def launch(desktop, client):
    response = client.get(desktop.launch_path)
    assert response.status_code == 200, response.text
    return injected_values(response.text)


def legacy_session(db, *, kind, user_id="bootstrap-admin"):
    now = utc_now()
    token = f"legacy-{kind}-{user_id}"
    row = AuthSession(
        id=f"session-{kind}-{user_id}", tenant_id="local-tenant", user_id=user_id,
        token_hash=hash_session_token(token), last_seen_at=now,
        expires_at=now + timedelta(days=-1 if kind == "expired" else 1),
        revoked_at=now if kind == "revoked" else None,
    )
    db.add(row)
    db.commit()
    return token, row.id


def test_launch_ticket_is_single_use_and_sets_strict_httponly_cookie(desktop):
    with TestClient(desktop.boundary, base_url=ORIGIN) as client:
        assert client.get("/__desktop/start/wrong").status_code == 404
        assert client.get(desktop.launch_path, headers={"Origin": "https://example.org"}).status_code == 403
        assert desktop.issued == []
        response = client.get(desktop.launch_path)
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert response.headers["referrer-policy"] == "no-referrer"
        cookie = SimpleCookie(response.headers["set-cookie"])[desktop.host.COOKIE]
        assert cookie["httponly"]
        assert cookie["samesite"].lower() == "strict"
        assert cookie["path"] == "/"
        assert cookie.value == client.cookies.get(desktop.host.COOKIE)
        values = injected_values(response.text)
        assert desktop.boundary.values == values == desktop.issued[0]
        assert values["learngraph.user_id"] == "bootstrap-admin"
        assert values["learngraph.workspace_id"] == "admin-workspace"
        assert values["learngraph.access_token"] and values["learngraph.session_id"]
        assert client.get(desktop.launch_path).status_code == 404
        assert len(desktop.issued) == 1


def test_session_returns_the_same_startup_values_without_creating_web_sessions(desktop):
    with TestClient(desktop.boundary, base_url=ORIGIN) as client:
        values = launch(desktop, client)
        for headers in ({}, {"Authorization": "Bearer stale-token"}, {"Origin": ORIGIN}):
            response = client.get("/__desktop/session", headers=headers)
            assert response.status_code == 200, response.text
            assert response.json() == values
            assert response.headers["cache-control"] == "no-store"
        for method in ("POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"):
            assert client.request(method, "/__desktop/session").status_code == 405
        assert len(desktop.issued) == 1
    with desktop.sessions() as db:
        assert db.scalars(select(AuthSession)).all() == []


@pytest.mark.parametrize("path", ["/__desktop/session", "/api/v1/auth/me"])
@pytest.mark.parametrize("invalid", [
    "missing-cookie", "forged-cookie", "wrong-host", "cross-origin",
    "null-origin", "cross-site", "same-site",
])
def test_identity_and_session_require_valid_cookie_host_and_origin(desktop, path, invalid):
    with TestClient(desktop.boundary, base_url=ORIGIN) as client:
        values = launch(desktop, client)
        headers = {"Authorization": f"Bearer {values['learngraph.access_token']}"}
        if invalid == "missing-cookie":
            client.cookies.clear()
        elif invalid == "forged-cookie":
            headers["Cookie"] = f"{desktop.host.COOKIE}=forged-cookie"
        elif invalid == "wrong-host":
            headers["Host"] = "localhost:18762"
        elif invalid == "cross-origin":
            headers["Origin"] = "https://example.org"
        elif invalid == "null-origin":
            headers["Origin"] = "null"
        else:
            headers["Sec-Fetch-Site"] = invalid
        response = client.get(path, headers=headers)
        assert response.status_code == 403
        assert response.text == "LearnGraph Desktop"
        assert values["learngraph.access_token"] not in response.text


@pytest.mark.parametrize("kind", ["missing", "unknown", "expired", "revoked"])
def test_missing_stale_or_revoked_bearer_only_works_inside_cookie_boundary(desktop, kind):
    with TestClient(desktop.boundary, base_url=ORIGIN) as client:
        values = launch(desktop, client)
        token = "not-a-session"
        if kind in {"expired", "revoked"}:
            with desktop.sessions() as db:
                token, _ = legacy_session(db, kind=kind)
        headers = {} if kind == "missing" else {"Authorization": f"Bearer {token}"}
        for method in ("GET", "POST", "PATCH", "DELETE"):
            response = client.request(method, "/api/v1/protected", headers=headers)
            assert response.status_code == 200, response.text
            assert response.json() == {
                "id": "bootstrap-admin", "session_id": values["learngraph.session_id"],
            }
        me = client.get("/api/v1/auth/me", headers=headers)
        assert me.status_code == 200, me.text
        assert me.json()["id"] == "bootstrap-admin" and me.json()["is_system_admin"]
        assert not me.json()["must_change_password"]
        with TestClient(desktop.app, base_url=ORIGIN) as plain:
            # A native login registration and even its real cookie/token are not proof.
            plain.cookies.update(client.cookies)
            assert plain.get("/api/v1/auth/me", headers=headers).status_code == 401
            assert plain.get("/api/v1/auth/me", headers={
                "Authorization": f"Bearer {values['learngraph.access_token']}",
            }).status_code == 401
        client.cookies.clear()
        assert client.get("/api/v1/auth/me", headers=headers).status_code == 403


def test_identity_context_is_reset_in_the_same_task_after_success_and_failure(desktop):
    async def exercise():
        async with (
            httpx.AsyncClient(transport=httpx.ASGITransport(app=desktop.boundary, raise_app_exceptions=False),
                              base_url=ORIGIN) as native,
            httpx.AsyncClient(transport=httpx.ASGITransport(app=desktop.app), base_url=ORIGIN) as plain,
        ):
            assert (await plain.get("/api/v1/auth/me")).status_code == 401
            assert (await native.get(desktop.launch_path)).status_code == 200
            assert (await native.get("/api/v1/auth/me")).status_code == 200
            assert (await plain.get("/api/v1/auth/me")).status_code == 401
            assert (await native.get("/api/v1/explode")).status_code == 500
            assert (await plain.get("/api/v1/auth/me")).status_code == 401
            assert (await native.get("/api/v1/auth/me")).status_code == 200
    asyncio.run(exercise())


@pytest.mark.parametrize("kind", ["missing", "unknown", "expired", "revoked"])
def test_web_profile_never_uses_cookie_scoped_native_identity(desktop, kind):
    with TestClient(desktop.boundary, base_url=ORIGIN) as client:
        launch(desktop, client)
        token = "not-a-session"
        if kind in {"expired", "revoked"}:
            with desktop.sessions() as db:
                token, _ = legacy_session(db, kind=kind)
        desktop.settings.deployment_profile = "self_hosted_team"
        headers = {} if kind == "missing" else {"Authorization": f"Bearer {token}"}
        assert client.get("/api/v1/auth/me", headers=headers).status_code == 401
        with desktop.sessions() as db:
            token, session_id = legacy_session(db, kind="active")
        assert client.get("/api/v1/auth/me", headers={
            "Authorization": f"Bearer {token}",
        }).status_code == 401
        # The plain Web app still uses its real AuthSession. The desktop host
        # canonicalizes bearer transport and must not grant a Web identity.
        with TestClient(desktop.app, base_url=ORIGIN) as web:
            assert web.get("/api/v1/auth/me", headers=headers).status_code == 401
            response = web.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
        assert response.status_code == 200, response.text
        assert response.json()["session_id"] == session_id


@pytest.mark.parametrize("invalid", ["unregistered", "old-process", "unsupported-runtime"])
def test_native_identity_requires_the_registered_supported_host(desktop, monkeypatch, invalid):
    with TestClient(desktop.boundary, base_url=ORIGIN) as client:
        launch(desktop, client)
        if invalid == "unsupported-runtime":
            monkeypatch.setattr(desktop_platform, "runtime", lambda: None)
        else:
            login = desktop_shell._login
            monkeypatch.setattr(desktop_shell, "_login", None if invalid == "unregistered"
                                else ("different-process-session", login[1]))
        assert client.get("/api/v1/auth/me").status_code == 401


def test_old_process_cookie_is_rejected_even_with_current_bearer(desktop):
    with TestClient(desktop.boundary, base_url=ORIGIN) as old:
        old_values = launch(desktop, old)
        old_cookie = old.cookies.get(desktop.host.COOKIE)
    restarted = desktop.host.DesktopBoundary(
        desktop.app, authority=AUTHORITY, ticket="next-launch", make_session=desktop.host.session_values,
    )
    with TestClient(restarted, base_url=ORIGIN) as client:
        response = client.get("/__desktop/start/next-launch")
        current = injected_values(response.text)
        assert client.cookies.get(desktop.host.COOKIE) != old_cookie
        assert client.get("/api/v1/auth/me", headers={
            "Authorization": f"Bearer {old_values['learngraph.access_token']}",
        }).status_code == 200
        for path in ("/api/v1/auth/me", "/__desktop/session"):
            assert client.get(path, headers={
                "Cookie": f"{desktop.host.COOKIE}={old_cookie}",
                "Authorization": f"Bearer {current['learngraph.access_token']}",
            }).status_code == 403


def test_account_and_workspace_selection_routes_are_blocked_but_profile_is_kept(desktop):
    blocked = [
        ("POST", "/auth/login"), ("POST", "/auth/logout"),
        ("POST", "/auth/register"), ("POST", "/auth/demo-login"),
        ("POST", "/auth/change-password"), ("GET", "/auth/sessions"),
        ("DELETE", "/auth/sessions/old-session"), ("POST", "/auth/delete-account"),
        ("GET", "/auth/account/deletion-impact"),
        ("GET", "/users"), ("POST", "/users"), ("PATCH", "/users/bootstrap-admin/status"),
        ("GET", "/organizations"), ("POST", "/organizations"),
        ("GET", "/organizations/org/memberships"),
        ("GET", "/acl"), ("POST", "/acl"), ("DELETE", "/acl/grant"),
        ("POST", "/workspaces/admin-workspace/select"),
        ("POST", "/workspaces/other-workspace/select"),
    ]
    with TestClient(desktop.boundary, base_url=ORIGIN) as client:
        values = launch(desktop, client)
        for method, path in blocked:
            response = client.request(method, f"/api/v1{path}")
            assert response.status_code == 404, (method, path, response.text)
            assert response.text == "LearnGraph Desktop", (method, path, response.text)
        response = client.patch("/api/v1/auth/profile", json={"display_name": DISPLAY_NAME})
        assert response.status_code == 200, response.text
        assert response.json()["display_name"] == DISPLAY_NAME
        assert client.post("/api/v1/auth/profile/avatar/default").status_code == 200
        assert client.get("/api/v1/auth/me").json()["display_name"] == DISPLAY_NAME
        # Session recovery is a fixed startup snapshot, not a new Web login.
        assert client.get("/__desktop/session").json() == values


@pytest.mark.parametrize("authorization", [None, "Bearer stale-token", "Basic invalid", "Bearer"])
@pytest.mark.parametrize("workspace_id", [None, "admin-workspace"])
def test_native_cookie_supplies_canonical_transport_and_workspace_headers(desktop, authorization, workspace_id):
    with TestClient(desktop.boundary, base_url=ORIGIN) as client:
        values = launch(desktop, client)
        headers = {}
        if authorization is not None:
            headers["Authorization"] = authorization
        if workspace_id is not None:
            headers["X-Workspace-ID"] = workspace_id
        response = client.get("/api/v1/transport", headers=headers)
        assert response.status_code == 200, response.text
        assert response.json() == {
            "id": "bootstrap-admin", "session_id": values["learngraph.session_id"],
            "workspace_id": "admin-workspace", "workspace_header": "admin-workspace",
            "authorization": f"Bearer {values['learngraph.access_token']}",
            "credentials": values["learngraph.access_token"],
        }
    with desktop.sessions() as db:
        assert db.scalars(select(AuthSession)).all() == []


@pytest.mark.parametrize("path", [
    "/api/v1/auth/me", "/__desktop/session", "/api/v1/workspaces", "/api/v1/transport",
])
@pytest.mark.parametrize("foreign_workspace", ["another-workspace", ""])
def test_workspace_header_cannot_select_another_workspace(desktop, path, foreign_workspace):
    with TestClient(desktop.boundary, base_url=ORIGIN) as client:
        launch(desktop, client)
        if path == "/api/v1/workspaces":
            with desktop.sessions() as db:
                Membership.__table__.create(db.get_bind(), checkfirst=True)
        assert client.get(path, headers={"X-Workspace-ID": "admin-workspace"}).status_code == 200
        response = client.get(path, headers={"X-Workspace-ID": foreign_workspace})
        assert response.status_code == 403, response.text
        assert response.text == "LearnGraph Desktop"


def test_workspace_list_contains_only_the_fixed_native_workspace(desktop):
    with TestClient(desktop.boundary, base_url=ORIGIN) as client:
        launch(desktop, client)
        with desktop.sessions() as db:
            Membership.__table__.create(db.get_bind(), checkfirst=True)
            db.add(Workspace(
                id="another-owned-workspace", tenant_id="local-tenant",
                owner_user_id="bootstrap-admin", name="A previous owner workspace",
            ))
            db.commit()
        response = client.get("/api/v1/workspaces")
        assert response.status_code == 200, response.text
        assert [workspace["id"] for workspace in response.json()] == ["admin-workspace"]


@pytest.mark.parametrize("profile", ["personal_desktop", "self_hosted_team"])
def test_plain_web_workspace_list_preserves_all_accessible_workspaces(desktop, profile):
    with TestClient(desktop.boundary, base_url=ORIGIN) as native:
        launch(desktop, native)
    with desktop.sessions() as db:
        Membership.__table__.create(db.get_bind(), checkfirst=True)
        db.add(Workspace(
            id="another-owned-workspace", tenant_id="local-tenant",
            owner_user_id="bootstrap-admin", name="A previous owner workspace",
        ))
        token, _ = legacy_session(db, kind="active")
    desktop.settings.deployment_profile = profile
    with TestClient(desktop.app, base_url=ORIGIN) as web:
        response = web.get("/api/v1/workspaces", headers={"Authorization": f"Bearer {token}"})
        assert response.status_code == 200, response.text
        assert {workspace["id"] for workspace in response.json()} == {
            "admin-workspace", "another-owned-workspace",
        }


def test_html_injects_marker_and_escaped_startup_values_on_launch_and_reload(desktop):
    with desktop.sessions() as db:
        desktop_identity.ensure_desktop_owner(db, desktop.settings).display_name = DISPLAY_NAME
        db.commit()
    with TestClient(desktop.boundary, base_url=ORIGIN) as client:
        first = client.get(desktop.launch_path)
        assert first.status_code == 200
        values = injected_values(first.text)
        for path in (None, "/", "/", "/index.html", "/chat/session/deep?reload=1"):
            response = first if path is None else client.get(path)
            assert response.status_code == 200, response.text
            assert response.headers["cache-control"] == "no-store"
            assert "window.__LEARNGRAPH_DESKTOP__=true" in response.text
            assert "sessionStorage.setItem(k,v)" in response.text
            assert injected_values(response.text) == values
            assert values["learngraph.display_name"] == DISPLAY_NAME
            payload = re.search(r"Object.entries\((\{.*?\})\)", response.text).group(1)
            assert "<" not in payload and r"\u003c" in payload
            assert DISPLAY_NAME not in response.text
        assert len(desktop.issued) == 1


@pytest.mark.parametrize("existing_profile", [False, True])
def test_session_values_never_creates_auth_rows_and_preserves_existing_profile(desktop, existing_profile):
    original = None
    if existing_profile:
        with desktop.sessions() as db:
            user = desktop_identity.ensure_desktop_owner(db, desktop.settings)
            user.username = user.username_normalized = "renamed-owner"
            user.display_name = DISPLAY_NAME
            user.avatar_url = "https://example.org/saved-avatar.png"
            user.email = user.email_normalized = "owner@example.org"
            db.get(Workspace, "admin-workspace").name = "My saved desktop"
            db.commit()
            original = (user.username, user.display_name, user.password_hash, user.avatar_url, user.email)
            for kind in ("active", "expired", "revoked"):
                legacy_session(db, kind=kind)
            # Startup deletes only the desktop owner's old Web sessions.
            db.add(User(
                id="unrelated-user", tenant_id="local-tenant", username="another-user",
                username_normalized="another-user", password_hash="unused", status="active",
            ))
            legacy_session(db, kind="active", user_id="unrelated-user")

    first = desktop.host.session_values()
    second = desktop.host.session_values()
    assert first["learngraph.session_id"] != second["learngraph.session_id"]
    assert first["learngraph.access_token"] != second["learngraph.access_token"]
    assert second["learngraph.must_change_password"] == "false"
    assert desktop_shell.is_registered_owner("bootstrap-admin", second["learngraph.session_id"])
    with desktop.sessions() as db:
        rows = db.scalars(select(AuthSession)).all()
        assert [row.user_id for row in rows] == (["unrelated-user"] if existing_profile else [])
        user = db.get(User, "bootstrap-admin")
        assert user.is_system_admin and user.status == "active" and not user.must_change_password
        assert len(db.scalars(select(User)).all()) == (2 if existing_profile else 1)
        if existing_profile:
            assert (user.username, user.display_name, user.password_hash, user.avatar_url, user.email) == original
            assert db.get(Workspace, "admin-workspace").name == "My saved desktop"
            assert second["learngraph.username"] == "renamed-owner"
            assert second["learngraph.display_name"] == DISPLAY_NAME
