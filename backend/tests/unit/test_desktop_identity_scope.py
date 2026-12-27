"""Trusted native identity is independent of revocable web bearer sessions."""
from __future__ import annotations

import asyncio
from datetime import timedelta
from types import SimpleNamespace as NS

from fastapi import Depends, FastAPI
from fastapi.security import HTTPAuthorizationCredentials
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.api import deps
from app.core.database import Base
from app.core.errors import AppError
from app.core.security import hash_session_token
from app.domain.models import AuthSession, Tenant, User, Workspace, utc_now
from app.services import desktop_platform, desktop_shell
from app.services.desktop_identity import desktop_identity_scope


def credentials(token: str | None, scheme: str = "Bearer"):
    return None if token is None else HTTPAuthorizationCredentials(scheme=scheme, credentials=token)


@pytest.fixture
def native(tmp_path, monkeypatch):
    settings = NS(deployment_profile="personal_desktop")
    monkeypatch.setattr(deps, "get_settings", lambda: settings)
    monkeypatch.setattr(desktop_platform, "runtime", lambda: desktop_platform.WINDOWS)
    monkeypatch.setattr(desktop_shell, "_login", None)
    desktop_shell.register_login("native-session", tmp_path)
    engine = create_engine(f"sqlite:///{(tmp_path / 'native.db').as_posix()}")
    with engine.begin() as schema_connection:
        # Batch fixture DDL; application operations keep their normal durability.
        schema_connection.exec_driver_sql("BEGIN")
        Base.metadata.create_all(schema_connection, tables=[model.__table__ for model in (Tenant, User, Workspace, AuthSession)])
    with Session(engine, expire_on_commit=False) as db:
        db.add(Tenant(id="local-tenant", name="Local", status="active"))
        owner = User(
            id="bootstrap-admin", tenant_id="local-tenant", username="desktop-owner",
            username_normalized="desktop-owner", display_name="Persisted owner",
            password_hash="unused", status="active", is_system_admin=True,
            must_change_password=True,
        )
        foreign = User(
            id="foreign-user", tenant_id="local-tenant", username="foreign",
            username_normalized="foreign", display_name="Foreign user",
            password_hash="unused", status="active",
        )
        workspace = Workspace(
            id="admin-workspace", tenant_id=owner.tenant_id, owner_user_id=owner.id,
            workspace_kind="personal", name="Desktop",
        )
        foreign_session = AuthSession(
            id="foreign-session", user_id=foreign.id, tenant_id=foreign.tenant_id,
            token_hash=hash_session_token("foreign-token"), expires_at=utc_now() + timedelta(days=1),
        )
        db.add_all([owner, foreign, workspace, foreign_session])
        db.commit()
        yield NS(
            db=db, engine=engine, settings=settings, owner=owner, foreign=foreign,
            workspace=workspace, values={
                "learngraph.user_id": owner.id, "learngraph.session_id": "native-session",
            },
        )
    engine.dispose()


def web_session(native, state="valid"):
    session = AuthSession(
        id="native-session", user_id=native.owner.id, tenant_id=native.owner.tenant_id,
        token_hash=hash_session_token("owner-token"),
        expires_at=utc_now() + timedelta(days=-1 if state == "expired" else 1),
        revoked_at=utc_now() if state == "revoked" else None,
        last_seen_at=utc_now() - timedelta(hours=1),
    )
    if state != "missing":
        native.db.add(session)
        native.db.commit()
        if state == "deleted":
            native.db.delete(session)
            native.db.commit()
    return session


def assert_unauthorized(native, creds, code=None):
    with pytest.raises(AppError) as caught:
        deps.authenticate_principal(creds, native.db, update_last_seen=False)
    assert caught.value.status_code == 401
    if code is not None:
        assert caught.value.code == code


@pytest.mark.parametrize("state", ["expired", "revoked", "deleted", "missing"])
@pytest.mark.parametrize("token", [None, "owner-token", "unknown-token", "foreign-token"])
@pytest.mark.parametrize("update_last_seen", [True, False])
def test_native_owner_ignores_bearer_and_web_session_only_inside_scope(native, state, token, update_last_seen):
    web_session(native, state)
    creds = credentials(token)
    with desktop_identity_scope(native.values):
        principal = deps.authenticate_principal(creds, native.db, update_last_seen=update_last_seen)
        assert principal.user_id == "bootstrap-admin"
        assert principal.session_id == "native-session"
        assert principal.username == native.owner.username
        assert principal.display_name == "Persisted owner"
        assert principal.tenant_id == native.owner.tenant_id
        assert principal.is_system_admin and not principal.must_change_password
    if token == "foreign-token":
        assert deps.authenticate_principal(creds, native.db).user_id == "foreign-user"
    else:
        assert_unauthorized(native, creds, "unauthorized" if token is None else "session_invalid")


@pytest.mark.parametrize("profile", ["personal_desktop", "self_hosted_team", "cloud_saas"])
@pytest.mark.parametrize("state", ["expired", "revoked", "deleted", "missing"])
def test_unscoped_bearer_session_validation_is_unchanged(native, profile, state):
    native.settings.deployment_profile = profile
    web_session(native, state)
    assert_unauthorized(native, credentials("owner-token"), "session_invalid")
    assert_unauthorized(native, None, "unauthorized")
    assert deps.authenticate_principal(credentials("foreign-token"), native.db).user_id == "foreign-user"


