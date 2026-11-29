"""Resolve browser-readable session files without starting an execution sandbox."""
from dataclasses import dataclass
from pathlib import PurePosixPath
from urllib.parse import quote

from sqlalchemy import select

from app.core.errors import AppError
from app.domain.models import ContentBlob, SessionWorkspaceEntry
from app.providers.ports.storage import ObjectStoragePort
from app.providers.remote.sandbox import SandboxCapabilityMismatch, validate_agent_workspace_path
from app.providers.storage_factory import object_storage_provider
from app.services.authorization import AuthorizationService
from app.services.files import FileService
from app.services.session_files import collect_session_files


def attachment_headers(name: str):
    return {
        "Cache-Control": "private, no-store",
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(name, safe='')}",
        "X-Content-Type-Options": "nosniff",
    }


@dataclass(frozen=True)
class SessionFileObject:
    storage: ObjectStoragePort
    key: str
    size: int
    revision: str
    name: str

    def iter_bytes(self, key: str, *, offset: int, length: int):
        return self.chunks(offset, length)

    def chunks(self, offset: int, length: int):
        remaining = length
        try:
            if length == 0:
                self.storage.read_bytes(self.key, limit_bytes=1)
                return
            for chunk in self.storage.iter_bytes(self.key, offset=offset, length=length):
                if len(chunk) > remaining:
                    raise OSError("Object exceeded requested range")
                remaining -= len(chunk)
                yield chunk
            if remaining:
                raise OSError("Incomplete object range")
        except (OSError, AppError) as exc:
            raise AppError(410, "session_file_not_persisted", "文件内容未持久化或已清理，无法读取。") from exc


def session_file_object(db, context, settings, session_id: str, *, path=None, file_id=None):
    workspace_id = context.workspace_id
    if (path is None) == (file_id is None):
        raise AppError(422, "invalid_session_file", "请选择一个会话文件。")
    if file_id is not None:
        if not AuthorizationService(db, context.principal).can_access_resource(context.workspace, "file", file_id, "read"):
            raise AppError(404, "not_found", "文件不存在或无权访问。")
        if not any(item["file_id"] == file_id for item in collect_session_files(db, workspace_id=workspace_id, session_id=session_id)):
            raise AppError(404, "session_file_not_found", "该文件不属于此会话。")
        files = FileService(db, workspace_id, context.principal.user_id, settings)
        record = files.content_record(file_id)
        return SessionFileObject(files.storage, record.object_key, record.size_bytes, record.sha256, record.original_name)
    try:
        if validate_agent_workspace_path(path) != path:
            raise ValueError("Noncanonical workspace path")
    except (SandboxCapabilityMismatch, ValueError) as exc:
        raise AppError(404, "session_file_not_found", "会话文件不存在。") from exc
    entry = db.scalar(select(SessionWorkspaceEntry).where(
        SessionWorkspaceEntry.workspace_id == workspace_id,
        SessionWorkspaceEntry.chat_session_id == session_id,
        SessionWorkspaceEntry.owner_user_id == context.principal.user_id,
        SessionWorkspaceEntry.path == path,
    ))
    if entry is None:
        raise AppError(404, "session_file_not_found", "会话文件不存在或无权访问。")
    blob = db.scalar(select(ContentBlob).where(ContentBlob.workspace_id == workspace_id, ContentBlob.sha256 == entry.blob_sha256))
    if blob is None:
        raise AppError(410, "session_file_not_persisted", "文件未持久化或已清理，无法读取。")
    storage = object_storage_provider(db, workspace_id, settings)
    return SessionFileObject(storage, blob.object_key, blob.size_bytes, blob.sha256, PurePosixPath(path).name)


def archive_response(item: SessionFileObject, entry: int | None, revision: str | None, settings):
    from fastapi.responses import JSONResponse, Response
    from app.services.archive_preview import open_archive, read_entry, safe_entry

    if entry is not None and revision != item.revision:
        raise AppError(409, "archive_changed", "压缩包已更改，请刷新目录后重试。")
    with open_archive(item, item.key, item.size, max_size=settings.file_preview_zip_bytes,
                      max_entries=settings.file_preview_zip_entries, timeout=settings.file_preview_zip_seconds) as (archive, deadline):
        if entry is None:
            return JSONResponse({"revision": item.revision, "entries": [
                {"index": index, "path": info.filename, "size": info.file_size, "directory": info.is_dir()}
                for index, info in enumerate(archive.infolist()) if safe_entry(info)
            ]}, headers={"Cache-Control": "private, no-store"})
        name, data = read_entry(archive, entry, deadline, settings.file_preview_zip_member_bytes)
    return Response(data, media_type="application/octet-stream", headers=attachment_headers(name))
