"""Owner-only web controls for tasks originating in one specific IM conversation."""
from __future__ import annotations

from collections import defaultdict
from uuid import UUID

from fastapi import APIRouter, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import or_, select

from app.api.deps import CurrentWorkspace, DB
from app.api.routers.im import _require_personal_workspace
from app.core.errors import AppError
from app.domain.channel_task_models import ChannelTask
from app.domain.im_models import ChannelConversation, IMBinding
from app.domain.models import ChatSession, FileRecord, Project
from app.services import channel_tasks as core
from app.services.authorization import AuthorizationService

router = APIRouter(prefix="/im/hub/conversations/{conversation_id}/tasks", tags=["IM"])


class TaskAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: UUID
    expected_version: int = Field(ge=1)


class TaskRevision(TaskAction):
    goal: str = Field(min_length=1, max_length=16000)
    resources: list[str] | None = Field(default=None, max_length=40)


def _not_found():
    return AppError(404, "channel_task_not_found", "找不到此会话中的任务")


def _conversation(conversation_id, db, context):
    _require_personal_workspace(context)
    row = db.get(ChannelConversation, conversation_id)
    if (not row or row.hidden_from_hub or row.workspace_id != context.workspace_id
            or row.user_id != context.principal.user_id):
        raise _not_found()
    return row


def _query(conv):
    # Trust only stored origin; never accept workspace, owner, project, session,
    # platform destination, thread, or binding from the request body.
    return (select(ChannelTask)
            .join(IMBinding, ChannelTask.binding_id == IMBinding.id)
            .join(ChatSession, ChannelTask.session_id == ChatSession.id)
            .outerjoin(Project, (Project.id == ChannelTask.project_id) & (Project.workspace_id == conv.workspace_id))
            .where(ChannelTask.workspace_id == conv.workspace_id,
                   ChannelTask.owner_id == conv.user_id,
                   ChannelTask.conversation_id == conv.id,
                   ChannelTask.channel == conv.platform,
                   IMBinding.workspace_id == conv.workspace_id,
                   IMBinding.user_id == conv.user_id, IMBinding.connection == conv.connection,
                   ChatSession.workspace_id == conv.workspace_id, ChatSession.status == "active",
                   or_(ChannelTask.project_id.is_(None), Project.id.is_not(None) & Project.archived_at.is_(None)),
                   or_(ChatSession.project_id == ChannelTask.project_id,
                       ChatSession.project_id.is_(None) & ChannelTask.project_id.is_(None))))


def _permitted(rows, db, context, permission):
    authz = AuthorizationService(db, context.principal)
    sessions = authz.filter_accessible_ids(context.workspace, "session", [r.session_id for r in rows], permission)
    projects = authz.filter_accessible_ids(context.workspace, "project", [r.project_id for r in rows if r.project_id], permission)
    return [r for r in rows if r.session_id in sessions and (not r.project_id or r.project_id in projects)]


def _task(task_id, conv, db, context, permission):
    row = db.scalar(_query(conv).where(ChannelTask.id == task_id))
    if row is None or not _permitted([row], db, context, permission):
        raise _not_found()
    return row


def _referenced_ids(row):
    # Watch jobs can discover new in-conversation files without modifying the
    # explicit input list. Their retained result/notes can cite those files too.
    ids = {f for f in row.resources or [] if isinstance(f, str)}
    ids.update(a["file_id"] for a in row.artifacts or []
               if isinstance(a, dict) and isinstance(a.get("file_id"), str))
    notes = (row.checkpoint or {}).get("notes")
    if isinstance(notes, dict):
        ids.update(k for k in notes if isinstance(k, str))
    return ids


def _resource_names(rows, db, context):
    from app.services.channel_task_runner import channel_file_provenance

    scoped = defaultdict(list)
    for row in rows:
        scoped[(row.binding_id, row.session_id)].append(row)
    names = {}
    for key, group in scoped.items():
        ids = set().union(*(_referenced_ids(row) for row in group))
        names[key] = {}
        if not ids:
            continue
        origin = core.scope_for_task(group[0])
        granted = channel_file_provenance(origin).order_by(None)
        allowed = AuthorizationService(db, context.principal).filter_accessible_ids(
            context.workspace, "file", list(ids), "read")
        if allowed:
            names[key] = dict(db.execute(select(FileRecord.id, FileRecord.original_name)
                              .where(FileRecord.id.in_(allowed), FileRecord.id.in_(granted),
                                     FileRecord.workspace_id == context.workspace_id,
                                     FileRecord.lifecycle_status == "active",
                                     or_(FileRecord.created_by == origin.owner_id,
                                         FileRecord.created_by.is_(None)))).all())
    return names


