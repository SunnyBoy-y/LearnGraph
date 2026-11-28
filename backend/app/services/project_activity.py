"""Helpers for updating Project.last_activity_at on intentional user actions."""

from __future__ import annotations

from datetime import datetime, timezone
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.domain.models import Project, WorkspaceSetting


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _as_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def touch_project_activity(
    db: Session,
    workspace_id: str,
    *,
    project_id: str | None = None,
    graph_id: str | None = None,
    goal_id: str | None = None,
    at: datetime | None = None,
) -> None:
    """Record intentional user activity for matching active projects.

    System background work (memory extraction, scheduled tasks, model streaming)
    and passive reads (opening a project/session, refreshing) must NOT call this.
    """
    timestamp = _as_utc(at) or _utcnow()
    target_ids: set[str] = set()
    if project_id:
        target_ids.add(project_id)

    if graph_id:
        for pid in db.scalars(
            select(Project.id).where(
                Project.workspace_id == workspace_id,
                Project.status != "archived",
                Project.primary_graph_id == graph_id,
            )
        ):
            target_ids.add(pid)
        mapping = db.scalar(
            select(WorkspaceSetting.value).where(
                WorkspaceSetting.workspace_id == workspace_id,
                WorkspaceSetting.key == f"learning.graph-folder.{graph_id}",
            )
        )
        if isinstance(mapping, str) and mapping:
            target_ids.add(mapping)

    if goal_id:
        for pid in db.scalars(
            select(Project.id).where(
                Project.workspace_id == workspace_id,
                Project.status != "archived",
                Project.primary_goal_id == goal_id,
            )
        ):
            target_ids.add(pid)

    if not target_ids:
        return

    projects = db.scalars(
        select(Project).where(
            Project.workspace_id == workspace_id,
            Project.id.in_(target_ids),
            Project.status != "archived",
        )
    ).all()
    for project in projects:
        current = _as_utc(project.last_activity_at)
        if current is None or current < timestamp:
            project.last_activity_at = timestamp
