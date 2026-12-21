"""Resolve a project's or conversation family's shared file directory."""

from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session, aliased

from app.core.errors import AppError
from app.domain.models import ChatSession


@dataclass(frozen=True)
class SessionFileScope:
    key: str
    session_ids: tuple[str, ...]


def resolve_project_file_scope(
    db: Session, workspace_id: str, project_id: str,
) -> SessionFileScope:
    parent = aliased(ChatSession)
    seeds = select(ChatSession.id).where(
        ChatSession.workspace_id == workspace_id,
        ChatSession.project_id == project_id,
        ~select(parent.id).where(
            parent.workspace_id == workspace_id,
            parent.id == ChatSession.parent_session_id,
        ).exists(),
    )
    family = seeds.cte("file_scope_sessions", recursive=True)
    family = family.union(
        select(ChatSession.id).join(family, ChatSession.parent_session_id == family.c.id)
        .where(ChatSession.workspace_id == workspace_id)
    )
    return SessionFileScope(f"project:{project_id}", tuple(db.scalars(select(family.c.id)).all()))


def resolve_session_file_scope(
    db: Session, workspace_id: str, session_id: str,
) -> SessionFileScope:
    """Children inherit their root's directory; project roots share a directory.

    Keep entries attached to their source session, including legacy entries.
    Parent links outside this workspace are never followed.
    """
    if session_id.startswith("project:"):
        return resolve_project_file_scope(db, workspace_id, session_id.removeprefix("project:"))
    current_id = session_id
    seen: set[str] = set()
    root = None
    while current_id:
        if current_id in seen:
            raise AppError(409, "session_parent_cycle", "Session parent chain contains a cycle")
        seen.add(current_id)
        current = db.execute(
            select(ChatSession.id, ChatSession.parent_session_id, ChatSession.project_id)
            .where(ChatSession.workspace_id == workspace_id, ChatSession.id == current_id)
        ).first()
        if current is None:
            break
        root = current
        current_id = current.parent_session_id

    if root is None:
        return SessionFileScope(session_id, (session_id,))

    if root.project_id:
        return resolve_project_file_scope(db, workspace_id, root.project_id)
    seeds = select(ChatSession.id).where(ChatSession.workspace_id == workspace_id, ChatSession.id == root.id)
    key = root.id
    family = seeds.cte("file_scope_sessions", recursive=True)
    family = family.union(
        select(ChatSession.id).join(family, ChatSession.parent_session_id == family.c.id)
        .where(ChatSession.workspace_id == workspace_id)
    )
    return SessionFileScope(key, tuple(db.scalars(select(family.c.id)).all()))
