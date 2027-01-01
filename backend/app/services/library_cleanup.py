"""Scan managed local objects using live references, never historical put counts."""
from collections import Counter
from datetime import timedelta
from hashlib import sha256
import os
from uuid import uuid4

from sqlalchemy import delete, select, text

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
from app.services.object_lifecycle import serialize_storage
from app.services.storage_inventory import StorageInventory, changed, managed_key, reserved_keys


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

    def _scan(self, digests=None):
        def scope(column):
            return () if digests is None else (column.in_(digests),)

        cutoff = utc_now() - timedelta(days=7)
        protected = set()
        for model, column in (
            (FileRecord, FileRecord.sha256), (SkillPackageFile, SkillPackageFile.blob_sha256),
            (SubAppBundleFile, SubAppBundleFile.blob_sha256),
            (ExternalAcquisitionFile, ExternalAcquisitionFile.sha256),
            (SandboxFileCheckpoint, SandboxFileCheckpoint.pre_blob_sha256),
            (SandboxFileCheckpoint, SandboxFileCheckpoint.post_blob_sha256),
        ):
            protected.update(self._values(model, column, *scope(column)))
        entry = SessionWorkspaceEntry
        refs = Counter(self._values(entry, entry.blob_sha256, *scope(entry.blob_sha256)))
        candidates = {}
        sessions = None
        for row in self.db.scalars(select(entry).where(
            entry.workspace_id == self.workspace, entry.owner_user_id == self.actor,
            entry.role == 'work', entry.source.in_(('agent', 'agent_write')),
            entry.file_id.is_(None), entry.updated_at < cutoff, *scope(entry.blob_sha256),
        ).execution_options(populate_existing=True)):
            if sessions is None:
                sessions = self._eligible_sessions()
            if (row.chat_session_id in sessions and refs[row.blob_sha256] == 1
                    and not row.path.startswith(('inputs/', 'outputs/'))):
                candidates[row.blob_sha256] = row
        owner = self.context.workspace.owner_user_id == self.actor
        query = select(ContentBlob.id, ContentBlob.sha256, ContentBlob.object_key,
                       ContentBlob.size_bytes, ContentBlob.updated_at).where(
            ContentBlob.workspace_id == self.workspace, ContentBlob.updated_at < cutoff,
            *scope(ContentBlob.sha256),
        )
        eligible = [b for b in self.db.execute(query) if b.sha256 not in protected and
                    (b.sha256 in candidates or (owner and not refs[b.sha256]))]
        shared_keys = set()
        for start in range(0, len(eligible), 400):
            shared_keys.update(reserved_keys(self.db, [b.object_key for b in eligible[start:start+400]],
                                             exclude_blob_workspace=self.workspace))
        for blob in eligible:
            digest = blob.sha256
            row = candidates.get(digest)
            if blob.object_key in shared_keys or not managed_key(self.workspace, blob.object_key, digest):
                continue
            path = self.storage.root / blob.object_key
            if path.resolve() != path or path.is_symlink():
                continue
            try:
                stat = path.stat()
            except FileNotFoundError:
                # A dangling, unreferenced catalog row occupies no file bytes.
                # Never remove the last path to a missing, recoverable original.
                if row:
                    continue
                stat = None
            if stat and (not path.is_file() or stat.st_size != blob.size_bytes or stat.st_nlink != 1):
                continue
            identity = (blob.id, digest, blob.object_key, blob.updated_at,
                        (stat.st_ino, stat.st_mtime_ns) if stat else None,
                        row.id if row else None, row.updated_at if row else None, row.path if row else None)
            item = dict(id=sha256(str(identity).encode()).hexdigest(),
                        kind='work' if row else 'orphan', size_bytes=blob.size_bytes if stat else 0,
                        name=row.path if row else f'{"历史缓存" if stat else "失效的缓存记录"} · {digest[:10]}',
                        session=sessions[row.chat_session_id] if row else None)
            yield item, row, blob, path if stat else None

    def scan(self):
        return self.report()['items']

    def report(self):
        inventory = StorageInventory(self).scan()
        items = [candidate.item for candidate in inventory.candidates.values()]
        items.extend(item for item, *_ in self._scan())
        return {'items': sorted(items, key=lambda item: -item['size_bytes']),
                'missing': inventory.issues,
                'managed_bytes': inventory.bytes if inventory.owner else None,
                'library_bytes': inventory.logical if inventory.owner else None}

    def clean(self, ids):
        # Serialize the final reference check with writes, including checkpoint
        # inserts that have no FK to content_blobs. Keep files recoverable until commit.
        inventory = StorageInventory(self).scan()
        wanted = set(ids)
        extras = [value for key, value in inventory.candidates.items() if key in wanted]
        digests = [] if len(extras) == len(ids) else [b.sha256 for item, _, b, _ in self._scan() if item['id'] in wanted]
        if len(digests) + len(extras) != len(ids):
            raise changed()
        serialize_storage(self.db)
        if self.db.get_bind().dialect.name != 'sqlite':
            self.db.execute(text('LOCK TABLE content_blobs, files, session_workspace_entries, '
                                 'skill_package_files, subapp_bundle_files, external_acquisition_files, '
                                 'sandbox_file_checkpoints IN SHARE ROW EXCLUSIVE MODE'))
        selected = [] if not digests else [match for match in self._scan(digests) if match[0]['id'] in wanted]
        if len(selected) + len(extras) != len(ids):
            raise changed()
        removing = {blob.object_key for _, _, blob, _ in selected}
        removing.update(c.key for c in extras if c.item['kind'] != 'duplicate')
        inventory.check(extras, removing)
        staged = []
        merged = 0
        try:
            for extra in extras:
                path = inventory.root / extra.key
                temp = path.with_name(f'.{uuid4().hex}.pending')
                if extra.item['kind'] == 'duplicate':
                    backup = path.with_name(f'.{uuid4().hex}.pending')
                    try:
                        os.link(inventory.root / extra.source, temp)
                        os.link(path, backup)
                        staged.append((path, backup, extra.stamp[2]))
                        os.replace(temp, path)
                    except OSError as exc:
                        raise AppError(409, 'merge_unsupported', '当前磁盘无法合并副本，原文件已保留。') from exc
                    finally:
                        temp.unlink(missing_ok=True)
                    merged += extra.stamp[2]
                else:
                    path.rename(temp)
                    staged.append((path, temp, extra.stamp[2]))
            for item, row, blob, path in selected:
                if path is not None:
                    temp = path.with_name(f'.{path.name}.{uuid4().hex}.pending')
                    path.rename(temp)
                    staged.append((path, temp, blob.size_bytes))
                if row:
                    self.db.delete(row)
                self.db.execute(delete(ContentBlob).where(ContentBlob.id == blob.id,
                                                         ContentBlob.workspace_id == self.workspace))
            AuditRepository(self.db, self.workspace).record(
                actor_id=self.actor, action='library.cleanup', resource_type='workspace',
                resource_id=self.workspace, details={'count': len(ids), 'ids': ids, 'merged_bytes': merged},
            )
            self.db.commit()
        except Exception:
            try:
                for original, temp, _ in reversed(staged):
                    if original.exists() and temp.samefile(original):
                        temp.unlink()
                    else:
                        os.replace(temp, original)
            finally:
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
        return {'released_bytes': released, 'pending': pending, 'count': len(ids)}