@pytest.mark.parametrize("profile", ["self_hosted_team", "cloud_saas"])
def test_runtime_profile_guard_applies_even_with_a_trusted_context(native, profile):
    with desktop_identity_scope(native.values):
        assert deps.authenticate_principal(None, native.db).user_id == "bootstrap-admin"
        native.settings.deployment_profile = profile
        assert_unauthorized(native, None, "unauthorized")
        assert deps.authenticate_principal(credentials("foreign-token"), native.db).user_id == "foreign-user"
        native.settings.deployment_profile = "personal_desktop"
        assert deps.authenticate_principal(None, native.db).user_id == "bootstrap-admin"


def test_settings_failure_is_not_hidden_by_context_or_a_valid_bearer(native, monkeypatch):
    def invalid_settings():
        raise ValueError("invalid deployment profile")
    monkeypatch.setattr(deps, "get_settings", invalid_settings)
    with desktop_identity_scope(native.values):
        with pytest.raises(ValueError, match="invalid deployment profile"):
            deps.authenticate_principal(credentials("foreign-token"), native.db)


def test_replacing_host_registration_invalidates_the_old_native_scope(native, monkeypatch):
    with desktop_identity_scope(native.values):
        assert deps.authenticate_principal(None, native.db).user_id == "bootstrap-admin"
        monkeypatch.setattr(desktop_shell, "_login", ("replacement-session", desktop_shell._login[1]))
        assert_unauthorized(native, credentials("foreign-token"), "session_invalid")
    assert deps.authenticate_principal(credentials("foreign-token"), native.db).user_id == "foreign-user"


@pytest.mark.parametrize("mode", [
    "foreign_owner", "unknown_owner", "missing_owner", "missing_session",
    "wrong_session", "foreign_session", "disabled_owner", "deleted_owner",
    "demoted_owner", "missing_workspace", "foreign_workspace",
    "foreign_workspace_tenant", "unregistered_host", "unsupported_platform",
])
def test_invalid_native_identity_fails_closed_without_bearer_fallback(native, monkeypatch, mode):
    values = dict(native.values)
    if mode in {"foreign_owner", "unknown_owner"}:
        values["learngraph.user_id"] = "foreign-user" if mode == "foreign_owner" else "unknown"
    elif mode in {"missing_owner", "missing_session"}:
        values.pop("learngraph.user_id" if mode == "missing_owner" else "learngraph.session_id")
    elif mode in {"wrong_session", "foreign_session"}:
        values["learngraph.session_id"] = "wrong" if mode == "wrong_session" else "foreign-session"
    elif mode == "disabled_owner":
        native.owner.status = "disabled"
    elif mode == "deleted_owner":
        native.db.delete(native.owner)
    elif mode == "demoted_owner":
        native.owner.is_system_admin = False
    elif mode == "missing_workspace":
        native.db.delete(native.workspace)
    elif mode == "foreign_workspace":
        native.workspace.owner_user_id = native.foreign.id
    elif mode == "foreign_workspace_tenant":
        native.workspace.tenant_id = "foreign-tenant"
    elif mode == "unregistered_host":
        monkeypatch.setattr(desktop_shell, "_login", None)
    elif mode == "unsupported_platform":
        monkeypatch.setattr(desktop_platform, "runtime", lambda: None)
    native.db.commit()
    with desktop_identity_scope(values):
        assert_unauthorized(native, credentials("foreign-token"))
    assert deps.authenticate_principal(credentials("foreign-token"), native.db).user_id == "foreign-user"


def test_scope_snapshots_values_and_restores_outer_scope_after_exception(native):
    values = dict(native.values)
    with desktop_identity_scope(values):
        values["learngraph.user_id"] = "foreign-user"
        assert deps.authenticate_principal(None, native.db).user_id == "bootstrap-admin"
        with pytest.raises(RuntimeError, match="downstream"):
            with desktop_identity_scope(values):
                assert_unauthorized(native, None)
                raise RuntimeError("downstream")
        assert deps.authenticate_principal(None, native.db).user_id == "bootstrap-admin"
    assert_unauthorized(native, None, "unauthorized")


def test_async_requests_are_isolated_and_cancellation_resets_context(native):
    async def run():
        async def scoped():
            with desktop_identity_scope(native.values):
                await asyncio.sleep(0)
                assert deps.authenticate_principal(None, native.db).user_id == "bootstrap-admin"
        async def unscoped():
            await asyncio.sleep(0)
            assert_unauthorized(native, None, "unauthorized")
        await asyncio.gather(scoped(), unscoped())
        with pytest.raises(asyncio.CancelledError):
            with desktop_identity_scope(native.values):
                raise asyncio.CancelledError()
        assert_unauthorized(native, None, "unauthorized")
    asyncio.run(run())


