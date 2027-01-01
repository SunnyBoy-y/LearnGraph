"""Current authorization of raw chat fragments used as memory, not the user's chat UI."""
from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import and_, func, literal, or_, select, union_all

from app.core.errors import AppError
from app.core.security import Principal
from app.domain.memory_event_models import ConversationEpisode, MemoryDependency, MemorySearchDocument
from app.domain.models import ChatSession, MemoryEvidence, MemoryRecord, Message, Workspace, utc_now
from app.services.authorization import AuthorizationService
from app.services.memory_decisions import NO_STORE
from app.services.memory_governance import Owner, channel_permitted, digest, read_fence
from app.services.memory_safety import permitted_message_time, unsafe_memory_reason


class _MessageAccess:
    learning = False

    def __init__(self, db, workspace, actor, caller=None):
        self.db, self.workspace, self.actor, self.caller = db, workspace, actor, caller
        self.owner = Owner(workspace.tenant_id, workspace.id, actor)
        self.authorization = AuthorizationService(db, Principal(user_id=actor, username="", tenant_id=workspace.tenant_id, session_id=""))
        self.scope = read_fence(db, self.owner, caller, learning=self.learning)
        self.sessions = {}
        self.inputs = {}
        self.objects = {}
        if not self.scope or "workspace.read" not in self.authorization.workspace_permissions(workspace):
            self.scope = None
        elif caller and not self.session(caller, consumer=True):
            self.scope = None

    def session(self, key, *, consumer=False):
        if not self.scope or not key:
            return None
        if key not in self.sessions:
            row = self.db.get(ChatSession, key, populate_existing=True)
            if (not row or row.workspace_id != self.workspace.id or row.status == "deleted"
                    or not row.memory_enabled or not (row.memory_learning_enabled if self.learning else row.memory_recall_enabled)
                    or (self.learning and (key != self.caller or row.writeback_policy == "manual_only"))
                    or (key != self.caller and (row.parent_session_id or row.writeback_policy == "manual_only"
                                                or (row.context_capsule or {}).get("im_channel")))
                    or not channel_permitted(self.db, row, self.actor)
                    or not self.authorization.can_access_resource(self.workspace, "session", key, "read")
                    or not self.authorization.can_access_bindings(self.workspace, "read", project_id=row.project_id,
                                                                 goal_id=row.goal_id, graph_id=row.graph_id)):
                row = None
            self.sessions[key] = row
        row = self.sessions[key]
        if not row or (not consumer and not row.memory_learning_enabled):
            return None
        if self.caller and key != self.caller:
            caller = self.sessions.get(self.caller)
            if (caller is None or (caller.context_capsule or {}).get("im_channel")
                    or (row.project_id and row.project_id != caller.project_id)):
                return None
        return row

    def readable(self, items):
        """Check a bounded page, including parents of replies even if they fall outside it."""
        if not self.scope or not items:
            return []
        workspace = self.workspace.id
        rows = {m.id: m for m in items if m.workspace_id == workspace}
        missing = {m.parent_message_id for m in rows.values() if m.role == "assistant" and m.parent_message_id} - rows.keys()
        if missing:
            rows.update((m.id, m) for m in self.db.scalars(select(Message).where(
                Message.workspace_id == workspace, Message.id.in_(missing)).execution_options(populate_existing=True)))
        denied = set(self.db.scalars(union_all(
            select(MemoryEvidence.message_id).where(MemoryEvidence.workspace_id == workspace,
                MemoryEvidence.message_id.in_(rows), MemoryEvidence.deleted_at.is_not(None)),
            select(Message.id).where(Message.workspace_id == workspace, Message.id.in_(rows), ~permitted_message_time()),
        )))
        for root, version in self.db.execute(select(MemoryDependency.source, MemoryDependency.source_rev).where(
                MemoryDependency.workspace_id == workspace, MemoryDependency.tenant_id == self.owner.tenant_id,
                MemoryDependency.subject_user_id.in_((self.actor, "@workspace")), MemoryDependency.kind == "SUPPORTS",
                MemoryDependency.status == "revoked", MemoryDependency.source.in_(rows))):
            if str(rows[root].version) == version:
                denied.add(root)
        allowed = {}
        for item in rows.values():
            session = self.session(item.session_id)
            if (not session or item.id in denied or item.role not in ("user", "assistant") or item.status != "completed"
                    or (item.provider_trace or {}).get("voice_final") is False or NO_STORE.search(item.content or "")
                    or unsafe_memory_reason(item.content or "")):
                continue
            if item.role == "user" and not channel_permitted(self.db, session, self.actor, item):
                continue
            if item.role == "assistant" and (session.context_capsule or {}).get("im_channel") and not item.parent_message_id:
                continue
            allowed[item.id] = item
        result = []
        for item in items:
            if item.id not in allowed:
                continue
            if item.role == "assistant" and item.parent_message_id:
                parent = allowed.get(item.parent_message_id)
                if not parent or parent.role != "user" or parent.session_id != item.session_id:
                    continue
            result.append(item)
        return result


