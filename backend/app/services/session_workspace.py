"""Content-addressed blob store + session workspace references."""

from __future__ import annotations

import hashlib
import mimetypes
from pathlib import Path, PurePosixPath
from typing import Any

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.models import (
    ContentBlob,
    FileRecord,
    SessionWorkspaceEntry,
    new_id,
    utc_now,
)
from app.providers.remote.sandbox import validate_agent_workspace_path
from app.providers.storage_factory import object_storage_provider
from app.repositories.audit import AuditRepository
from app.services.session_file_scope import resolve_session_file_scope
from app.services.object_lifecycle import available, find_blob, find_file, serialize_storage, track_created


def recount_paths(db, workspace, digests):
    """Count live directory paths only. Publications/checkpoints are separate GC roots."""
    if not digests:
        return
    count = select(func.count()).select_from(SessionWorkspaceEntry).where(
        SessionWorkspaceEntry.workspace_id == ContentBlob.workspace_id,
        SessionWorkspaceEntry.blob_sha256 == ContentBlob.sha256,
    ).correlate(ContentBlob).scalar_subquery()
    db.execute(update(ContentBlob).where(
        ContentBlob.workspace_id == workspace, ContentBlob.sha256.in_(digests),
    ).values(ref_count=count))


def detach_session_paths(db, workspace, session_ids):
    from sqlalchemy import delete
    serialize_storage(db)
    scope = (SessionWorkspaceEntry.workspace_id == workspace,
             SessionWorkspaceEntry.chat_session_id.in_(session_ids))
    hashes = list(db.scalars(select(SessionWorkspaceEntry.blob_sha256).where(*scope).distinct()))
    if hashes:
        db.execute(delete(SessionWorkspaceEntry).where(*scope))
        for start in range(0, len(hashes), 500):
            recount_paths(db, workspace, hashes[start:start + 500])