def test_owner_is_reloaded_from_persistence_without_creating_sessions(native):
    with desktop_identity_scope(native.values):
        with Session(native.engine) as writer:
            owner = writer.get(User, "bootstrap-admin")
            owner.username = "updated-owner"
            owner.display_name = "Updated owner"
            writer.commit()
        principal = deps.authenticate_principal(None, native.db)
        assert principal.username == "updated-owner" and principal.display_name == "Updated owner"
        with Session(native.engine) as writer:
            owner = writer.get(User, "bootstrap-admin")
            owner.status = "disabled"
            writer.commit()
        assert_unauthorized(native, None, "identity_inactive")
    assert native.db.get(AuthSession, "native-session") is None
    assert [user.id for user in native.db.scalars(select(User))] == ["bootstrap-admin", "foreign-user"]


@pytest.mark.parametrize('platform', [desktop_platform.WINDOWS, desktop_platform.MACOS])
def test_trusted_scope_resolves_owner_without_token_on_each_native_platform(native, monkeypatch, platform):
    monkeypatch.setattr(desktop_platform, 'runtime', lambda: platform)
    web_session(native, 'expired')
    with desktop_identity_scope(native.values):
        principal = deps.authenticate_principal(None, native.db, update_last_seen=False)
        assert principal.user_id == 'bootstrap-admin' and principal.session_id == 'native-session'
        assert principal.is_system_admin and not principal.must_change_password
    assert_unauthorized(native, None, 'unauthorized')


def test_native_auth_does_not_touch_legacy_session_telemetry(native):
    session = web_session(native)
    last_seen = session.last_seen_at
    with desktop_identity_scope(native.values):
        deps.authenticate_principal(credentials("owner-token"), native.db)
    native.db.refresh(session)
    assert session.last_seen_at.replace(tzinfo=None) == last_seen.replace(tzinfo=None)
    assert deps.authenticate_principal(credentials("owner-token"), native.db).must_change_password
    native.db.refresh(session)
    assert session.last_seen_at.replace(tzinfo=None) > last_seen.replace(tzinfo=None)


@pytest.mark.parametrize("platform", [desktop_platform.WINDOWS, desktop_platform.MACOS])
@pytest.mark.parametrize("state", ["missing", "expired", "revoked", "deleted"])
def test_registered_native_shell_works_without_request_scope_or_live_web_session(native, monkeypatch, platform, state):
    monkeypatch.setattr(desktop_platform, "runtime", lambda: platform)
    web_session(native, state)
    with desktop_identity_scope(native.values):
        principal = deps.authenticate_principal(None, native.db)
    assert_unauthorized(native, None, "unauthorized")
    runtime = NS(
        settings=native.settings, workspace_id="admin-workspace", actor_id=principal.user_id,
        extensions=NS(principal=principal, db=native.db),
    )
    assert desktop_shell.enabled(runtime)


@pytest.mark.parametrize("mode", [
    "foreign_actor", "foreign_workspace", "foreign_session", "missing_principal",
    "unregistered_host", "unsupported_platform", "team_profile", "cloud_profile",
])
def test_shell_native_boundaries_are_preserved(native, monkeypatch, mode):
    runtime = NS(
        settings=native.settings, workspace_id="admin-workspace", actor_id="bootstrap-admin",
        extensions=NS(principal=NS(session_id="native-session"), db=native.db),
    )
    if mode == "foreign_actor":
        runtime.actor_id = "foreign-user"
    elif mode == "foreign_workspace":
        runtime.workspace_id = "foreign-workspace"
    elif mode == "foreign_session":
        runtime.extensions.principal.session_id = "foreign-session"
    elif mode == "missing_principal":
        runtime.extensions.principal = None
    elif mode == "unregistered_host":
        monkeypatch.setattr(desktop_shell, "_login", None)
    elif mode == "unsupported_platform":
        monkeypatch.setattr(desktop_platform, "runtime", lambda: None)
    else:
        native.settings.deployment_profile = "self_hosted_team" if mode == "team_profile" else "cloud_saas"
    assert not desktop_shell.enabled(runtime)


@pytest.mark.parametrize("authorization", [None, "Bearer foreign-token", "Bearer unknown-token"])
def test_scope_reaches_fastapi_sync_dependencies_and_direct_async_callers(native, authorization):
    app = FastAPI()
    app.dependency_overrides[deps.get_db] = lambda: native.db

    @app.middleware("http")
    async def host_boundary(request, call_next):
        with desktop_identity_scope(native.values):
            return await call_next(request)

    @app.get("/dependency")
    def dependency(principal=Depends(deps.current_principal)):
        return {"user_id": principal.user_id, "must_change_password": principal.must_change_password}

    @app.get("/direct")
    async def direct():
        principal = deps.authenticate_principal(credentials("unknown-token"), native.db, update_last_seen=False)
        return {"user_id": principal.user_id, "must_change_password": principal.must_change_password}

    headers = {} if authorization is None else {"Authorization": authorization}
    with TestClient(app) as client:
        for path in ("/dependency", "/direct"):
            response = client.get(path, headers=headers)
            assert response.status_code == 200, response.text
            assert response.json() == {"user_id": "bootstrap-admin", "must_change_password": False}
    assert_unauthorized(native, None, "unauthorized")
