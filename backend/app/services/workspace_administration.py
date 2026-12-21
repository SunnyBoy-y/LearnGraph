from __future__ import annotations


from sqlalchemy import select
from sqlalchemy.orm import Session


from app.core.errors import AppError
from app.domain.models import (
    AuditEvent,
    MigrationJob,
    PluginRecord,
)
from app.domain.schemas.management import (
    MigrationPreflightRequest,
    PluginToggleRequest,
)
from app.repositories.audit import AuditRepository
from app.repositories.domain import (
    MigrationRepository,
    PluginRepository,
)


class PluginService:
    def __init__(self, db: Session, workspace_id: str, actor_id: str) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.plugins = PluginRepository(db, workspace_id)
        self.audit = AuditRepository(db, workspace_id)

    def list(self) -> list[PluginRecord]:
        # Subapps use PluginRecord only as the FK owner of their manifest.
        # They are conversation artifacts, not user-installed extensions.
        return list(self.db.scalars(self.plugins.query().where(PluginRecord.plugin_type != "agent_subapp")))

    def toggle(self, plugin_id: str, payload: PluginToggleRequest) -> PluginRecord:
        plugin = self.plugins.require(plugin_id, "plugin")
        next_status = "enabled" if payload.enabled else "disabled"
        if payload.enabled and plugin.plugin_type == "trusted_component":
            # Imported components must retain an authorization matching the exact
            # immutable manifest and permission fingerprint. The local import
            # keeps the generic plugin registry independent of component schemas.
            from app.services.components import ComponentService

            next_status = ComponentService(
                self.db,
                self.workspace_id,
                self.actor_id,
            ).assert_can_enable(plugin)
        plugin.enabled = payload.enabled
        plugin.status = next_status
        self.audit.record(
            actor_id=self.actor_id,
            action="plugin.enable" if payload.enabled else "plugin.disable",
            resource_type="plugin",
            resource_id=plugin.id,
            details={"permissions": plugin.permissions, "status": plugin.status},
        )
        self.db.commit()
        self.db.refresh(plugin)
        return plugin


class MigrationService:
    def __init__(self, db: Session, workspace_id: str, actor_id: str) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.jobs = MigrationRepository(db, workspace_id)
        self.audit = AuditRepository(db, workspace_id)

    def list(self) -> list[MigrationJob]:
        return list(self.jobs.list())

    def preflight(self, payload: MigrationPreflightRequest) -> MigrationJob:
        if payload.resource_kind == "database" or payload.source_kind not in {"local", "local_files"}:
            raise AppError(
                409, "online_database_migration_required", "旧数据库迁移入口已禁用，请使用系统管理员在线迁移"
            )
        checks = [
            {
                "key": "source_readable",
                "status": "passed" if payload.source_kind == "sqlite" else "not_checked",
            },
            {"key": "target_adapter", "status": "missing" if payload.target_kind != "sqlite" else "passed"},
            {"key": "maintenance_window", "status": "required"},
            {"key": "dual_write", "status": "forbidden"},
        ]
        ready = all(item["status"] == "passed" for item in checks)
        job = self.jobs.add(
            MigrationJob(
                workspace_id=self.workspace_id,
                source_kind=payload.source_kind,
                target_kind=payload.target_kind,
                status="cutover_ready" if ready else "preflight_blocked",
                report={"checks": checks, "ready": ready, "data_copied": False},
            )
        )
        self.audit.record(
            actor_id=self.actor_id,
            action="migration.preflight",
            resource_type="migration_job",
            resource_id=job.id,
            outcome="success" if ready else "blocked",
        )
        self.db.commit()
        self.db.refresh(job)
        return job

    def start(self, job_id: str) -> None:
        job = self.jobs.require(job_id, "migration job")
        if job.source_kind not in {"local", "local_files"}:
            raise AppError(409, "online_database_migration_required", "旧数据库迁移入口已禁用")
        if job.status != "cutover_ready":
            raise AppError(409, "migration_not_ready", "Preflight is not ready; no data was copied")
        raise AppError(
            501,
            "migration_executor_not_configured",
            "This MVP exposes truthful preflight state but has no target migration executor",
        )


class AuditService:
    def __init__(self, db: Session, workspace_id: str, actor_id: str | None = None) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id or "system"
        self.audit = AuditRepository(db, workspace_id)

    def list(self, action: str | None = None) -> list[AuditEvent]:
        statement = select(AuditEvent).where(AuditEvent.workspace_id == self.workspace_id)
        if action:
            statement = statement.where(AuditEvent.action == action)
        return list(self.db.scalars(statement.order_by(AuditEvent.created_at.desc()).limit(200)).all())

    def delete(self, event_id: str) -> dict[str, str | None]:
        event = self.db.scalar(
            select(AuditEvent).where(
                AuditEvent.workspace_id == self.workspace_id,
                AuditEvent.id == event_id,
            )
        )
        if event is None:
            raise AppError(404, "not_found", "Audit event not found in this workspace")
        # Snapshot metadata before delete so the purge event stays useful without
        # re-storing the original details payload.
        snapshot = {
            "id": event.id,
            "action": event.action,
            "resource_type": event.resource_type,
            "resource_id": event.resource_id,
            "outcome": event.outcome,
            "deleted_created_at": event.created_at.isoformat() if event.created_at else None,
        }
        self.db.delete(event)
        self.db.flush()
        self.audit.record(
            actor_id=self.actor_id,
            action="audit.event_deleted",
            resource_type="audit_event",
            resource_id=event_id,
            details={
                "deleted_action": snapshot["action"],
                "deleted_resource_type": snapshot["resource_type"],
                "deleted_resource_id": snapshot["resource_id"],
                "deleted_outcome": snapshot["outcome"],
                "deleted_created_at": snapshot["deleted_created_at"],
            },
        )
        self.db.commit()
        return snapshot

    def delete_many(self, event_ids: list[str]) -> dict[str, int | list[str]]:
        unique_ids = list(dict.fromkeys(event_id for event_id in event_ids if event_id))
        if not unique_ids:
            raise AppError(422, "invalid_request", "At least one audit event id is required")
        if len(unique_ids) > 100:
            raise AppError(422, "invalid_request", "Cannot delete more than 100 audit events at once")
        events = list(
            self.db.scalars(
                select(AuditEvent).where(
                    AuditEvent.workspace_id == self.workspace_id,
                    AuditEvent.id.in_(unique_ids),
                )
            ).all()
        )
        found_ids = {event.id for event in events}
        missing = [event_id for event_id in unique_ids if event_id not in found_ids]
        if missing:
            raise AppError(
                404,
                "not_found",
                "One or more audit events were not found in this workspace",
                {"missing_ids": missing},
            )
        deleted_summaries = [
            {
                "id": event.id,
                "action": event.action,
                "resource_type": event.resource_type,
                "resource_id": event.resource_id,
                "outcome": event.outcome,
            }
            for event in events
        ]
        for event in events:
            self.db.delete(event)
        self.db.flush()
        self.audit.record(
            actor_id=self.actor_id,
            action="audit.events_deleted",
            resource_type="audit_event",
            resource_id=self.workspace_id,
            details={
                "count": len(deleted_summaries),
                "deleted_ids": [item["id"] for item in deleted_summaries],
                "actions": sorted({item["action"] for item in deleted_summaries}),
            },
        )
        self.db.commit()
        return {"deleted": len(deleted_summaries), "ids": [item["id"] for item in deleted_summaries]}
