"""Scan managed local objects using live references, never historical put counts."""
from collections import Counter
from datetime import timedelta
from hashlib import sha256
from uuid import uuid4

from sqlalchemy import select, text

from app.core.errors import AppError
from app.domain.extension_models import SkillPackageFile
from app.domain.models import (
    ChatSession, ContentBlob, ExternalAcquisitionFile, FileRecord, Message, Project,
    SandboxJob, SessionWorkspaceEntry, SubAppBundleFile, utc_now,
)
from app.domain.queued_turn_models import QueuedChatTurn
from app.domain.sandbox_checkpoint_models import SandboxFileCheckpoint
from app.providers.local.storage import LocalObjectStorageProvider
from app.providers.storage_factory import object_storage_provider
from app.repositories.audit import AuditRepository
from app.services.authorization import AuthorizationService


class LibraryCleanup:
    def __init__(self, db, context, settings):
        self.db = db
        self.context = context
        self.workspace = context.workspace_id
        self.actor = context.principal.user_id
        self.storage = object_storage_provider(db, self.workspace, settings)
        if not isinstance(self.storage, LocalObjectStorageProvider):
            raise AppError(409, 'cleanup_storage', '当前仅支持扫描本地文件存储')

    def _values(self, model, column, *conditions):
        return self.db.scalars(select(column).where(model.workspace_id == self.workspace, *conditions))

    def _eligible_sessions(self):
        sessions = {row.id: row for row in self.db.execute(select(
            ChatSession.id, ChatSession.parent_session_id, ChatSession.project_id, ChatSession.title,
        ).where(ChatSession.workspace_id == self.workspace))}
        projects = dict(self.db.execute(select(Project.id, Project.local_path).where(
            Project.workspace_id == self.workspace,
        )).all())
        auth = AuthorizationService(self.db, self.context.principal)
        writable = auth.filter_accessible_ids(self.context.workspace, 'session', list(sessions), 'write')
        editable = auth.filter_accessible_ids(self.context.workspace, 'project', list(projects), 'write')
        busy = set(self._values(SandboxJob, SandboxJob.chat_session_id,
            SandboxJob.status.not_in(('CANCELLED', 'FAILED', 'PARTIAL', 'SUCCEEDED', 'TIMED_OUT'))))
        busy.update(self._values(Message, Message.session_id,
            Message.status.in_(('streaming', 'running', 'pending', 'queued', 'generating'))))
        busy.update(self._values(QueuedChatTurn, QueuedChatTurn.session_id,
            QueuedChatTurn.status.in_(('queued', 'claimed', 'dispatching', 'running'))))
        scopes = {}
        for session in sessions.values():
            root = session
            seen = set()
            while root.parent_session_id in sessions and root.id not in seen:
                seen.add(root.id)
                root = sessions[root.parent_session_id]
            if root.id in seen or root.id not in writable:
                busy.add(session.id)
            if root.project_id and (root.project_id not in editable or projects.get(root.project_id)):
                busy.add(session.id)
            scopes[session.id] = ('project', root.project_id) if root.project_id else ('session', root.id)
        blocked = {scopes[sid] for sid in busy if sid in scopes}
        return {sid: sessions[sid].title for sid in writable if sid in scopes and scopes[sid] not in blocked}

    def _scan(self):
        sessions = self._eligible_sessions()
        cutoff = utc_now() - timedelta(days=7)
        protected = set()
        for model, column in (
            (FileRecord, FileRecord.sha256), (SkillPackageFile, SkillPackageFile.blob_sha256),
            (SubAppBundleFile, SubAppBundleFile.blob_sha256),
            (ExternalAcquisitionFile, ExternalAcquisitionFile.sha256),
            (SandboxFileCheckpoint, SandboxFileCheckpoint.pre_blob_sha256),
            (SandboxFileCheckpoint, SandboxFileCheckpoint.post_blob_sha256),
        ):
            protected.update(self._values(model, column))
        refs = Counter(self._values(SessionWorkspaceEntry, SessionWorkspaceEntry.blob_sha256))
        entry = SessionWorkspaceEntry
        candidates = {}
        for row in self.db.scalars(select(entry).where(
            entry.workspace_id == self.workspace, entry.owner_user_id == self.actor,
            entry.role == 'work', entry.source.in_(('agent', 'agent_write')),
            entry.file_id.is_(None), entry.updated_at < cutoff,
        )):
            if (row.chat_session_id in sessions and refs[row.blob_sha256] == 1
                    and not row.path.startswith(('inputs/', 'outputs/'))):
                candidates[row.blob_sha256] = row
        owner = self.context.workspace.owner_user_id == self.actor
        shared_keys = set(self.db.scalars(select(ContentBlob.object_key).where(
            ContentBlob.workspace_id != self.workspace,
            ContentBlob.object_key.startswith(f'blobs/{self.workspace[:8]}/'),
        )))
        shared_keys.update(self.db.scalars(select(FileRecord.object_key).where(
            FileRecord.object_key.startswith(f'blobs/{self.workspace[:8]}/'),
        )))
        for blob in self.db.scalars(select(ContentBlob).where(
            ContentBlob.workspace_id == self.workspace, ContentBlob.updated_at < cutoff,
        )):
            digest = blob.sha256
            row = candidates.get(digest)
            if digest in protected or (not row and (refs[digest] or not owner)):
                continue
            if blob.object_key in shared_keys or blob.object_key != f'blobs/{self.workspace[:8]}/{digest[:2]}/{digest}':
                continue
            path = self.storage.root / blob.object_key
            if path.resolve() != path or not path.is_file():
                continue
            stat = path.stat()
            if stat.st_size != blob.size_bytes or stat.st_nlink != 1:
                continue
            identity = (blob.id, digest, blob.updated_at, stat.st_mtime_ns,
                        row.id if row else None, row.updated_at if row else None, row.path if row else None)
            item = dict(id=sha256(str(identity).encode()).hexdigest(),
                        kind='work' if row else 'orphan', size_bytes=blob.size_bytes,
                        name=row.path if row else f'历史缓存 · {digest[:10]}',
                        session=sessions[row.chat_session_id] if row else None)
            yield item, row, blob, path

    def scan(self):
        return sorted((item for item, *_ in self._scan()), key=lambda item: -item['size_bytes'])

    def clean(self, ids):
        # Serialize the final reference check with writes, including checkpoint
        # inserts that have no FK to content_blobs. Keep files recoverable until commit.
        if self.db.get_bind().dialect.name == 'sqlite':
            self.db.execute(text('UPDATE content_blobs SET ref_count=ref_count WHERE 0'))
        else:
            self.db.execute(text('LOCK TABLE content_blobs, files, session_workspace_entries, '
                                 'skill_package_files, subapp_bundle_files, external_acquisition_files, '
                                 'sandbox_file_checkpoints IN SHARE ROW EXCLUSIVE MODE'))
        wanted = set(ids)
        selected = [match for match in self._scan() if match[0]['id'] in wanted]
        if len(selected) != len(ids):
            raise AppError(409, 'cleanup_changed', '文件或引用已变化，请重新扫描')
        staged = []
        try:
            for item, row, blob, path in selected:
                temp = path.with_name(f'.{path.name}.{uuid4().hex}.pending')
                path.rename(temp)
                staged.append((path, temp, blob.size_bytes))
                if row:
                    self.db.delete(row)
                self.db.delete(blob)
            AuditRepository(self.db, self.workspace).record(
                actor_id=self.actor, action='library.cleanup', resource_type='workspace',
                resource_id=self.workspace, details={'count': len(staged), 'ids': ids},
            )
            self.db.commit()
        except Exception:
            for original, temp, _ in staged:
                temp.rename(original)
            self.db.rollback()
            raise
        released = 0
        pending = 0
        for _, temp, size in staged:
            try:
                temp.unlink()
                released += size
            except OSError:
                pending += 1
        return {'released_bytes': released, 'pending': pending, 'count': len(staged)}