class LearningMessageAccess(_MessageAccess):
    """Only source messages in this session, never memory records or other history."""
    learning = True


class HistoryAccess(_MessageAccess):
    def remember(self, messages):
        for m in messages:
            self.inputs[m.id] = digest(m.session_id, m.role, m.version, m.content, m.parent_message_id)

    def snapshots(self, keys, *, timeline=None):
        """Reconstruct just the selected objects, never the management view or a cached tool response."""
        from app.services.memory_safety import (MemorySourceBatch, episode_access_sql, event_document_sql,
            origin_access_sql, recall_scope_sql, record_source_reason)
        if not self.scope or not keys:
            return {}
        def audience(model):
            return (model.workspace_id == self.workspace.id, model.tenant_id == self.owner.tenant_id,
                    or_(model.subject_user_id.is_(None), model.subject_user_id == self.actor))

        found = {}
        ids = [key for kind, key in keys if kind == "memory"]
        if ids:
            m, now = MemoryRecord, utc_now()
            rows = self.db.scalars(select(m).where(*audience(m), m.id.in_(ids), m.state == "active",
                m.ledger_status == "active", m.lifecycle_status == "active", m.deleted_at.is_(None),
                m.content_destroyed_at.is_(None), m.auto_recall_suppressed.is_(False),
                or_(m.valid_until.is_(None), m.valid_until > now), or_(m.valid_from.is_(None), m.valid_from <= now),
                recall_scope_sql(session_id=self.caller), origin_access_sql(self.db, self.actor, self.workspace.id))
                .execution_options(populate_existing=True)).all()
            batch = MemorySourceBatch(self.db, rows, history_allowed=True)
            for row in rows:
                rev = batch.revisions.get(row.id)
                source = row.conversation_id or row.session_id
                if (not rev or not rev.content or (source and not self.session(source))
                        or record_source_reason(self.db, row, rev.content, batch=batch)):
                    continue
                if timeline is not None:
                    timeline["memory", row.id] = (row.revision, row.title, rev.content, row.event_at,
                        row.temporal_status, row.structured_payload, row.valid_from, row.valid_until)
                evidence = [batch.evidence.get((row.workspace_id, key)) for key in row.evidence_ids or []]
                found["memory", row.id] = digest(row.revision, row.title, rev.content, row.event_at, row.temporal_status,
                    row.valid_from, row.valid_until, row.source_ids,
                    row.structured_payload, [(e.id, e.source_id, e.source_kind, e.authorship, e.message_id, e.file_id,
                        e.content_hash, e.excerpt, e.deleted_at, e.profile_eligible, e.derived_from) for e in evidence if e])
        ids = [key for kind, key in keys if kind == "event"]
        if ids:
            d = MemorySearchDocument
            for row in self.db.scalars(select(d).where(*audience(d), d.target_id.in_(ids), d.target_type == "memory",
                    ~select(MemoryRecord.id).where(MemoryRecord.id == d.target_id).exists(),
                    or_((d.status == "active") & event_document_sql(), event_document_sql(history=True)))
                    .execution_options(populate_existing=True)):
                if (row.conversation_id and row.conversation_id != self.caller) or unsafe_memory_reason(row.subject + "\n" + row.content):
                    continue
                at = row.event_at or row.valid_from or row.created_at
                if timeline is not None:
                    timeline["event", row.target_id] = (row.target_version, row.subject, row.content, at,
                        (row.metadata_json or {}).get("temporal_status", "timeless"), row.metadata_json, row.valid_from, row.valid_until)
                found["event", row.target_id] = digest(row.source_event_id, row.status, row.subject, row.content,
                    row.metadata_json, at, row.valid_from, row.valid_until)
        ids = [key for kind, key in keys if kind == "episode"]
        if ids:
            e = ConversationEpisode
            for row in self.db.scalars(select(e).where(*audience(e), e.id.in_(ids), e.status.in_(("open", "closed")),
                    episode_access_sql(self.db, conversation_id=self.caller)).execution_options(populate_existing=True)):
                if not self.session(row.conversation_id) or unsafe_memory_reason(row.title + "\n" + row.summary):
                    continue
                refs = set(row.source_message_refs_json or [])
                roots = self.db.scalars(select(Message).where(Message.id.in_(refs), Message.session_id == row.conversation_id,
                    Message.workspace_id == self.workspace.id).execution_options(populate_existing=True)).all() if refs else []
                if len(self.readable(roots)) != len(refs):
                    continue
                found["episode", row.id] = digest(row.head_event_id, row.conversation_id, row.title, row.summary,
                    row.started_at, row.ended_at, sorted((m.id, m.version, m.content) for m in roots))
        return found

    def timeline(self, window, limit):
        from app.services.memory_occurrence import temporal_metadata, utc_datetime
        from app.services.memory_safety import recall_scope_sql
        m, d = MemoryRecord, MemorySearchDocument
        # SQL can exclude definite misses. Keep overlapping intervals and offset-bearing
        # expressions for the same UTC comparison as the ordinary occurrence view.
        def candidates(kind, model, key, at, payload):
            stmt = select(literal(kind).label("kind"), key.label("key"), at.label("at")).where(
                model.tenant_id == self.owner.tenant_id, model.workspace_id == self.workspace.id,
                or_(model.subject_user_id.is_(None), model.subject_user_id == self.actor))
            temporal = payload["temporal_semantics"]
            if window.start_at:
                stmt = stmt.where(or_(at >= window.start_at, temporal["end_at"].as_string().is_not(None),
                                      at.is_(None) & temporal["start_at"].as_string().is_not(None)))
            if window.end_at:
                stmt = stmt.where(or_(at.is_(None), at < window.end_at))
            return stmt
        rows = union_all(candidates("memory", m, m.id, m.event_at, m.structured_payload).where(
                m.state == "active", recall_scope_sql(session_id=self.caller)),
            candidates("event", d, d.target_id, func.coalesce(d.event_at, d.valid_from, d.created_at), d.metadata_json).where(
                d.target_type == "memory", d.status.in_(("active", "historical")),
                ~select(m.id).where(m.id == d.target_id).exists())).subquery()
        query = select(rows.c.kind, rows.c.key).order_by(rows.c.at.desc().nulls_last(), rows.c.key.desc())
        selected = []
        for keys in self.db.execute(query.execution_options(yield_per=64)).partitions(64):
            items = {}
            current = self.snapshots(keys, timeline=items)
            for key in keys:
                if key not in current:
                    continue
                revision, title, content, at, status, payload, start, end = items[key]
                if (status in {"cancelled", "rescheduled", "lapsed_unverified", "expired"}
                        or not window.matches_memory(at, temporal_metadata(payload))):
                    continue
                self.objects[tuple(key)] = current[key]
                selected.append(dict(id=key.key, revision=revision, title=title, content=content,
                    temporal_status=status, event_at=utc_datetime(at).isoformat() if at else None,
                    valid_from=utc_datetime(start).isoformat() if start else None,
                    valid_until=utc_datetime(end).isoformat() if end else None))
                if len(selected) == limit:
                    return selected
        return selected

    def walk(self, statement, *, backward=True, anchor=None, page_size=64):
        at, key = Message.created_at, Message.id
        cursor = (anchor.created_at, anchor.id) if anchor else None
        while True:
            query = statement
            if cursor:
                t, k = cursor
                query = query.where(or_(at < t, and_(at == t, key < k)) if backward else
                                    or_(at > t, and_(at == t, key > k)))
            order = (at.desc(), key.desc()) if backward else (at, key)
            page = self.db.scalars(query.order_by(*order).limit(page_size).execution_options(populate_existing=True)).all()
            yield from self.readable(page)
            if len(page) < page_size:
                return
            cursor = page[-1].created_at, page[-1].id

    def metadata(self):
        if not self.inputs and not self.objects:
            return {}
        data = {"messages": self.inputs, "objects": [[*key, value] for key, value in self.objects.items()]}
        return {"_history_check": [self.caller, self.scope, data]}


@dataclass(frozen=True)
class HistoryInputs:
    inputs: dict

    def current(self, db, owner, session_id):
        workspace = db.get(Workspace, owner.workspace_id, populate_existing=True)
        if not workspace or workspace.tenant_id != owner.tenant_id:
            return False
        access = HistoryAccess(db, workspace, owner.subject_user_id, session_id)
        objects = {(kind, key): value for kind, key, value in self.inputs["objects"]}
        if not access.scope or access.snapshots(objects) != objects:
            return False
        keys = list(self.inputs["messages"])
        for i in range(0, len(keys), 128):
            page = db.scalars(select(Message).where(Message.workspace_id == workspace.id,
                Message.id.in_(keys[i:i+128])).execution_options(populate_existing=True)).all()
            access.remember(access.readable(page))
        return access.inputs == self.inputs["messages"]


def require_source(access, key):
    if not access.session(key):
        raise AppError(404, "session_not_found", "Session not found")