def _summary(row, names):
    # A retained goal, result or checkpoint can quote the removed source. Keep only
    # harmless status/control metadata if we can no longer prove all source grants.
    restricted = not _referenced_ids(row).issubset(names)
    return {"id": row.id, "goal": "部分资料已不可用" if restricted else row.goal,
            "source_restricted": restricted, "status": row.status, "version": row.version,
            "delivery_status": row.delivery_status, "updated_at": row.updated_at,
            "watch_interval_seconds": row.watch_interval_seconds}


def _detail(row, conv, db, context):
    names = _resource_names([row], db, context)[(row.binding_id, row.session_id)]
    summary = _summary(row, names)
    resource_ids = list(dict.fromkeys(x for x in row.resources or [] if isinstance(x, str)))
    can_change = row.delivery_status != "sending" and (row.status in {"queued", "running", "watching", "blocked"}
                 or (row.status == "completed" and row.delivery_status == "pending"))
    notes = (row.checkpoint or {}).get("notes", {})
    return {**summary, "conversation_title": conv.title, "channel": conv.platform,
            "cycle": row.cycle, "result": "" if summary["source_restricted"] else row.result, "created_at": row.created_at,
            "resources": [{"id": i, "name": names[i]} for i in resource_ids if i in names],
            "completed_files": sum(i in notes and i in names for i in resource_ids) if isinstance(notes, dict) else 0,
            "can_change": can_change and bool(_permitted([row], db, context, "write"))}


@router.get("")
def list_channel_tasks(conversation_id: str, db: DB, context: CurrentWorkspace, limit: int = Query(50, ge=1, le=100)):
    conv = _conversation(conversation_id, db, context)
    rows = list(db.scalars(_query(conv).order_by(ChannelTask.updated_at.desc(), ChannelTask.id.desc()).limit(limit)))
    rows = _permitted(rows, db, context, "read")
    names = _resource_names(rows, db, context)
    return {"tasks": [_summary(row, names[(row.binding_id, row.session_id)]) for row in rows]}


@router.get("/{task_id}")
def get_channel_task(conversation_id: str, task_id: str, db: DB, context: CurrentWorkspace):
    conv = _conversation(conversation_id, db, context)
    return _detail(_task(task_id, conv, db, context, "read"), conv, db, context)


@router.patch("/{task_id}")
def revise_channel_task(conversation_id: str, task_id: str, body: TaskRevision, db: DB, context: CurrentWorkspace):
    conv = _conversation(conversation_id, db, context)
    row = _task(task_id, conv, db, context, "write")
    granted = _resource_names([row], db, context)[(row.binding_id, row.session_id)]
    if body.resources is None and not _referenced_ids(row).issubset(granted):
        raise AppError(422, "channel_task_sources_changed", "资料权限已变化，请重新选择保留的资料")
    if body.resources is not None and not set(body.resources).issubset(set(row.resources or []) & granted.keys()):
        raise AppError(422, "invalid_task_resources", "只能保留或移除本任务已有的资料")
    if not body.goal.strip():
        raise AppError(422, "empty_task_goal", "请填写任务目标")
    row, _ = core.revise_task(db, core.scope_for_task(row), task_id, event_id=f"web:revise:{task_id}:{body.request_id}",
                              goal=body.goal.strip(), resources=body.resources, expected_version=body.expected_version)
    return _detail(row, conv, db, context)


@router.post("/{task_id}/cancel")
def cancel_channel_task(conversation_id: str, task_id: str, body: TaskAction, db: DB, context: CurrentWorkspace):
    conv = _conversation(conversation_id, db, context)
    row = _task(task_id, conv, db, context, "write")
    row, _ = core.cancel_task(db, core.scope_for_task(row), task_id, event_id=f"web:cancel:{task_id}:{body.request_id}",
                              expected_version=body.expected_version)
    return _detail(row, conv, db, context)
