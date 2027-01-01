from __future__ import annotations

from collections.abc import Sequence

from sqlalchemy import and_, exists, false, func, or_, select, true, update
from sqlalchemy.orm import Session, aliased, load_only

from app.core.admin_setup import lock_account_directory
from app.core.errors import AppError
from app.core.security import Principal, hash_password, verify_password
from app.domain.models import (
    ActionItem,
    AuthSession,
    ChatSession,
    Exercise,
    FileRecord,
    Goal,
    Graph,
    GraphNode,
    Membership,
    Permission,
    Project,
    Roadmap,
    ResourceACL,
    Role,
    RolePermission,
    SecurityEvent,
    SourceRecord,
    User,
    Workspace,
    utc_now,
)
from app.domain.schemas.auth import (
    ACLGrantRequest,
    UserCreateRequest,
    UserDetailView,
    UserPasswordReset,
    UserStatusUpdate,
    UserView,
)
from app.repositories.audit import AuditRepository
from app.services.auth import create_personal_account, validate_new_password


PERMISSION_DESCRIPTIONS = {
    "workspace.read": "Read an explicitly accessible workspace",
    "workspace.write": "Create and modify resources in an accessible workspace",
    "workspace.manage": "Manage workspace-wide settings and integrations",
    "acl.manage": "Grant and revoke resource access without bypassing private ownership",
}

OWNER_PERMISSIONS = frozenset(PERMISSION_DESCRIPTIONS)

RESOURCE_MODELS = {
    "project": Project,
    "goal": Goal,
    "graph": Graph,
    "session": ChatSession,
    "file": FileRecord,
    "source": SourceRecord,
    "exercise": Exercise,
}


def ensure_permission_catalog(db: Session) -> None:
    existing = {
        item.key: item
        for item in db.scalars(select(Permission).where(Permission.key.in_(PERMISSION_DESCRIPTIONS))).all()
    }
    for key, description in PERMISSION_DESCRIPTIONS.items():
        if key not in existing:
            db.add(Permission(key=key, description=description))
    db.flush()


