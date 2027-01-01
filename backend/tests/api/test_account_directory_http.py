"""Site-wide account administration stays separate from workspace authorization."""
from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import select

from app.core.admin_setup import LOCAL_TENANT_ID
from app.core.database import SessionLocal
from app.domain.models import AuthSession, FileRecord, SecurityEvent, Tenant, User, Workspace, utc_now


@pytest.fixture()
def directory_admin(client, register_user, auth_headers):
    token, _, name, password = register_user("directory-admin")
    with SessionLocal() as db:
        admin = db.scalars(select(User).where(User.username == name)).one()
        admin.is_system_admin = True
        admin_id = admin.id
        db.commit()
    return auth_headers(token), admin_id, password


def test_global_admin_sees_and_bans_legacy_account(client, directory_admin, register_user, auth_headers):
    headers, admin_id, _ = directory_admin
    token, workspace, name, password = register_user("legacy-hank")
    me = client.get("/api/v1/auth/me", headers=auth_headers(token)).json()
    assert me["tenant_id"] == LOCAL_TENANT_ID
    target = me["id"]
    tenant = str(uuid4())
    with SessionLocal() as db:
        db.add(Tenant(id=tenant, name="Pre-upgrade account"))
        db.get(User, target).tenant_id = tenant
        db.get(Workspace, workspace).tenant_id = tenant
        db.get(AuthSession, me["session_id"]).tenant_id = tenant
        for state in ("active", "deleted"):
            db.add(FileRecord(workspace_id=workspace, original_name="private-name", object_key=str(uuid4()),
                              sha256="a" * 64, size_bytes=132, lifecycle_status=state))
        db.commit()
    login = {"username": name, "password": password}
    second = client.post("/api/v1/auth/login", json=login).json()["access_token"]
    url = f"/api/v1/users/{target}"
    rows = client.get("/api/v1/users", headers=headers).json()
    assert rows[0]["id"] == target and rows[0]["tenant_id"] == tenant
    assert admin_id in {row["id"] for row in rows}
    assert "password_hash" not in rows[0] and rows[0]["created_at"].endswith("Z")
    detail = client.get(url, headers=headers).json()
    assert detail["file_count"] == 1 and detail["file_bytes"] == 132
    assert detail["active_session_count"] == 2 and detail["last_login_at"].endswith("Z")
    assert not {"password_hash", "session_id", "token_hash", "ip_address"}.intersection(detail)
    assert "private-name" not in str(detail)
    assert client.post(f"/api/v1/workspaces/{workspace}/select", headers=headers).status_code == 403
    assert client.post("/api/v1/users", headers=headers, json={**login, "display_name": "Duplicate"}).status_code == 409
    assert client.patch(url + "/status", headers=headers, json={"status": "disabled"}).json()["status"] == "disabled"
    assert client.post("/api/v1/auth/login", json=login).status_code == 401
    assert client.get(url, headers=headers).json()["active_session_count"] == 0
    assert client.patch(url + "/admin", headers=headers, json={"is_system_admin": True}).status_code == 409
    for old_token in (token, second):
        assert client.get("/api/v1/auth/me", headers=auth_headers(old_token)).status_code == 401
    assert client.patch(url + "/status", headers=headers, json={"status": "active"}).json()["status"] == "active"
    for old_token in (token, second):
        assert client.get("/api/v1/auth/me", headers=auth_headers(old_token)).status_code == 401
    assert client.post("/api/v1/auth/login", json=login).json()["default_workspace_id"] == workspace
    with SessionLocal() as db:
        events = db.scalars(select(SecurityEvent).where(SecurityEvent.user_id == target,
                                                       SecurityEvent.event_type.like("identity.%"))).all()
        assert {e.event_type for e in events} == {"identity.user_disabled", "identity.user_enabled"}
        assert all(e.tenant_id == tenant and e.details["actor_id"] == admin_id for e in events)


