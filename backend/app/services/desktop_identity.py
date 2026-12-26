"""Create the native-only local owner without restoring Web bootstrap accounts."""
from __future__ import annotations

import secrets
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar

from sqlalchemy import select

from app.core.admin_setup import admin_setup_complete, claim_admin_setup
from app.core.errors import AppError
from app.core.security import Principal, hash_password
from app.domain.models import Tenant, User, Workspace


_desktop_identity: ContextVar[tuple[str, str] | None] = ContextVar(
    "desktop_identity", default=None
)


@contextmanager
def desktop_identity_scope(values: dict[str, str]) -> Iterator[None]:
    """Scope identity to a host-validated request, never to bearer input.

    Only the embedding host may enter this scope, after validating its cookie
    and request origin/host. Copy the two identity values so later dictionary
    changes cannot change the authority of an in-flight request.
    """
    token = _desktop_identity.set((
        values.get("learngraph.user_id", ""),
        values.get("learngraph.session_id", ""),
    ))
    try:
        yield
    finally:
        _desktop_identity.reset(token)


def resolve_desktop_principal(db, settings) -> Principal | None:
    """Read the permanent local owner; web AuthSession rows are irrelevant."""
    identity = _desktop_identity.get()
    if identity is None or settings.deployment_profile != "personal_desktop":
        return None
    from app.services import desktop_shell

    owner_user_id, session_id = identity
    if (
        not desktop_shell.is_native_host(settings)
        or not desktop_shell.is_registered_owner(owner_user_id, session_id)
    ):
        raise AppError(401, "session_invalid", "Native desktop identity is not registered")
    user = db.get(User, owner_user_id, populate_existing=True)
    if user is None or user.status != "active" or not user.is_system_admin:
        raise AppError(401, "identity_inactive", "Desktop owner account is unavailable")
    workspace = db.get(Workspace, "admin-workspace", populate_existing=True)
    if (
        workspace is None
        or workspace.owner_user_id != user.id
        or workspace.tenant_id != user.tenant_id
    ):
        raise AppError(401, "identity_inactive", "Desktop workspace belongs to another identity")
    return Principal(
        user_id=user.id, username=user.username, tenant_id=user.tenant_id,
        session_id=session_id, display_name=user.display_name or user.username,
        is_system_admin=user.is_system_admin,
        must_change_password=False,
    )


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
