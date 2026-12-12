"""Create the native-only local owner without restoring Web bootstrap accounts."""
from __future__ import annotations

import secrets

from sqlalchemy import select

from app.core.admin_setup import admin_setup_complete, claim_admin_setup
from app.core.security import hash_password
from app.domain.models import Tenant, User, Workspace


def ensure_desktop_owner(db, settings):
    if settings.deployment_profile != "personal_desktop":
        raise RuntimeError("Local owner initialization requires the desktop deployment.")
    user = db.get(User, "bootstrap-admin")
    if user is None:
        if admin_setup_complete(db) or db.scalar(select(User.id).where(User.id != "demo-user").limit(1)) is not None:
            raise RuntimeError("This profile already belongs to another identity.")
        if db.get(Tenant, "local-tenant") is None:
            db.add(Tenant(id="local-tenant", name="LearnGraph Desktop", status="active"))
            db.flush()
        user = User(
            id="bootstrap-admin", tenant_id="local-tenant", username="desktop-owner",
            username_normalized="desktop-owner", display_name="LearnGraph",
            password_hash=hash_password(secrets.token_urlsafe(48)), status="active",
            is_system_admin=True, must_change_password=False,
        )
        db.add(user)
        db.flush()
    if user.status != "active" or not user.is_system_admin:
        raise RuntimeError("Desktop owner account is unavailable.")
    workspace = db.get(Workspace, "admin-workspace")
    if workspace is None:
        workspace = Workspace(
            id="admin-workspace", tenant_id=user.tenant_id, owner_user_id=user.id,
            workspace_kind="personal", name="LearnGraph Desktop", description="",
        )
        db.add(workspace)
        db.flush()
    if workspace.owner_user_id != user.id or workspace.tenant_id != user.tenant_id:
        raise RuntimeError("Desktop workspace belongs to another identity.")
    claim_admin_setup(db)
    return user