def test_directory_access_and_role_changes(client, directory_admin, register_user, auth_headers):
    admin, admin_id, admin_password = directory_admin
    token, personal, name, password = register_user("admin-candidate")
    member = auth_headers(token)
    target = client.get("/api/v1/auth/me", headers=member).json()["id"]
    url = f"/api/v1/users/{target}"
    assert client.get("/api/v1/users", headers=member).status_code == 403
    assert client.get(url, headers=member).status_code == 403
    assert client.post("/api/v1/users", headers=member, json={
        "username": name, "password": password, "display_name": name, "is_system_admin": True,
    }).status_code == 403
    assert client.patch(url + "/status", headers=member, json={"status": "disabled"}).status_code == 403
    assert client.patch(url + "/admin", headers=member, json={"is_system_admin": True}).status_code == 403
    assert client.post(f"/api/v1/workspaces/{personal}/select", headers=admin).status_code == 403
    assert client.patch(f"/api/v1/users/{admin_id}/status", headers=admin, json={"status": "disabled"}).status_code == 409
    assert client.patch(f"/api/v1/users/{admin_id}/admin", headers=admin, json={"is_system_admin": False}).status_code == 409
    assert client.patch("/api/v1/users/demo-user/admin", headers=admin, json={"is_system_admin": True}).status_code == 409
    assert client.patch(url + "/admin", headers=admin, json={"is_system_admin": True}).json()["is_system_admin"]
    assert client.get("/api/v1/auth/me", headers=member).status_code == 401
    login = {"username": name, "password": password}
    promoted = auth_headers(client.post("/api/v1/auth/login", json=login).json()["access_token"])
    assert client.get("/api/v1/users", headers=promoted).status_code == 200
    assert not client.patch(url + "/admin", headers=admin, json={"is_system_admin": False}).json()["is_system_admin"]
    assert client.get("/api/v1/users", headers=promoted).status_code == 401
    assert client.post("/api/v1/auth/delete-account", headers=auth_headers(
        client.post("/api/v1/auth/login", json=login).json()["access_token"]
    ), json={"current_password": password, "confirmation": name}).status_code == 200
    assert client.get(url, headers=admin).json()["status"] == "deleted"
    assert client.patch(url + "/status", headers=admin, json={"status": "active"}).status_code == 409
    assert client.patch(url + "/admin", headers=admin, json={"is_system_admin": True}).status_code == 409
    assert client.post(url + "/reset-password", headers=admin, json={
        "current_password": admin_password, "new_password": "TestTempXYZ1",
    }).status_code == 409
    assert client.post(url + "/revoke-sessions", headers=admin).status_code == 409


def test_one_login_namespace_and_no_organization_api(client, directory_admin, auth_headers):
    headers, _, _ = directory_admin
    username = f"created-{uuid4().hex}"
    payload = {"username": username, "email": f"{username}@example.test", "display_name": "Test", "password": "TestUser123"}
    created = client.post("/api/v1/users", headers=headers, json=payload)
    assert created.status_code == 201, created.text
    assert created.json()["tenant_id"] == LOCAL_TENANT_ID
    login = client.post("/api/v1/auth/login", json={"username": payload["email"], "password": payload["password"]}).json()
    personal = client.get("/api/v1/workspaces", headers=auth_headers(login["access_token"])).json()
    assert len(personal) == 1 and personal[0]["workspace_kind"] == "personal"
    for route in ("users", "auth/register"):
        for field, value in (("username", payload["email"].upper()), ("email", username.upper())):
            request = {"username": f"new-{uuid4().hex}", "display_name": "New", "password": payload["password"], field: value}
            assert client.post(f"/api/v1/{route}", headers=headers, json=request).status_code == 409
    assert client.post("/api/v1/organizations", headers=headers, json={"name": "Other"}).status_code == 404
    assert client.get("/api/v1/organizations", headers=headers).status_code == 404


