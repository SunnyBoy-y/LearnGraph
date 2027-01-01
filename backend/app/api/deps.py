from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta, timezone
from typing import Annotated

from fastapi import Depends, Header, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.core.config import Settings, get_settings
from app.core.database import get_db, sqlite_write_gate_busy
from app.core.database_routing import bind_workspace_writer_scope
from app.core.errors import AppError
from app.core.security import Principal, hash_session_token
from app.domain.models import AuthSession, User, Workspace, utc_now
from app.services.authorization import AuthorizationService


bearer = HTTPBearer(auto_error=False)


@dataclass(frozen=True, slots=True)
class WorkspaceContext:
    principal: Principal
    workspace: Workspace
    permissions: frozenset[str]
    verified_resource: tuple[str, str, str] | None = None

    @property
    def workspace_id(self) -> str:
        return self.workspace.id

    def require_permission(self, permission: str) -> None:
        if permission not in self.permissions:
            raise AppError(403, "permission_denied", f"Permission '{permission}' is required")


def _utc(value):
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def authenticate_principal(
    credentials: HTTPAuthorizationCredentials | None,
    db: Session,
    *,
    update_last_seen: bool = True,
) -> Principal:
    settings = get_settings()
    if settings.deployment_profile == "personal_desktop":
        from app.services.desktop_identity import resolve_desktop_principal

        native_principal = resolve_desktop_principal(db, settings)
        if native_principal is not None:
            return native_principal
    if credentials is None or credentials.scheme.casefold() != "bearer":
        raise AppError(401, "unauthorized", "A valid bearer token is required")
    token_hash = hash_session_token(credentials.credentials)
    row = db.execute(
        select(AuthSession, User)
        .outerjoin(
            User,
            (User.id == AuthSession.user_id) & (User.tenant_id == AuthSession.tenant_id),
        )
        .where(AuthSession.token_hash == token_hash)
    ).first()
    auth_session = row[0] if row is not None else None
    user = row[1] if row is not None else None
    now = utc_now()
    if (
        auth_session is None
        or auth_session.revoked_at is not None
        or _utc(auth_session.expires_at) <= now
    ):
        raise AppError(401, "session_invalid", "Authentication session is expired or revoked")
    if user is None or user.status != "active":
        raise AppError(401, "identity_inactive", "The authenticated identity is not active")
    # last_seen is telemetry only. Never fail or stall an otherwise valid
    # request when SQLite's single write gate is held by another writer.
    if (
        update_last_seen
        and _utc(auth_session.last_seen_at) + timedelta(minutes=5) < now
        and not sqlite_write_gate_busy()
    ):
        auth_session.last_seen_at = now
        try:
            db.commit()
        except OperationalError:
            db.rollback()
    return Principal(
        user_id=user.id,
        username=user.username,
        tenant_id=user.tenant_id,
        session_id=auth_session.id,
        display_name=user.display_name or user.username,
        is_system_admin=user.is_system_admin,
        must_change_password=user.must_change_password,
    )


def session_principal(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    db: Annotated[Session, Depends(get_db)],
) -> Principal:
    return authenticate_principal(credentials, db, update_last_seen=True)


def current_principal(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    db: Annotated[Session, Depends(get_db)],
) -> Principal:
    principal = session_principal(credentials, db)
    if principal.must_change_password:
        raise AppError(403, "password_change_required", "Change your password before continuing")
    return principal


