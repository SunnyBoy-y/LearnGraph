"""Serialize native ORM input publication with goal settlement, not intent order."""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import inspect, select, update

_GOAL_STATUSES = ("queued", "running", "pausing", "blocked", "paused", "failed", "budget_exhausted")
_MESSAGE_FIELDS = ("workspace_id", "session_id", "created_at", "role", "status", "content", "parts", "version", "provider_trace")
_QUEUED_FIELDS = ("workspace_id", "session_id", "status", "content", "payload_json")


def _utc(value):
    if not isinstance(value, datetime):
        return None
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _message_input(values):
    trace = values["provider_trace"] if isinstance(values["provider_trace"], dict) else {}
    origin = trace.get("turn_origin")
    if (values["role"] != "user" or values["status"] != "completed"
            or isinstance(origin, dict) and origin.get("kind") in {"goal_start", "goal_continuation"}):
        return None
    created = _utc(values["created_at"])
    if created is None:
        return None
    return (values["workspace_id"], values["session_id"], created, values["content"], values["parts"],
            values["version"], trace.get("ui_context") if isinstance(trace.get("ui_context"), str) else "")


def _queued_input(values):
    if values["status"] not in {"queued", "dispatching"}:
        return None
    return (values["workspace_id"], values["session_id"], None, values["status"], values["content"], values["payload_json"])


def fence_pending_goal_inputs(db, instances=None) -> None:
    # Most flushes contain no session input. Avoid schema work and domain imports there.
    collections = (instances,) if instances else (db.new, db.dirty, db.deleted)
    objects = [obj for collection in collections for obj in collection
               if type(obj).__name__ in {"Message", "QueuedChatTurn"}]
    if not objects:
        return
    from app.domain.models import ChatGoalRun, Message, utc_now
    from app.domain.queued_turn_models import QueuedChatTurn

    scopes = {}
    for obj in objects:
        if isinstance(obj, Message):
            fields, projection = _MESSAGE_FIELDS, _message_input
        elif isinstance(obj, QueuedChatTurn):
            fields, projection = _QUEUED_FIELDS, _queued_input
        else:
            continue
        state = inspect(obj)
        new, deleted = obj in db.new, obj in db.deleted
        if isinstance(obj, Message):
            if obj.role != "user" and (new or not state.attrs.role.history.has_changes()):
                continue
            trace = obj.provider_trace if isinstance(obj.provider_trace, dict) else {}
            origin = trace.get("turn_origin")
            if (isinstance(origin, dict) and origin.get("kind") in {"goal_start", "goal_continuation"}
                    and (new or not state.attrs.provider_trace.history.has_changes())):
                continue
        if not new and not deleted and not any(state.attrs[key].history.has_changes() for key in fields):
            continue
        before = None
        if not new:
            stored = db.execute(select(*(getattr(type(obj), key) for key in fields)).where(type(obj).id == obj.id)).mappings().first()
            before = projection(stored) if stored is not None else None
        after = None
        if not deleted:
            values = {key: getattr(obj, key) for key in fields}
            if new:
                if isinstance(obj, Message):
                    if values["status"] is None:
                        values["status"] = "completed"
                    if values["created_at"] is None:
                        obj.created_at = values["created_at"] = utc_now()
                elif values["status"] is None:
                    values["status"] = "queued"
            after = projection(values)
        if before == after:
            continue
        for candidate in (before, after):
            if candidate is None:
                continue
            workspace, session, created = candidate[:3]
            if not workspace or not session:
                continue
            key = (workspace, session)
            if key not in scopes:
                scopes[key] = created
            elif scopes[key] is not None:
                scopes[key] = None if created is None else max(scopes[key], created)
    if not scopes or not inspect(db.connection()).has_table(ChatGoalRun.__tablename__):
        return
    # Stable goal order also covers the uncommon move between two sessions.
    for (workspace, session), created in sorted(scopes.items()):
        conditions = [ChatGoalRun.workspace_id == workspace, ChatGoalRun.session_id == session,
                      ChatGoalRun.status.in_(_GOAL_STATUSES)]
        if created is not None:
            conditions.append(ChatGoalRun.created_at <= created)
        db.execute(update(ChatGoalRun).where(*conditions).values(
            status=ChatGoalRun.status, updated_at=ChatGoalRun.updated_at,
        ).execution_options(synchronize_session=False))