def test_reset_legacy_admin_requires_a_new_password_before_any_access(client, directory_admin, register_user, auth_headers):
    admin, actor_id, actor_password = directory_admin
    token, workspace, name, old_password = register_user("reset-legacy")
    me = client.get("/api/v1/auth/me", headers=auth_headers(token)).json()
    target, tenant = me["id"], str(uuid4())
    url = f"/api/v1/users/{target}"
    with SessionLocal() as db:
        db.add(Tenant(id=tenant, name="Historic"))
        user = db.get(User, target)
        user.tenant_id, user.is_system_admin = tenant, True
        db.get(Workspace, workspace).tenant_id = tenant
        db.get(AuthSession, me["session_id"]).tenant_id = tenant
        changed_at = user.password_changed_at
        db.commit()

    def login(password):
        return client.post("/api/v1/auth/login", json={"username": name, "password": password})

    second = login(old_password).json()["access_token"]
    with SessionLocal() as db:
        user = db.get(User, target)
        user.failed_login_count = 3
        user.locked_until = utc_now() + timedelta(minutes=15)
        db.commit()
    temporary, permanent = "TemporaryTest123", "ReplacementTest123"
    reset = client.post(url + "/reset-password", headers=admin, json={
        "current_password": actor_password, "new_password": temporary,
    })
    assert reset.status_code == 200, reset.text
    assert reset.json()["must_change_password"] and reset.json()["is_system_admin"]
    assert not any(secret in reset.text for secret in (temporary, actor_password, "password_hash"))
    with SessionLocal() as db:
        user = db.get(User, target)
        assert user.locked_until is None and user.failed_login_count == 0
        assert user.password_changed_at > changed_at and user.password_hash != temporary
        event = db.scalars(select(SecurityEvent).where(
            SecurityEvent.user_id == target, SecurityEvent.event_type == "identity.password_reset",
        )).one()
        assert event.tenant_id == tenant and event.outcome == "success"
        assert event.details == {"actor_id": actor_id, "revoked_session_count": 2, "must_change_password": True}
    for stale in (token, second):
        assert client.get("/api/v1/auth/me", headers=auth_headers(stale)).status_code == 401
    assert login(old_password).status_code == 401
    limited = login(temporary).json()
    assert limited["must_change_password"] and limited["default_workspace_id"] == workspace
    headers = auth_headers(limited["access_token"], workspace)
    assert client.get("/api/v1/auth/me", headers=headers).json()["must_change_password"]
    for method, route in (("GET", "users"), ("GET", "workspaces"), ("GET", "dashboard"), ("GET", "auth/sessions"),
                          ("POST", f"workspaces/{workspace}/select"), ("PATCH", "auth/profile"),
                          ("POST", f"users/{actor_id}/revoke-sessions"), ("POST", "auth/delete-account")):
        blocked = client.request(method, f"/api/v1/{route}", headers=headers)
        assert blocked.status_code == 403 and blocked.json()["error"]["code"] == "password_change_required", route
    other = auth_headers(login(temporary).json()["access_token"])
    assert client.post("/api/v1/auth/logout", headers=other).status_code == 200
    other = auth_headers(login(temporary).json()["access_token"])
    for password, expected in ((temporary, 422), (permanent, 200)):
        changed = client.post("/api/v1/auth/change-password", headers=headers, json={
            "current_password": temporary, "new_password": password,
        })
        assert changed.status_code == expected
    assert client.get("/api/v1/auth/me", headers=other).status_code == 401
    assert not client.get(url, headers=admin).json()["must_change_password"]
    assert client.get("/api/v1/users", headers=headers).status_code == 200
    assert client.get("/api/v1/dashboard", headers=headers).status_code == 200
    assert login(temporary).status_code == 401
    assert login(permanent).status_code == 200