class BlobStore:
    """Workspace-scoped content-addressed storage on top of ObjectStorage."""

    def __init__(self, db: Session, workspace_id: str, settings: Settings, *, defer_storage=False) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.settings = settings
        self._storage = None if defer_storage else object_storage_provider(db, workspace_id, settings)

    @property
    def storage(self):
        if self._storage is None:
            self._storage=object_storage_provider(self.db,self.workspace_id,self.settings)
        return self._storage

    @storage.setter
    def storage(self,value):
        self._storage=value

    def put_bytes(
        self,
        data: bytes,
        *,
        mime_type: str = "application/octet-stream",
    ) -> ContentBlob:
        digest = hashlib.sha256(data).hexdigest()
        serialize_storage(self.db)
        existing = find_blob(self.db, self.workspace_id, digest)
        if existing is not None and available(self.storage, existing):
            if mime_type and existing.mime_type == "application/octet-stream":
                existing.mime_type = mime_type
                self.db.flush()
            return existing
        file = find_file(self.db, self.workspace_id, digest)
        if file is not None and available(self.storage, file):
            object_key = file.object_key
        else:
            object_key = self.storage.store_blob(self.workspace_id, digest, data)
            track_created(self.db, self.storage, object_key)
            if file is not None:
                file.object_key = object_key
                file.size_bytes = len(data)
        if existing is not None:
            existing.object_key = object_key
            existing.size_bytes = len(data)
            self.db.flush()
            return existing
        blob = ContentBlob(
            id=new_id(),
            workspace_id=self.workspace_id,
            sha256=digest,
            object_key=object_key.replace("\\", "/"),
            size_bytes=len(data),
            mime_type=mime_type or "application/octet-stream",
            ref_count=0,
        )
        self.db.add(blob)
        self.db.flush()
        return blob

    def read_bytes(self, sha256: str, *, limit_bytes: int | None = None) -> bytes:
        blob = self.db.scalar(
            select(ContentBlob).where(
                ContentBlob.workspace_id == self.workspace_id,
                ContentBlob.sha256 == sha256,
            )
        )
        if blob is None:
            raise AppError(404, "blob_not_found", "Content blob was not found")
        limit = limit_bytes or self.settings.max_document_parse_bytes
        return self.storage.read_bytes(blob.object_key, limit_bytes=limit)

    def ensure_file_record(
        self,
        *,
        blob: ContentBlob,
        original_name: str,
        actor_id: str,
        source: str = "agent",
    ) -> FileRecord:
        """Create a downloadable FileRecord that reuses the blob's object_key.

        Dedup rules (workspace-scoped):
        - same name + same sha256 → return the existing first record
        - same sha256 + different name → keep distinct paths and reuse the record
        - same name + different sha256 → auto-suffix name with (1)/(2)/…
        """

        name = Path(original_name).name[:255] or f"{blob.sha256[:12]}.bin"
        # Prefer any existing logical file already bound to this blob object
        # with the same display name (exact name + hash).
        by_hash_name = self.db.scalar(
            select(FileRecord).where(
                FileRecord.workspace_id == self.workspace_id,
                FileRecord.sha256 == blob.sha256,
                FileRecord.original_name == name,
            )
        )
        if by_hash_name is not None:
            return by_hash_name
        # FileRecord.object_key is globally unique: one physical content object
        # can back many session paths, but only one downloadable logical record.
        # Reuse it regardless of display name rather than violating that unique
        # constraint when identical bytes appear at different GitHub paths.
        existing = self.db.scalar(select(FileRecord).where(
            FileRecord.workspace_id == self.workspace_id, FileRecord.object_key == blob.object_key,
        ))
        if existing is not None:
            return existing

        # Resolve name collisions when content differs (or name is reused).
        unique_name = self._unique_original_name(name, blob.sha256)
        record = FileRecord(
            id=new_id(),
            workspace_id=self.workspace_id,
            original_name=unique_name,
            object_key=blob.object_key,
            mime_type=blob.mime_type,
            size_bytes=blob.size_bytes,
            sha256=blob.sha256,
            storage_status="stored",
            parse_capability="attachment_only",
            parse_status="not_requested",
            source=source,
            created_by=actor_id,
            updated_by=actor_id,
        )
        self.db.add(record)
        self.db.flush()
        return record

    def _unique_original_name(self, name: str, sha256: str) -> str:
        """Return `name` or `stem (n).ext` when a different-hash file already uses it."""

        clash = self.db.scalar(
            select(FileRecord).where(
                FileRecord.workspace_id == self.workspace_id,
                FileRecord.original_name == name,
            )
        )
        if clash is None:
            return name
        # Same content under the same name is handled by the caller.
        if clash.sha256 == sha256:
            return name
        path = Path(name)
        stem = path.stem or "file"
        suffix = path.suffix
        for index in range(1, 10_000):
            candidate = f"{stem} ({index}){suffix}"
            if len(candidate) > 255:
                candidate = f"{stem[: max(1, 240 - len(suffix) - len(str(index)) - 3)]} ({index}){suffix}"
            taken = self.db.scalar(
                select(FileRecord).where(
                    FileRecord.workspace_id == self.workspace_id,
                    FileRecord.original_name == candidate,
                )
            )
            if taken is None:
                return candidate
            if taken.sha256 == sha256:
                return candidate
        return f"{stem}-{sha256[:8]}{suffix}"[:255]