class AuthorizationService:
    def __init__(self, db: Session, principal: Principal) -> None:
        self.db = db
        self.principal = principal
        self._org_perms_cache: dict[str, frozenset[str]] = {}
        self._membership_cache: dict[str, Membership | None] = {}

    def resource_predicate(self, workspace, resource_type, model, permission="read"):
        """Exact inherited RBAC/ACL predicate, usable before COUNT or LIMIT."""
        permissions = self.workspace_permissions(workspace)
        required = "workspace.read" if permission == "read" else "workspace.write"
        if required not in permissions:
            return false()
        if workspace.owner_user_id == self.principal.user_id:
            return true()
        membership = self._active_membership(workspace.organization_id) if workspace.organization_id else None
        scope = [ResourceACL.workspace_id == workspace.id,
                 ResourceACL.tenant_id == workspace.tenant_id,
                 ResourceACL.resource_type == resource_type,
                 ResourceACL.resource_id == model.id, ResourceACL.revoked_at.is_(None)]
        grantees = [and_(ResourceACL.grantee_type == "user", ResourceACL.grantee_id == self.principal.user_id)]
        if workspace.organization_id:
            grantees.append(and_(ResourceACL.grantee_type == "organization", ResourceACL.grantee_id == workspace.organization_id))
        if membership:
            grantees.append(and_(ResourceACL.grantee_type == "role", ResourceACL.grantee_id == membership.role_id))
        if self.db.get_bind().dialect.name == "postgresql":
            values = func.json_array_elements_text(ResourceACL.permissions).table_valued("value").render_derived(name="acl_permission")
        else:
            values = func.json_each(ResourceACL.permissions).table_valued("value").alias("acl_permission")
        permits = exists(select(1).select_from(values).where(values.c.value == permission).correlate(ResourceACL))
        any_acl = exists(select(1).where(*scope).correlate(model))
        allowed = exists(select(1).where(*scope, or_(*grantees), permits).correlate(model))
        return or_(~any_acl, allowed)

    def action_predicate(self, workspace, model=ActionItem, permission="read"):
        """Resolve every optional parent of a derived action inside SQL."""
        def resource(kind, key):
            parent = aliased(RESOURCE_MODELS[kind])
            return exists(select(1).select_from(parent).where(
                parent.workspace_id == workspace.id, parent.id == key,
                self.resource_predicate(workspace, kind, parent, permission),
            ))

        def graph(key):
            parent = aliased(Graph)
            return exists(select(1).select_from(parent).where(
                parent.workspace_id == workspace.id, parent.id == key,
                self.resource_predicate(workspace, "graph", parent, permission),
                resource("goal", parent.goal_id),
            ))

        node = aliased(GraphNode)
        roadmap = aliased(Roadmap)
        return and_(
            model.workspace_id == workspace.id,
            or_(model.project_id.is_(None), resource("project", model.project_id)),
            or_(model.goal_id.is_(None), resource("goal", model.goal_id)),
            or_(model.graph_id.is_(None), graph(model.graph_id)),
            or_(model.node_id.is_(None), exists(select(1).select_from(node).where(
                node.workspace_id == workspace.id, node.id == model.node_id, graph(node.graph_id),
            ))),
            or_(model.roadmap_id.is_(None), exists(select(1).select_from(roadmap).where(
                roadmap.workspace_id == workspace.id, roadmap.id == model.roadmap_id,
                or_(roadmap.goal_id.is_(None), resource("goal", roadmap.goal_id)),
                or_(roadmap.graph_id.is_(None), graph(roadmap.graph_id)),
            ))),
        )

    def _active_membership(self, organization_id: str) -> Membership | None:
        if organization_id in self._membership_cache:
            return self._membership_cache[organization_id]
        membership = self.db.scalar(
            select(Membership).where(
                Membership.organization_id == organization_id,
                Membership.user_id == self.principal.user_id,
                Membership.status == "active",
            )
        )
        self._membership_cache[organization_id] = membership
        return membership

    def list_workspaces(self) -> Sequence[Workspace]:
        organization_ids = self.db.scalars(
            select(Membership.organization_id).where(
                Membership.tenant_id == self.principal.tenant_id,
                Membership.user_id == self.principal.user_id,
                Membership.status == "active",
            )
        ).all()
        conditions = [Workspace.owner_user_id == self.principal.user_id]
        if organization_ids:
            conditions.append(Workspace.organization_id.in_(organization_ids))
        candidates = self.db.scalars(
            select(Workspace)
            .where(
                Workspace.tenant_id == self.principal.tenant_id,
                or_(*conditions),
            )
            .order_by(Workspace.created_at)
        ).all()
        return [
            item
            for item in candidates
            if "workspace.read" in self.workspace_permissions(item)
        ]

    def workspace_permissions(self, workspace: Workspace) -> frozenset[str]:
        if workspace.tenant_id != self.principal.tenant_id:
            return frozenset()
        if workspace.owner_user_id == self.principal.user_id:
            return OWNER_PERMISSIONS
        if not workspace.organization_id or workspace.workspace_kind != "organization":
            return frozenset()
        return self.organization_permissions(workspace.organization_id)

    def organization_permissions(self, organization_id: str) -> frozenset[str]:
        cached = self._org_perms_cache.get(organization_id)
        if cached is not None:
            return cached
        keys = self.db.scalars(
            select(Permission.key)
            .join(RolePermission, RolePermission.permission_id == Permission.id)
            .join(Role, Role.id == RolePermission.role_id)
            .join(Membership, Membership.role_id == Role.id)
            .where(
                Membership.tenant_id == self.principal.tenant_id,
                Membership.organization_id == organization_id,
                Membership.user_id == self.principal.user_id,
                Membership.status == "active",
                Role.organization_id == organization_id,
                Permission.key.in_(PERMISSION_DESCRIPTIONS),
            )
        ).all()
        result = frozenset(keys)
        self._org_perms_cache[organization_id] = result
        return result

    def can_access_resource(
        self,
        workspace: Workspace,
        resource_type: str,
        resource_id: str,
        permission: str,
    ) -> bool:
        # Roadmaps and actions are derived workflow facts rather than
        # independently shareable ACL targets. They inherit every parent
        # boundary they reference, so possession of an opaque derived ID can
        # never bypass a private Goal, Graph, Project, or roadmap.
        if resource_type == "roadmap":
            return self.can_access_roadmap(workspace, resource_id, permission)
        if resource_type == "action":
            return self.can_access_action(workspace, resource_id, permission)
        model = RESOURCE_MODELS.get(resource_type)
        if model is None:
            return False
        resource_exists = self.db.scalar(
            select(model.id).where(
                model.id == resource_id,
                model.workspace_id == workspace.id,
            )
        )
        if resource_exists is None:
            return False
        workspace_permissions = self.workspace_permissions(workspace)
        if workspace.owner_user_id == self.principal.user_id:
            return True
        if permission == "read" and "workspace.read" not in workspace_permissions:
            return False
        if permission in {"write", "delete", "share"} and "workspace.write" not in workspace_permissions:
            return False
        membership = (
            self._active_membership(workspace.organization_id)
            if workspace.organization_id
            else None
        )
        all_grants = self.db.scalars(
            select(ResourceACL).where(
                ResourceACL.workspace_id == workspace.id,
                ResourceACL.tenant_id == workspace.tenant_id,
                ResourceACL.resource_type == resource_type,
                ResourceACL.resource_id == resource_id,
                ResourceACL.revoked_at.is_(None),
            )
        ).all()
        # An organization workspace is an explicit shared boundary. Resources
        # inherit its RBAC until their first ACL is created; from then on the
        # allow-list is authoritative for every path and collection query.
        if not all_grants:
            return True
        return any(
            permission in (grant.permissions or [])
            and any(
                (
                    (
                    grant.grantee_type == "user"
                    and grant.grantee_id == self.principal.user_id
                    ),
                    (
                    grant.grantee_type == "organization"
                    and grant.grantee_id == workspace.organization_id
                    ),
                    (
                    membership is not None
                    and grant.grantee_type == "role"
                    and grant.grantee_id == membership.role_id
                    ),
                )
            )
            for grant in all_grants
        )

    def filter_accessible_ids(
        self,
        workspace: Workspace,
        resource_type: str,
        resource_ids: Sequence[str],
        permission: str,
    ) -> set[str]:
        """Return the subset of resource_ids the principal can access.

        Equivalent to can_access_resource(...) per id but evaluates workspace
        RBAC and membership once and loads every ACL grant in a single IN
        query (B1-4: kill the list-endpoint N+1).
        """
        if resource_type in {"roadmap", "action"}:
            # Derived facts resolve through parent-graph walks per id; fall
            # back to exact per-item evaluation (no list endpoint uses them).
            return {
                resource_id
                for resource_id in resource_ids
                if resource_id
                and self.can_access_resource(
                    workspace, resource_type, resource_id, permission
                )
            }
        model = RESOURCE_MODELS.get(resource_type)
        if model is None:
            return set()
        ids = [resource_id for resource_id in resource_ids if resource_id]
        if not ids:
            return set()
        existing = set(
            self.db.scalars(
                select(model.id).where(
                    model.id.in_(ids),
                    model.workspace_id == workspace.id,
                )
            ).all()
        )
        if not existing:
            return set()
        if workspace.owner_user_id == self.principal.user_id:
            return existing
        workspace_permissions = self.workspace_permissions(workspace)
        if permission == "read" and "workspace.read" not in workspace_permissions:
            return set()
        if (
            permission in {"write", "delete", "share"}
            and "workspace.write" not in workspace_permissions
        ):
            return set()
        membership = (
            self._active_membership(workspace.organization_id)
            if workspace.organization_id
            else None
        )
        grants_by_resource: dict[str, list[ResourceACL]] = {}
        for grant in self.db.scalars(
            select(ResourceACL).where(
                ResourceACL.workspace_id == workspace.id,
                ResourceACL.tenant_id == workspace.tenant_id,
                ResourceACL.resource_type == resource_type,
                ResourceACL.resource_id.in_(existing),
                ResourceACL.revoked_at.is_(None),
            )
        ).all():
            grants_by_resource.setdefault(grant.resource_id, []).append(grant)
        accessible: set[str] = set()
        for resource_id in existing:
            grants = grants_by_resource.get(resource_id)
            if not grants:
                # No active ACL yet: resource inherits the workspace RBAC
                # boundary (see can_access_resource).
                accessible.add(resource_id)
                continue
            if any(
                permission in (grant.permissions or [])
                and any(
                    (
                        (
                            grant.grantee_type == "user"
                            and grant.grantee_id == self.principal.user_id
                        ),
                        (
                            grant.grantee_type == "organization"
                            and grant.grantee_id == workspace.organization_id
                        ),
                        (
                            membership is not None
                            and grant.grantee_type == "role"
                            and grant.grantee_id == membership.role_id
                        ),
                    )
                )
                for grant in grants
            ):
                accessible.add(resource_id)
        return accessible

    def can_access_bindings(
        self,
        workspace: Workspace,
        permission: str,
        *,
        project_id: str | None = None,
        goal_id: str | None = None,
        graph_id: str | None = None,
        node_id: str | None = None,
    ) -> bool:
        """Evaluate all ACL-managed parents attached to a derived fact."""

        bindings: list[tuple[str, str]] = []
        for resource_type, resource_id in (
            ("project", project_id),
            ("goal", goal_id),
        ):
            if resource_id:
                bindings.append((resource_type, resource_id))
        graph_ids: list[str] = [graph_id] if graph_id else []
        if node_id:
            node_graph_id = self.db.scalar(
                select(GraphNode.graph_id).where(
                    GraphNode.workspace_id == workspace.id,
                    GraphNode.id == node_id,
                )
            )
            if node_graph_id is None:
                return False
            graph_ids.append(node_graph_id)
        for bound_graph_id in dict.fromkeys(graph_ids):
            graph_goal_id = self.db.scalar(
                select(Graph.goal_id).where(
                    Graph.workspace_id == workspace.id,
                    Graph.id == bound_graph_id,
                )
            )
            if graph_goal_id is None:
                return False
            bindings.extend(
                (("graph", bound_graph_id), ("goal", graph_goal_id))
            )
        return all(
            self.can_access_resource(workspace, resource_type, resource_id, permission)
            for resource_type, resource_id in dict.fromkeys(bindings)
        )

    def can_access_roadmap_record(
        self,
        workspace: Workspace,
        roadmap: Roadmap,
        permission: str,
    ) -> bool:
        return roadmap.workspace_id == workspace.id and self.can_access_bindings(
            workspace,
            permission,
            goal_id=roadmap.goal_id,
            graph_id=roadmap.graph_id,
        )

    def can_access_roadmap(
        self,
        workspace: Workspace,
        roadmap_id: str,
        permission: str,
    ) -> bool:
        roadmap = self.db.scalar(
            select(Roadmap).where(
                Roadmap.workspace_id == workspace.id,
                Roadmap.id == roadmap_id,
            )
        )
        return roadmap is not None and self.can_access_roadmap_record(
            workspace, roadmap, permission
        )

    def can_access_action_record(
        self,
        workspace: Workspace,
        action: ActionItem,
        permission: str,
    ) -> bool:
        if action.workspace_id != workspace.id:
            return False
        if not self.can_access_bindings(
            workspace,
            permission,
            project_id=action.project_id,
            goal_id=action.goal_id,
            graph_id=action.graph_id,
            node_id=action.node_id,
        ):
            return False
        if not action.roadmap_id:
            return True
        return self.can_access_roadmap(workspace, action.roadmap_id, permission)

    def can_access_action(
        self,
        workspace: Workspace,
        action_id: str,
        permission: str,
    ) -> bool:
        action = self.db.scalar(
            select(ActionItem).where(
                ActionItem.workspace_id == workspace.id,
                ActionItem.id == action_id,
            )
        )
        return action is not None and self.can_access_action_record(
            workspace, action, permission
        )