def test_reset_requires_admin_reauthentication_and_preserves_bans(client, directory_admin, register_user, auth_headers):
    admin, actor_id, actor_password = directory_admin
    token, _, name, _ = register_user("reset-banned")
    member = auth_headers(token)
    target = client.get("/api/v1/auth/me", headers=member).json()["id"]
    url = f"/api/v1/users/{target}"
    payload = {"current_password": actor_password, "new_password": "NewExample123"}
    for path in ("reset-password", "revoke-sessions"):
        assert client.post(f"{url}/{path}", headers=member, json=payload).status_code == 403
        for protected in (actor_id, "demo-user"):
            assert client.post(f"/api/v1/users/{protected}/{path}", headers=admin, json=payload).status_code == 409
    for overrides, expected in (({"current_password": "wrong"}, 403), ({"new_password": "x7Short"}, 422),
                                ({"new_password": "NoDigitsHere"}, 422), ({"new_password": actor_password}, 422),
                                ({"current_password": "X" * 1025}, 422)):
        request = {**payload, **overrides}
        response = client.post(url + "/reset-password", headers=admin, json=request)
        assert response.status_code == expected
        assert not any(secret in response.text for secret in request.values())
        for error in response.json().get("detail", []):
            assert set(error) == {"type", "loc", "msg"}
    assert client.get("/api/v1/auth/me", headers=member).status_code == 200
    assert not client.get(url, headers=admin).json()["must_change_password"]
    assert client.patch(url + "/status", headers=admin, json={"status": "disabled"}).status_code == 200
    reset = client.post(url + "/reset-password", headers=admin, json=payload)
    assert reset.json()["status"] == "disabled" and reset.json()["must_change_password"]
    credentials = {"username": name, "password": payload["new_password"]}
    assert client.post("/api/v1/auth/login", json=credentials).status_code == 401
    assert client.patch(url + "/status", headers=admin, json={"status": "active"}).status_code == 200
    assert client.post("/api/v1/auth/login", json=credentials).json()["must_change_password"]


def test_force_logout_preserves_password_and_account_access(client, directory_admin, register_user, auth_headers):
    admin, actor_id, _ = directory_admin
    token, _, name, password = register_user("logout-all")
    target = client.get("/api/v1/auth/me", headers=auth_headers(token)).json()["id"]
    login = {"username": name, "password": password}
    second = client.post("/api/v1/auth/login", json=login).json()["access_token"]
    response = client.post(f"/api/v1/users/{target}/revoke-sessions", headers=admin)
    assert response.json()["status"] == "active" and not response.json()["must_change_password"]
    for stale in (token, second):
        assert client.get("/api/v1/auth/me", headers=auth_headers(stale)).status_code == 401
    assert client.post("/api/v1/auth/login", json=login).status_code == 200
    with SessionLocal() as db:
        event = db.scalars(select(SecurityEvent).where(
            SecurityEvent.user_id == target, SecurityEvent.event_type == "identity.sessions_revoked",
        )).one()
        assert event.details == {"actor_id": actor_id, "revoked_session_count": 2}


def test_login_racing_password_reset_cannot_create_a_stale_session(client, register_user, auth_headers, monkeypatch):
    from app.services import auth

    token, _, name, password = register_user("reset-race")
    target = client.get("/api/v1/auth/me", headers=auth_headers(token)).json()["id"]
    verify = auth.verify_password

    def reset_after_check(candidate, encoded):
        valid = verify(candidate, encoded)
        with SessionLocal() as db:
            user = db.get(User, target)
            user.password_hash = auth.hash_password("ConcurrentChange123")
            user.must_change_password = True
            db.get(AuthSession, db.scalar(select(AuthSession.id).where(AuthSession.user_id == target))).revoked_at = utc_now()
            db.commit()
        return valid

    monkeypatch.setattr(auth, "verify_password", reset_after_check)
    assert client.post("/api/v1/auth/login", json={"username": name, "password": password}).status_code == 401
    with SessionLocal() as db:
        assert db.scalar(select(AuthSession.id).where(AuthSession.user_id == target, AuthSession.revoked_at.is_(None))) is None