class SessionWorkspaceService:
    """Project/family-scoped logical workspace paths over content blobs."""

    def __init__(
        self,
        db: Session,
        workspace_id: str,
        actor_id: str,
        settings: Settings,
        *,
        defer_storage: bool = False,
    ) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.settings = settings
        self.blobs = BlobStore(db, workspace_id, settings, defer_storage=defer_storage)
        self.audit = AuditRepository(db, workspace_id)

    def _entry_query(self, chat_session_id: str):
        scope = resolve_session_file_scope(self.db, self.workspace_id, chat_session_id)
        return (
            select(SessionWorkspaceEntry).where(
                SessionWorkspaceEntry.workspace_id == self.workspace_id,
                SessionWorkspaceEntry.owner_user_id == self.actor_id,
                SessionWorkspaceEntry.chat_session_id.in_(scope.session_ids),
            ).order_by(SessionWorkspaceEntry.updated_at.desc(), SessionWorkspaceEntry.id.desc())
        )

    def list_entries(self, chat_session_id: str) -> list[SessionWorkspaceEntry]:
        # Older isolated directories may contain the same path. Expose the
        # newest version consistently to reads, writes, previews and tools.
        by_path: dict[str, SessionWorkspaceEntry] = {}
        for entry in self.db.scalars(self._entry_query(chat_session_id)).all():
            by_path.setdefault(entry.path, entry)
        return [by_path[path] for path in sorted(by_path)]

    def put_bytes(
        self,
        *,
        chat_session_id: str,
        path: str,
        data: bytes,
        role: str = "work",
        sandbox_session_id: str | None = None,
        source: str = "agent",
        mime_type: str | None = None,
        publish_file: bool = False,
        commit: bool = True,
        materialize_native: bool = True,
    ) -> dict[str, Any]:
        safe_path = validate_agent_workspace_path(path)
        if role not in {"input", "work", "output"}:
            raise AppError(422, "invalid_workspace_role", "Workspace role must be input, work, or output")
        from app.services.desktop_projects import write_session_file
        if materialize_native:
            write_session_file(self.db, self.settings, self.workspace_id, chat_session_id, safe_path, data)
        guessed, _ = mimetypes.guess_type(safe_path)
        mime = mime_type or guessed or "application/octet-stream"
        blob = self.blobs.put_bytes(data, mime_type=mime)
        file_id: str | None = None
        if publish_file or role == "output" or safe_path.startswith("outputs/"):
            file_record = self.blobs.ensure_file_record(
                blob=blob,
                original_name=PurePosixPath(safe_path).name,
                actor_id=self.actor_id,
                source=source,
            )
            file_id = file_record.id
            # A downloadable FileRecord is independent from workspace placement.
            # Trusted downloads remain read-oriented inputs even though the UI can
            # offer their FileRecord for download. Explicit outputs keep output.
            if role == "output" or safe_path.startswith("outputs/"):
                role = "output"

        entry = self.db.scalar(
            self._entry_query(chat_session_id).where(
                SessionWorkspaceEntry.path == safe_path,
            )
        )
        previous = entry.blob_sha256 if entry is not None else None
        if entry is None:
            entry = SessionWorkspaceEntry(
                id=new_id(),
                workspace_id=self.workspace_id,
                owner_user_id=self.actor_id,
                chat_session_id=chat_session_id,
                sandbox_session_id=sandbox_session_id,
                path=safe_path,
                role=role,
                blob_sha256=blob.sha256,
                file_id=file_id,
                size_bytes=blob.size_bytes,
                mime_type=mime,
                source=source,
            )
            self.db.add(entry)
        else:
            entry.sandbox_session_id = sandbox_session_id or entry.sandbox_session_id
            entry.role = role
            if entry.blob_sha256 != blob.sha256 or file_id:
                entry.file_id = file_id
            entry.blob_sha256 = blob.sha256
            entry.size_bytes = blob.size_bytes
            entry.mime_type = mime
            entry.source = source
            entry.updated_at = utc_now()
        self.db.flush()
        if previous != blob.sha256:
            recount_paths(self.db, self.workspace_id, {previous, blob.sha256} - {None})
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.workspace.entry_put",
            resource_type="session_workspace_entry",
            resource_id=entry.id,
            details={
                "path": safe_path,
                "sha256": blob.sha256,
                "role": role,
                "file_id": file_id,
                "size_bytes": blob.size_bytes,
            },
        )
        self.db.flush()
        if commit:
            self.db.commit()
            self.db.refresh(entry)
        return self._view(entry)

    def get_entry(self, chat_session_id: str, path: str) -> SessionWorkspaceEntry:
        safe_path = validate_agent_workspace_path(path)
        entry = self.db.scalar(
            self._entry_query(chat_session_id).where(
                SessionWorkspaceEntry.path == safe_path,
            )
        )
        if entry is None:
            raise AppError(404, "session_workspace_entry_not_found", "Workspace path was not found")
        return entry

    def materialize_bytes(self, chat_session_id: str, path: str) -> bytes:
        from app.services.desktop_projects import local_file, session_project_root
        root = session_project_root(self.db, self.settings, self.workspace_id, chat_session_id)
        if root is not None:
            target = local_file(root, path)
            if not target.is_file():
                raise AppError(404, "session_workspace_entry_not_found", "Project file was not found")
            if target.stat().st_size > self.settings.max_document_parse_bytes:
                raise AppError(413, "document_parse_limit", "Project file exceeds the read limit")
            return target.read_bytes()
        entry = self.get_entry(chat_session_id, path)
        return self.blobs.read_bytes(entry.blob_sha256)

    def link_file_record(
        self,
        *,
        chat_session_id: str,
        file: FileRecord,
        path: str | None = None,
        role: str = "input",
        source: str = "chat_attachment",
        sandbox_session_id: str | None = None,
        materialize_native: bool = True,
        exact_path: bool = False,
    ) -> dict[str, Any]:
        """Register an existing FileRecord under the session workspace tree.

        Used when chat attachments (including unparseable legacy Office bytes)
        must be visible to Agent sandbox tools without re-uploading. Content is
        content-addressed into BlobStore and referenced by path.

        Does not commit; callers that own a broader transaction (e.g. ChatService)
        should commit after seeding.
        """

        if role not in {"input", "work", "output"}:
            raise AppError(422, "invalid_workspace_role", "Workspace role must be input, work, or output")
        serialize_storage(self.db)
        file = self.db.scalar(select(FileRecord).where(
            FileRecord.id == file.id, FileRecord.workspace_id == self.workspace_id,
            FileRecord.lifecycle_status == 'active', FileRecord.storage_status == 'stored',
        ).execution_options(populate_existing=True))
        if file is None:
            raise AppError(404, 'file_not_found', '文件不存在或无权访问。')
        name = Path(file.original_name).name[:200] or f"{file.sha256[:12]}.bin"
        mime = file.mime_type or "application/octet-stream"
        blob = find_blob(self.db, self.workspace_id, file.sha256)
        if not available(self.blobs.storage, file) and (blob is None or blob.object_key == file.object_key
                                                       or not available(self.blobs.storage, blob)):
            raise AppError(409, 'original_missing', '原文件缺失，请重新上传原件后再添加。')
        if blob is None:
            # Chat attachments already have a durable FileRecord/object key.
            # Register that object directly instead of reading and duplicating
            # the complete file through backend memory and workspace storage.
            blob = ContentBlob(
                id=new_id(),
                workspace_id=self.workspace_id,
                sha256=file.sha256,
                object_key=file.object_key,
                size_bytes=file.size_bytes,
                mime_type=mime,
                ref_count=0,
            )
            self.db.add(blob)
            self.db.flush()
        elif blob.object_key != file.object_key and not available(self.blobs.storage, blob) and available(self.blobs.storage, file):
            blob.object_key = file.object_key
        # Prefer the caller's FileRecord id so chat attachments stay linked.
        file_id = file.id if file.sha256 == blob.sha256 else None
        if file_id is None:
            linked = self.blobs.ensure_file_record(
                blob=blob, original_name=name, actor_id=self.actor_id
            )
            file_id = linked.id

        # Prefer an existing entry already bound to this file_id so re-attaches
        # are idempotent; otherwise choose a stable inputs/ path.
        entry = None if exact_path else self.db.scalar(
            self._entry_query(chat_session_id).where(SessionWorkspaceEntry.file_id == file_id)
        )
        if entry is not None:
            safe_path = entry.path
        else:
            preferred = path or f"inputs/{name}"
            safe_path = validate_agent_workspace_path(preferred)
            occupied = self.db.scalar(
                self._entry_query(chat_session_id).where(
                    SessionWorkspaceEntry.path == safe_path,
                )
            )
            if occupied is not None and occupied.file_id != file_id:
                if exact_path:
                    raise AppError(409, "native_attachment_conflict", "The attachment path is already registered to another file")
                stem = PurePosixPath(safe_path).stem
                suffix = PurePosixPath(safe_path).suffix
                safe_path = validate_agent_workspace_path(
                    f"inputs/{stem}-{file.id[:8]}{suffix}"
                )
                entry = None
            else:
                entry = occupied

        previous = entry.blob_sha256 if entry is not None else None
        if entry is None:
            entry = SessionWorkspaceEntry(
                id=new_id(),
                workspace_id=self.workspace_id,
                owner_user_id=self.actor_id,
                chat_session_id=chat_session_id,
                sandbox_session_id=sandbox_session_id,
                path=safe_path,
                role=role,
                blob_sha256=blob.sha256,
                file_id=file_id,
                size_bytes=blob.size_bytes,
                mime_type=mime,
                source=source,
            )
            self.db.add(entry)
        else:
            entry.sandbox_session_id = sandbox_session_id or entry.sandbox_session_id
            entry.role = role
            entry.blob_sha256 = blob.sha256
            entry.file_id = file_id
            entry.size_bytes = blob.size_bytes
            entry.mime_type = mime
            entry.source = source
            entry.updated_at = utc_now()
        from app.services.desktop_projects import session_project_root, write_session_file
        if materialize_native and session_project_root(self.db, self.settings, self.workspace_id, chat_session_id) is not None:
            data = self.blobs.storage.read_bytes(blob.object_key, limit_bytes=self.settings.max_upload_bytes)
            write_session_file(self.db, self.settings, self.workspace_id, chat_session_id, safe_path, data)
        self.db.flush()
        if previous != blob.sha256:
            recount_paths(self.db, self.workspace_id, {previous, blob.sha256} - {None})
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.workspace.entry_linked",
            resource_type="session_workspace_entry",
            resource_id=entry.id,
            details={
                "path": entry.path,
                "sha256": blob.sha256,
                "role": role,
                "file_id": file_id,
                "size_bytes": blob.size_bytes,
                "source": source,
            },
        )
        return self._view(entry)

    def publish_path(
        self,
        *,
        chat_session_id: str,
        path: str,
        data: bytes,
        sandbox_session_id: str | None = None,
        title: str | None = None,
    ) -> dict[str, Any]:
        safe = validate_agent_workspace_path(path)
        # Normalize published artifacts under outputs/
        out_path = safe if safe.startswith("outputs/") else f"outputs/{PurePosixPath(safe).name}"
        view = self.put_bytes(
            chat_session_id=chat_session_id,
            path=out_path,
            data=data,
            role="output",
            sandbox_session_id=sandbox_session_id,
            source="agent_publish",
            publish_file=True,
        )
        return {
            **view,
            "title": title or PurePosixPath(out_path).name,
            "download_path": f"/api/v1/files/{view['file_id']}/content" if view.get("file_id") else None,
            "part": {
                "type": "sandbox_artifact",
                "status": "completed",
                "data": {
                    "kind": "file",
                    "title": title or PurePosixPath(out_path).name,
                    "path": out_path,
                    "file_id": view.get("file_id"),
                    "size_bytes": view.get("size_bytes"),
                    "sha256": view.get("blob_sha256"),
                    "mime_type": view.get("mime_type"),
                    "sandbox_session_id": sandbox_session_id,
                    "chat_session_id": chat_session_id,
                },
            },
        }

    def delete_entry(self, chat_session_id: str, path: str) -> None:
        serialize_storage(self.db)
        entry = self.get_entry(chat_session_id, path)
        digests = set()
        for version in self.db.scalars(
            self._entry_query(chat_session_id).where(SessionWorkspaceEntry.path == entry.path)
        ).all():
            digests.add(version.blob_sha256)
            self.db.delete(version)
        self.db.flush()
        recount_paths(self.db, self.workspace_id, digests)
        self.audit.record(
            actor_id=self.actor_id,
            action="sandbox.workspace.entry_deleted",
            resource_type="session_workspace_entry",
            resource_id=entry.id,
            details={"path": entry.path, "sha256": entry.blob_sha256},
        )
        self.db.commit()

    @staticmethod
    def _view(entry: SessionWorkspaceEntry) -> dict[str, Any]:
        return {
            "id": entry.id,
            "chat_session_id": entry.chat_session_id,
            "sandbox_session_id": entry.sandbox_session_id,
            "path": entry.path,
            "role": entry.role,
            "blob_sha256": entry.blob_sha256,
            "file_id": entry.file_id,
            "size_bytes": entry.size_bytes,
            "mime_type": entry.mime_type,
            "source": entry.source,
            "created_at": entry.created_at.isoformat() if entry.created_at else None,
            "updated_at": entry.updated_at.isoformat() if entry.updated_at else None,
        }

    def list_views(self, chat_session_id: str) -> list[dict[str, Any]]:
        return [self._view(item) for item in self.list_entries(chat_session_id)]
