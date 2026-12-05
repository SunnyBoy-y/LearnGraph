"""Workspace-local search. Only display text is searched; provider traces stay private."""
from __future__ import annotations

from sqlalchemy import case, func, or_, select, text
from sqlalchemy.orm import Session

from app.api.deps import WorkspaceContext
from app.domain.models import ChatSession, FileRecord, FileTextChunk, Message
from app.domain.schemas.workspace_search import SearchKind, WorkspaceSearchHit, WorkspaceSearchPage
from app.services.authorization import AuthorizationService


def excerpt(text_value: str, query: str, size: int = 180) -> str:
    text_value = " ".join(text_value.split())
    position = text_value.lower().find(query.lower()) if query else 0
    start = max(0, position - 50)
    return ("…" if start else "") + text_value[start:start + size] + ("…" if len(text_value) > start + size else "")


def _fts_trigram_query(query: str) -> str | None:
    """Build a safe FTS5 trigram phrase query for >=3 char inputs without SQL LIKE wildcards."""
    if len(query) < 3 or any(ch in query for ch in ('%', '_', '\x00')):
        return None
    return '"' + query.replace('"', '""') + '"'


def _accessible_batch(
    db: Session,
    auth: AuthorizationService,
    workspace,
    resource_type: str,
    candidate_ids: list[str],
    *,
    cache: dict[str, bool],
) -> set[str]:
    """Filter candidate IDs through AuthorizationService without pre-fetching the whole workspace."""
    pending = [item for item in dict.fromkeys(candidate_ids) if item not in cache]
    if pending:
        allowed = auth.filter_accessible_ids(workspace, resource_type, pending, "read")
        for item in pending:
            cache[item] = item in allowed
    return {item for item in candidate_ids if cache.get(item, False)}