def workspace_context(
    request: Request,
    workspace_id: Annotated[str, Header(alias="X-Workspace-ID", min_length=1, max_length=64)],
    principal: Annotated[Principal, Depends(current_principal)],
    db: Annotated[Session, Depends(get_db)],
) -> WorkspaceContext:
    if principal.must_change_password:
        raise AppError(
            403,
            "password_change_required",
            "Password must be changed before workspace resources can be accessed",
        )
    workspace = db.scalar(
        select(Workspace).where(
            Workspace.id == workspace_id,
            Workspace.tenant_id == principal.tenant_id,
        )
    )
    if workspace is None:
        raise AppError(403, "workspace_forbidden", "Workspace is not accessible to this user")
    authz = AuthorizationService(db, principal)
    permissions = authz.workspace_permissions(workspace)
    safe_method = request.method in {"GET", "HEAD", "OPTIONS"}
    required = "workspace.read" if safe_method else "workspace.write"
    sensitive_prefixes = (
        "/api/v1/providers",
        "/api/v1/plugins",
        "/api/v1/components",
        "/api/v1/mcp/",
        # Skill lifecycle endpoints declare their own per-endpoint boundary:
        # install/edit/validate/scan/revoke require workspace.write, while
        # authorize/invoke/sandbox-run require workspace.manage. Keeping them
        # out of the prefix list prevents a trailing-slash mismatch from
        # silently changing that boundary.
        "/api/v1/migrations",
        "/api/v1/settings",
        "/api/v1/audit",
        "/api/v1/workspace/export",
    )
    if (not safe_method and request.url.path.startswith(sensitive_prefixes)) or (
        safe_method and request.url.path.startswith("/api/v1/audit")
    ):
        required = "workspace.manage"
    if required not in permissions:
        raise AppError(403, "workspace_forbidden", "Workspace is not accessible to this user")
    if not safe_method and not request.url.path.startswith("/api/v1/migrations"):
        # Migration control writes are the only writes permitted while the
        # workspace maintenance window owns the source. Import locally so the
        # auth dependency does not become the owner of migration model setup.
        from app.domain.migration_models import MaintenanceLock

        maintenance_lock = db.scalar(
            select(MaintenanceLock).where(
                MaintenanceLock.workspace_id == workspace.id,
                MaintenanceLock.status == "active",
            )
        )
        if maintenance_lock is not None:
            raise AppError(
                503,
                "workspace_maintenance",
                "Workspace writes are paused for a verified offline migration",
                {"migration_job_id": maintenance_lock.job_id},
            )
    path_resource = next(
        (
            (resource_type, str(request.path_params[param_name]))
            for param_name, resource_type in (
                ("project_id", "project"),
                ("goal_id", "goal"),
                ("graph_id", "graph"),
                ("session_id", "session"),
                ("file_id", "file"),
                ("source_id", "source"),
                ("exercise_id", "exercise"),
                ("roadmap_id", "roadmap"),
                ("action_id", "action"),
            )
            if param_name in request.path_params
        ),
        None,
    )
    # Sub-application session routes (`/api/v1/subapps/sessions/{session_id}/...`)
    # reuse the `session_id` path parameter, but that id is a sub-app session
    # capability id, not a chat session id. The subapp router applies its own
    # workspace-scoped session lookup (`SubAppService._get_session` filters by
    # workspace_id), so the generic chat-session ACL gate below would otherwise
    # 404 every session-scoped subapp call before it reaches the service.
    is_subapp_session_path = request.url.path.startswith("/api/v1/subapps/sessions/")
    is_voice_signaling_path = (
        request.url.path.startswith("/api/v1/voice/sessions/")
        and request.url.path.endswith("/api/offer")
    )
    verified_resource: tuple[str, str, str] | None = None
    if (
        path_resource is not None
        and not is_subapp_session_path
        and not is_voice_signaling_path
    ):
        resource_type, resource_id = path_resource
        resource_permission = (
            "read"
            if request.method in {"GET", "HEAD", "OPTIONS"}
            else "delete"
            if request.method == "DELETE" or request.url.path.endswith("/delete")
            else "write"
        )
        if not authz.can_access_resource(
            workspace, resource_type, resource_id, resource_permission
        ):
            raise AppError(404, "not_found", "Resource not found in this workspace")
        verified_resource = (resource_type, resource_id, resource_permission)
    if verified_resource is not None:
        # Only ACL-verified resource operations are known to be workspace-
        # local. Instance administration and other unscoped writes retain
        # the global barrier instead of inferring scope from a request header.
        bind_workspace_writer_scope(db, workspace.id)
    return WorkspaceContext(
        principal=principal,
        workspace=workspace,
        permissions=permissions,
        verified_resource=verified_resource,
    )


DB = Annotated[Session, Depends(get_db)]
# Only identity hydration, password change and logout accept temporary credentials.
SessionPrincipal = Annotated[Principal, Depends(session_principal)]
CurrentPrincipal = Annotated[Principal, Depends(current_principal)]
CurrentWorkspace = Annotated[WorkspaceContext, Depends(workspace_context)]
AppSettings = Annotated[Settings, Depends(get_settings)]


def voice_workspace_context(
    request: Request,
    workspace_id: Annotated[
        str, Header(alias="X-Workspace-ID", min_length=1, max_length=64)
    ],
    principal: Annotated[Principal, Depends(current_principal)],
    db: Annotated[Session, Depends(get_db)],
) -> WorkspaceContext:
    return workspace_context(request, workspace_id, principal, db)


VoiceWorkspaceContext = Annotated[
    WorkspaceContext, Depends(voice_workspace_context)
]


def require_system_admin(context: CurrentWorkspace) -> WorkspaceContext:
    """Deployment-administrator gate for instance-wide configuration.

    Exists as a reusable dependency because the same check was previously
    inlined in each router; a new instance-wide surface should not have to
    re-derive it (and get it subtly wrong).
    """

    if not context.principal.is_system_admin:
        raise AppError(
            403,
            "deployment_admin_required",
            "仅终端管理员（系统管理员）可修改全系统配置",
        )
    return context


SystemAdminContext = Annotated[WorkspaceContext, Depends(require_system_admin)]