class IdentityManagementService:
    def __init__(self, db: Session, principal: Principal) -> None:
        self.db = db
        self.principal = principal

    def permissions(self) -> Sequence[Permission]:
        return self.db.scalars(select(Permission).where(
            Permission.key.in_(PERMISSION_DESCRIPTIONS),
        ).order_by(Permission.key)).all()

    def users(self) -> Sequence[User]:
        self._require_system_admin()
        # Historic registrations have separate tenant IDs. Only the account
        # directory spans those boundaries, never personal workspace access.
        return self.db.scalars(
            select(User).options(load_only(*(getattr(User, key) for key in UserView.model_fields)))
            .order_by(User.created_at.desc(), User.id)
        ).all()

    def user_detail(self, user_id: str) -> UserDetailView:
        self._require_system_admin()
        user = self._directory_user(user_id)
        last_login, active_count = self.db.execute(select(
            func.max(AuthSession.created_at),
            func.count().filter(AuthSession.revoked_at.is_(None), AuthSession.expires_at > utc_now()),
        ).where(AuthSession.user_id == user.id, AuthSession.tenant_id == user.tenant_id)).one()
        file_count, file_bytes = self.db.execute(select(
            func.count(FileRecord.id), func.coalesce(func.sum(FileRecord.size_bytes), 0),
        ).join(Workspace, Workspace.id == FileRecord.workspace_id).where(
            Workspace.owner_user_id == user.id, Workspace.tenant_id == user.tenant_id,
            Workspace.workspace_kind == "personal", FileRecord.lifecycle_status == "active",
        )).one()
        return UserDetailView(
            **UserView.model_validate(user).model_dump(), last_login_at=last_login,
            active_session_count=active_count, file_count=file_count, file_bytes=file_bytes,
        )

    def create_user(self, payload: UserCreateRequest) -> User:
        self._directory_writer()
        user, workspace = create_personal_account(self.db, payload, is_system_admin=payload.is_system_admin)
        self.db.add(
            SecurityEvent(
                tenant_id=user.tenant_id,
                user_id=user.id,
                event_type="identity.user_created",
                outcome="success",
                details={"created_by": self.principal.user_id, "workspace_id": workspace.id,
                         "is_system_admin": user.is_system_admin},
            )
        )
        self.db.commit()
        self.db.refresh(user)
        return user

    def _directory_user(self, user_id: str, *, for_change: bool = False) -> User:
        user = self.db.get(User, user_id, populate_existing=True)
        if user is None:
            raise AppError(404, "user_not_found", "User not found")
        if not for_change:
            return user
        if user.id == self.principal.user_id:
            raise AppError(409, "cannot_disable_current_user", "Cannot change your own administrative access")
        if user.status not in {"active", "disabled"}:
            raise AppError(409, "account_not_manageable", "This account cannot be reactivated or changed")
        if user.id == "demo-user":
            raise AppError(
                409,
                "demo_status_managed_by_environment",
                "Demo 状态只能通过宿主机 .env 中的 LEARNGRAPH_ENABLE_DEMO_LOGIN 修改并重建应用容器生效",
            )
        return user

    def update_user_status(self, user_id: str, payload: UserStatusUpdate) -> User:
        self._directory_writer()
        user = self._directory_user(user_id, for_change=True)
        previous = user.status
        if previous == payload.status:
            return user
        user.status = payload.status
        return self._commit_access_change(user, "user_disabled" if user.status == "disabled" else "user_enabled",
                                          {"previous_status": previous, "status": user.status})

    def update_user_admin(self, user_id: str, is_system_admin: bool) -> User:
        self._directory_writer()
        user = self._directory_user(user_id, for_change=True)
        if user.is_system_admin == is_system_admin:
            return user
        if is_system_admin and user.status != "active":
            raise AppError(409, "account_disabled", "Unban this account before granting administrator access")
        user.is_system_admin = is_system_admin
        return self._commit_access_change(user, "admin_changed", {"is_system_admin": is_system_admin})

    def reset_user_password(self, user_id: str, payload: UserPasswordReset) -> User:
        self._require_system_admin()
        user = self._directory_user(user_id, for_change=True)
        actor = self.db.get(User, self.principal.user_id)
        current_password = payload.current_password.get_secret_value()
        temporary_password = payload.new_password.get_secret_value()
        validate_new_password(temporary_password)
        if actor is None or not verify_password(current_password, actor.password_hash):
            self.db.add(SecurityEvent(
                tenant_id=user.tenant_id, user_id=user.id, event_type="identity.password_reset", outcome="failure",
                details={"actor_id": self.principal.user_id, "reason": "admin_password_invalid"},
            ))
            self.db.commit()
            raise AppError(403, "admin_password_invalid", "Administrator password is incorrect")
        if temporary_password == current_password or verify_password(temporary_password, user.password_hash):
            raise AppError(422, "temporary_password_reused", "Choose a different temporary password")

        # Keep expensive hashing outside the writer lock. Discard stale resets if
        # either account changed credentials while the request was in flight.
        actor_hash, user_hash = actor.password_hash, user.password_hash
        new_hash = hash_password(temporary_password)
        actor = self._directory_writer()
        user = self._directory_user(user_id, for_change=True)
        if actor.password_hash != actor_hash or user.password_hash != user_hash:
            raise AppError(409, "credentials_changed", "Credentials changed, please try again")
        user.password_hash = new_hash
        user.password_changed_at = utc_now()
        user.must_change_password = True
        user.failed_login_count = 0
        user.locked_until = None
        return self._commit_access_change(user, "password_reset", {"must_change_password": True})

    def revoke_user_sessions(self, user_id: str) -> User:
        self._directory_writer()
        user = self._directory_user(user_id, for_change=True)
        return self._commit_access_change(user, "sessions_revoked", {})

    def _commit_access_change(self, user: User, reason: str, details: dict) -> User:
        # Lock the updated user row before revoking sessions, including on PostgreSQL.
        self.db.flush()
        revoked = self.db.execute(update(AuthSession).where(
            AuthSession.user_id == user.id, AuthSession.revoked_at.is_(None),
        ).values(revoked_at=utc_now(), revoked_reason=reason))
        self.db.add(SecurityEvent(
            tenant_id=user.tenant_id, user_id=user.id, event_type=f"identity.{reason}", outcome="success",
            details={"actor_id": self.principal.user_id, "revoked_session_count": revoked.rowcount, **details},
        ))
        self.db.commit()
        self.db.refresh(user)
        return user

    def list_acls(self, workspace: Workspace) -> Sequence[ResourceACL]:
        permissions = AuthorizationService(self.db, self.principal).workspace_permissions(workspace)
        if "acl.manage" not in permissions:
            raise AppError(403, "permission_denied", "Permission 'acl.manage' is required")
        return self.db.scalars(
            select(ResourceACL)
            .where(
                ResourceACL.workspace_id == workspace.id,
                ResourceACL.tenant_id == workspace.tenant_id,
            )
            .order_by(ResourceACL.created_at.desc())
        ).all()

    def grant_acl(self, workspace: Workspace, payload: ACLGrantRequest) -> ResourceACL:
        permissions = AuthorizationService(self.db, self.principal).workspace_permissions(workspace)
        if "acl.manage" not in permissions:
            raise AppError(403, "permission_denied", "Permission 'acl.manage' is required")
        model = RESOURCE_MODELS.get(payload.resource_type)
        if model is None:
            raise AppError(422, "unsupported_acl_resource", "Resource type does not support ACL")
        resource = self.db.scalar(
            select(model).where(
                model.id == payload.resource_id,
                model.workspace_id == workspace.id,
            )
        )
        if resource is None:
            raise AppError(404, "resource_not_found", "ACL resource not found in this workspace")
        self._validate_grantee(workspace, payload.grantee_type, payload.grantee_id)
        item = self.db.scalar(
            select(ResourceACL).where(
                ResourceACL.workspace_id == workspace.id,
                ResourceACL.resource_type == payload.resource_type,
                ResourceACL.resource_id == payload.resource_id,
                ResourceACL.grantee_type == payload.grantee_type,
                ResourceACL.grantee_id == payload.grantee_id,
            )
        )
        normalized_permissions = sorted(set(payload.permissions))
        if item is None:
            item = ResourceACL(
                workspace_id=workspace.id,
                tenant_id=workspace.tenant_id,
                resource_type=payload.resource_type,
                resource_id=payload.resource_id,
                grantee_type=payload.grantee_type,
                grantee_id=payload.grantee_id,
                permissions=normalized_permissions,
                granted_by=self.principal.user_id,
            )
            self.db.add(item)
        else:
            item.permissions = normalized_permissions
            item.granted_by = self.principal.user_id
            item.revoked_at = None
        AuditRepository(self.db, workspace.id).record(
            actor_id=self.principal.user_id,
            action="acl.grant",
            resource_type=payload.resource_type,
            resource_id=payload.resource_id,
            details={
                "grantee_type": payload.grantee_type,
                "grantee_id": payload.grantee_id,
                "permissions": normalized_permissions,
            },
        )
        self.db.commit()
        self.db.refresh(item)
        return item

    def revoke_acl(self, workspace: Workspace, acl_id: str) -> ResourceACL:
        permissions = AuthorizationService(self.db, self.principal).workspace_permissions(workspace)
        if "acl.manage" not in permissions:
            raise AppError(403, "permission_denied", "Permission 'acl.manage' is required")
        item = self.db.scalar(
            select(ResourceACL).where(
                ResourceACL.id == acl_id,
                ResourceACL.workspace_id == workspace.id,
                ResourceACL.tenant_id == workspace.tenant_id,
            )
        )
        if item is None:
            raise AppError(404, "acl_not_found", "ACL grant not found")
        if item.revoked_at is None:
            item.revoked_at = utc_now()
            AuditRepository(self.db, workspace.id).record(
                actor_id=self.principal.user_id,
                action="acl.revoke",
                resource_type=item.resource_type,
                resource_id=item.resource_id,
                details={"acl_id": item.id},
            )
            self.db.commit()
            self.db.refresh(item)
        return item

    def _require_system_admin(self) -> None:
        if not self.principal.is_system_admin:
            raise AppError(403, "system_admin_required", "System administrator permission is required")
        if self.principal.must_change_password:
            raise AppError(403, "password_change_required", "Change password before managing accounts")

    def _directory_writer(self) -> User:
        self._require_system_admin()
        # Recheck after serialization: two administrators must not disable
        # or demote each other concurrently and leave the site unmanaged.
        lock_account_directory(self.db)
        actor = self.db.get(User, self.principal.user_id, populate_existing=True)
        if actor is None or not actor.is_system_admin or actor.status != "active" or actor.must_change_password:
            raise AppError(403, "system_admin_required", "Active system administrator required")
        session = self.db.get(AuthSession, self.principal.session_id, populate_existing=True)
        if session is not None and session.revoked_at is not None:
            raise AppError(401, "session_invalid", "Sign in again before managing accounts")
        return actor

    def _require_role(self, organization_id: str, role_id: str) -> Role:
        role = self.db.scalar(
            select(Role).where(
                Role.id == role_id,
                Role.tenant_id == self.principal.tenant_id,
                Role.organization_id == organization_id,
            )
        )
        if role is None:
            raise AppError(404, "role_not_found", "Role not found in this organization")
        return role

    def _validate_grantee(self, workspace: Workspace, grantee_type: str, grantee_id: str) -> None:
        if grantee_type == "user":
            user = self.db.scalar(
                select(User).where(
                    User.id == grantee_id,
                    User.tenant_id == workspace.tenant_id,
                    User.status == "active",
                )
            )
            if user is None:
                raise AppError(404, "acl_grantee_not_found", "ACL user not found")
            if workspace.organization_id:
                membership = self.db.scalar(
                    select(Membership).where(
                        Membership.organization_id == workspace.organization_id,
                        Membership.user_id == user.id,
                        Membership.status == "active",
                    )
                )
                if membership is None:
                    raise AppError(422, "acl_grantee_outside_organization", "User is not an active member")
        elif grantee_type == "role":
            if not workspace.organization_id:
                raise AppError(422, "acl_role_requires_organization", "Personal workspaces cannot grant to roles")
            self._require_role(workspace.organization_id, grantee_id)
        elif grantee_type == "organization":
            if workspace.organization_id != grantee_id:
                raise AppError(422, "acl_organization_mismatch", "ACL organization must own the workspace")