def search_workspace(
    db: Session, context: WorkspaceContext, query: str, kind: SearchKind,
    *, offset: int = 0, limit: int = 20,
) -> WorkspaceSearchPage:
    query = query.strip()
    workspace_id = context.workspace_id
    auth = AuthorizationService(db, context.principal)
    target_count = offset + limit + 1
    is_sqlite = bool(db.bind and db.bind.dialect.name == "sqlite")

    escaped = query.lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")

    def matches(column):
        return func.lower(column).like(f"%{escaped}%", escape="\\")

    def ordered(statement, model):
        return statement.order_by(
            case((func.lower(model.id) == query.lower(), 0), else_=1),
            model.updated_at.desc(),
            model.id,
        )

    session_acl_cache: dict[str, bool] = {}
    file_acl_cache: dict[str, bool] = {}
    hits: list[WorkspaceSearchHit] = []

    if kind in {"all", "session"}:
        statement = select(
            ChatSession.id, ChatSession.title, ChatSession.updated_at,
        ).where(ChatSession.workspace_id == workspace_id)
        if query:
            statement = statement.where(or_(matches(ChatSession.id), matches(ChatSession.title)))
        statement = ordered(statement, ChatSession)

        batch_offset = 0
        batch_size = max(target_count * 2, 50)
        collected_sessions: list[tuple[str, str, object]] = []
        while len(collected_sessions) < target_count:
            batch = list(db.execute(statement.offset(batch_offset).limit(batch_size)).all())
            if not batch:
                break
            allowed = _accessible_batch(
                db, auth, context.workspace, "session", [sid for sid, _, _ in batch], cache=session_acl_cache,
            )
            for sid, title, updated_at in batch:
                if sid in allowed:
                    collected_sessions.append((sid, title, updated_at))
                    if len(collected_sessions) >= target_count:
                        break
            if len(batch) < batch_size:
                break
            batch_offset += batch_size

        for sid, title, updated_at in collected_sessions:
            by_id = bool(query and query.lower() in sid.lower())
            hits.append(WorkspaceSearchHit(
                kind="session", id=sid, title=title or "新会话",
                snippet=f"会话 ID：{sid}" if by_id else "",
                session_id=sid, updated_at=updated_at,
                match_field="id" if by_id else "title",
            ))

    if query and kind in {"all", "message"}:
        fts_phrase = _fts_trigram_query(query) if is_sqlite else None
        fts_candidate_ids: list[str] | None = None
        if fts_phrase is not None:
            try:
                fts_rows = db.execute(
                    text(
                        "SELECT message_id FROM session_messages_fts "
                        "WHERE session_messages_fts MATCH :query AND workspace_id = :workspace_id "
                        "LIMIT :fts_limit"
                    ),
                    {"query": fts_phrase, "workspace_id": workspace_id, "fts_limit": max(target_count * 10, 500)},
                ).scalars().all()
                fts_candidate_ids = [str(mid) for mid in fts_rows]
            except Exception:
                fts_candidate_ids = None

        if fts_candidate_ids is not None:
            # FTS5 trigram matches message content; also check exact/substring id match.
            id_matches = list(db.scalars(
                select(Message.id).where(
                    Message.workspace_id == workspace_id,
                    Message.role.in_(["user", "assistant"]),
                    matches(Message.id),
                ).limit(target_count * 2)
            ).all())
            merged_ids = list(dict.fromkeys([*id_matches, *fts_candidate_ids]))
            if merged_ids:
                statement = select(
                    Message.id, Message.session_id, Message.updated_at, Message.content, ChatSession.title,
                ).join(
                    ChatSession, ChatSession.id == Message.session_id,
                ).where(
                    Message.workspace_id == workspace_id,
                    Message.id.in_(merged_ids),
                    Message.role.in_(["user", "assistant"]),
                    or_(matches(Message.id), matches(Message.content)),
                )
                statement = ordered(statement, Message)
                rows = list(db.execute(statement).all())
            else:
                rows = []
            allowed_sessions = _accessible_batch(
                db, auth, context.workspace, "session", [row[1] for row in rows], cache=session_acl_cache,
            ) if rows else set()
            collected_messages = [row for row in rows if row[1] in allowed_sessions][:target_count]
        else:
            statement = select(
                Message.id, Message.session_id, Message.updated_at, Message.content, ChatSession.title,
            ).join(
                ChatSession, ChatSession.id == Message.session_id,
            ).where(
                Message.workspace_id == workspace_id,
                Message.role.in_(["user", "assistant"]),
                or_(matches(Message.id), matches(Message.content)),
            )
            statement = ordered(statement, Message)
            batch_offset = 0
            batch_size = max(target_count * 2, 50)
            collected_messages = []
            while len(collected_messages) < target_count:
                batch = list(db.execute(statement.offset(batch_offset).limit(batch_size)).all())
                if not batch:
                    break
                allowed_sessions = _accessible_batch(
                    db, auth, context.workspace, "session", [row[1] for row in batch], cache=session_acl_cache,
                )
                for row in batch:
                    if row[1] in allowed_sessions:
                        collected_messages.append(row)
                        if len(collected_messages) >= target_count:
                            break
                if len(batch) < batch_size:
                    break
                batch_offset += batch_size

        for msg_id, session_id, updated_at, content, title in collected_messages:
            by_id = query.lower() in msg_id.lower()
            hits.append(WorkspaceSearchHit(
                kind="message", id=msg_id, title=title or "新会话",
                snippet=(f"消息 ID：{msg_id} · " if by_id else "") + excerpt(content, query),
                session_id=session_id, updated_at=updated_at,
                match_field="id" if by_id else "content",
            ))

    if query and kind in {"all", "file"}:
        # 1) Match by file id or original_name directly on FileRecord (no chunk subquery).
        name_stmt = ordered(
            select(FileRecord.id, FileRecord.original_name, FileRecord.updated_at).where(
                FileRecord.workspace_id == workspace_id,
                FileRecord.lifecycle_status == "active",
                or_(matches(FileRecord.id), matches(FileRecord.original_name)),
            ),
            FileRecord,
        )
        direct_files = list(db.execute(name_stmt.limit(target_count * 2)).all())
        matched_snippets: dict[str, str] = {}
        candidate_files: dict[str, tuple[str, str, object]] = {
            fid: (fid, name, updated_at) for fid, name, updated_at in direct_files
        }

        # 2) Match by active chunk content using FTS5 trigram index when available.
        fts_phrase = _fts_trigram_query(query) if is_sqlite else None
        fts_chunk_ids: list[str] | None = None
        if fts_phrase is not None:
            try:
                fts_rows = db.execute(
                    text(
                        "SELECT chunk_id FROM document_chunks_fts "
                        "WHERE document_chunks_fts MATCH :query AND workspace_id = :workspace_id "
                        "LIMIT :fts_limit"
                    ),
                    {"query": fts_phrase, "workspace_id": workspace_id, "fts_limit": max(target_count * 10, 500)},
                ).scalars().all()
                fts_chunk_ids = [str(cid) for cid in fts_rows]
                if not fts_chunk_ids:
                    has_fts = db.execute(
                        text(
                            "SELECT 1 FROM document_chunks_fts "
                            "WHERE workspace_id = :workspace_id LIMIT 1"
                        ),
                        {"workspace_id": workspace_id},
                    ).first()
                    if has_fts is None:
                        fts_chunk_ids = None
            except Exception:
                fts_chunk_ids = None

        chunk_rows: list[tuple[str, str, object, str]] = []
        if fts_chunk_ids is None or fts_chunk_ids:
            chunk_stmt = (
                select(FileRecord.id, FileRecord.original_name, FileRecord.updated_at, FileTextChunk.content)
                .join(FileTextChunk, FileTextChunk.file_id == FileRecord.id)
                .where(
                    FileRecord.workspace_id == workspace_id,
                    FileRecord.lifecycle_status == "active",
                    FileTextChunk.workspace_id == workspace_id,
                    FileTextChunk.lifecycle_status == "active",
                    or_(
                        FileTextChunk.document_revision_id == FileRecord.active_revision_id,
                        FileTextChunk.document_revision_id.is_(None) & FileRecord.active_revision_id.is_(None),
                    ),
                    matches(FileTextChunk.content),
                )
            )
            if fts_chunk_ids is not None:
                chunk_stmt = chunk_stmt.where(FileTextChunk.id.in_(fts_chunk_ids))
            chunk_rows = list(
                db.execute(
                    chunk_stmt.order_by(FileRecord.updated_at.desc(), FileRecord.id, FileTextChunk.ordinal)
                    .limit(target_count * 4)
                ).all()
            )
        for fid, name, updated_at, chunk_text in chunk_rows:
            candidate_files.setdefault(fid, (fid, name, updated_at))
            matched_snippets.setdefault(fid, chunk_text)

        ordered_candidates = sorted(
            candidate_files.values(),
            key=lambda f: (
                0 if f[0].lower() == query.lower() else 1,
                -f[2].timestamp(),
                f[0],
            ),
        )
        allowed_files = _accessible_batch(
            db, auth, context.workspace, "file", [f[0] for f in ordered_candidates], cache=file_acl_cache,
        ) if ordered_candidates else set()

        collected_files = [f for f in ordered_candidates if f[0] in allowed_files][:target_count]
        for fid, name, updated_at in collected_files:
            by_id = query.lower() in fid.lower()
            by_title = query.lower() in name.lower()
            text_snippet = matched_snippets.get(fid, "")
            hits.append(WorkspaceSearchHit(
                kind="file", id=fid, title=name,
                snippet=f"文件 ID：{fid}" if by_id else excerpt(text_snippet, query),
                updated_at=updated_at,
                match_field="id" if by_id else "title" if by_title else "content",
            ))

    hits.sort(key=lambda hit: (
        0 if hit.id.lower() == query.lower() else 1,
        -hit.updated_at.timestamp(), hit.kind, hit.id,
    ))
    items = hits[offset:offset + limit]
    return WorkspaceSearchPage(items=items, has_more=len(hits) > offset + limit, next_offset=offset + len(items))
