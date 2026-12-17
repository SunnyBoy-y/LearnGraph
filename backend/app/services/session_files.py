"""Unified session-file collection shared by the Agent tool and the sidebar API.

背景（2026-08-13）：``list_session_files`` 只查 ``FileReference`` 和
``ImageGenerationTask`` 两张表，而 ``download_external_image`` 下载的文件只
落在 ``session_workspace_entries``（不建 FileReference），导致同一批图
``sandbox_list_files`` 能看到、``list_session_files`` 看不到。本模块把三个
来源合并成一份"会话关联文件"视图，Agent 工具与 REST 接口共用，保证两个
"文件区"视角一致。
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.domain.models import (
    FileRecord,
    FileReference,
    ImageGenerationTask,
    Message,
    SessionWorkspaceEntry,
)
from app.services.chat_attachment_policy import is_image_attachment
from app.services.session_file_scope import resolve_session_file_scope


def _entry_origin(*, relation: str | None, source: str | None) -> str:
    """Map a file to a stable origin label.

    - user_attachment / generated_image mirror the legacy Agent tool values.
    - external_download covers ``download_external_image`` results.
    - agent_workspace_file covers sandbox agent writes (work tree).
    - session_workspace is the fallback for any other workspace entry.
    """

    if relation == "generated_image":
        return "generated_image"
    if relation:
        return "user_attachment"
    if source == "external_download":
        return "external_download"
    if source and source != "upload":
        return "agent_workspace_file"
    return "session_workspace"


def collect_session_files(
    db: Session,
    *,
    workspace_id: str,
    session_id: str,
    settings=None,
    include_native: bool = True,
) -> list[dict[str, Any]]:
    """Merge durable project/family files into one ordered list.

    Sources:
    1. ``FileReference`` rows targeting messages of this session (user @
       mentions, chat context / selection attachments).
    2. ``ImageGenerationTask`` rows completed in this session (generated images).
    3. ``SessionWorkspaceEntry`` rows of this session (external downloads,
       agent writes) — previously invisible to ``list_session_files`` because
       they do not create a ``FileReference``.

    All sources use the same inherited project/family scope, including entries
    written before directory sharing was enabled.

    Entries are deduplicated by ``file_id`` (workspace entries without a
    ``FileRecord`` are keyed by path). Ordering is by creation time ascending,
    matching the Agent tool's historical ordering.
    """

    scope = resolve_session_file_scope(db, workspace_id, session_id)
    entries: dict[str, dict[str, Any]] = {}

    # 1) Message-linked files (user attachments / chat context / selections).
    attachment_rows = db.execute(
        select(FileRecord, Message, FileReference)
        .join(FileReference, FileReference.file_id == FileRecord.id)
        .join(Message, FileReference.target_id == Message.id)
        .where(
            FileReference.workspace_id == workspace_id,
            FileReference.target_type == "message",
            Message.session_id.in_(scope.session_ids),
            Message.workspace_id == workspace_id,
            FileRecord.workspace_id == workspace_id,
        )
        .order_by(Message.created_at)
    ).all()
    for file, message, reference in attachment_rows:
        key = f"file:{file.id}"
        entries.setdefault(
            key,
            {
                "file_id": file.id,
                "filename": file.original_name,
                "mime_type": file.mime_type,
                "size_bytes": file.size_bytes,
                "origin": _entry_origin(
                    relation=reference.relation, source=file.source
                ),
                "relation": reference.relation,
                "path": None,
                "source": file.source,
                "message_id": message.id,
                "is_image": is_image_attachment(file),
                "storage_status": file.storage_status,
                "prompt_summary": None,
                "created_at": (
                    file.created_at.isoformat() if file.created_at else None
                ),
            },
        )

    # 2) ImageGenerationTask images (generated in this session).
    generated_rows = db.execute(
        select(FileRecord, ImageGenerationTask)
        .join(ImageGenerationTask, ImageGenerationTask.file_id == FileRecord.id)
        .where(
            ImageGenerationTask.workspace_id == workspace_id,
            ImageGenerationTask.session_id.in_(scope.session_ids),
            FileRecord.workspace_id == workspace_id,
            ImageGenerationTask.status == "completed",
        )
        .order_by(ImageGenerationTask.created_at)
    ).all()
    for file, task in generated_rows:
        entries.setdefault(
            f"file:{file.id}",
            {
                "file_id": file.id,
                "filename": file.original_name,
                "mime_type": file.mime_type,
                "size_bytes": file.size_bytes,
                "origin": "generated_image",
                "relation": "generated_image",
                "path": None,
                "source": file.source,
                "message_id": task.message_id,
                "is_image": True,
                "storage_status": file.storage_status,
                "prompt_summary": task.prompt_summary or None,
                "created_at": (
                    task.created_at.isoformat() if task.created_at else None
                ),
            },
        )

    # 3) Session workspace entries (external downloads, agent writes).
    workspace_rows = db.execute(
        select(SessionWorkspaceEntry).where(
            SessionWorkspaceEntry.workspace_id == workspace_id,
            SessionWorkspaceEntry.chat_session_id.in_(scope.session_ids),
        ).order_by(SessionWorkspaceEntry.updated_at.desc(), SessionWorkspaceEntry.id.desc())
    ).scalars().all()
    by_path = {}
    for entry in workspace_rows:
        by_path.setdefault((entry.owner_user_id, entry.path), entry)
    workspace_rows = list(by_path.values())
    entry_file_ids = list(dict.fromkeys(entry.file_id for entry in workspace_rows if entry.file_id))
    entry_files_by_id = (
        {
            record.id: record
            for record in db.scalars(
                select(FileRecord).where(
                    FileRecord.workspace_id == workspace_id,
                    FileRecord.id.in_(entry_file_ids),
                )
            ).all()
        }
        if entry_file_ids
        else {}
    )
    for entry in workspace_rows:
        file_record = entry_files_by_id.get(entry.file_id) if entry.file_id else None
        if file_record is not None:
            key = f"file:{file_record.id}"
            existing = entries.get(key)
            if existing is not None:
                # The workspace entry knows the durable path; enrich the
                # already-listed file instead of duplicating it.
                existing["path"] = entry.path
                existing["source"] = entry.source or existing["source"]
                if existing.get("origin") == "user_attachment" and entry.source:
                    existing["origin"] = _entry_origin(
                        relation=existing.get("relation"), source=entry.source
                    )
                continue
            entries[key] = {
                "file_id": file_record.id,
                "filename": file_record.original_name,
                "mime_type": file_record.mime_type,
                "size_bytes": file_record.size_bytes,
                "origin": _entry_origin(
                    relation=None, source=entry.source or file_record.source
                ),
                "relation": None,
                "path": entry.path,
                "source": entry.source,
                "message_id": None,
                "is_image": is_image_attachment(file_record),
                "storage_status": file_record.storage_status,
                "prompt_summary": None,
                "created_at": (
                    entry.created_at.isoformat() if entry.created_at else None
                ),
            }
            continue
        # Workspace-only entry without a downloadable FileRecord.
        key = f"path:{entry.path}"
        if key in entries:
            continue
        entries[key] = {
            "file_id": None,
            "filename": entry.path.rsplit("/", 1)[-1] or entry.path,
            "mime_type": entry.mime_type,
            "size_bytes": entry.size_bytes,
            "origin": _entry_origin(relation=None, source=entry.source),
            "relation": None,
            "path": entry.path,
            "source": entry.source,
            "message_id": None,
            "is_image": bool(
                entry.mime_type.casefold().startswith("image/")
            ),
            "storage_status": "stored",
            "prompt_summary": None,
            "created_at": (
                entry.created_at.isoformat() if entry.created_at else None
            ),
        }

    from app.core.config import get_settings
    from app.services.desktop_projects import directory_files, session_project_root
    root = session_project_root(db, settings or get_settings(), workspace_id, session_id) if include_native else None
    if root is not None:
        # The folder is authoritative: reflect files changed outside the app.
        entries = {key: item for key, item in entries.items() if not item.get("path")}
        for item in directory_files(root):
            entries[f"path:{item['path']}"] = item
    for item in entries.values():
        if scope.key.startswith('project:') and item['path']:
            item['filename'] = item['path'].rsplit('/', 1)[-1]
    return sorted(entries.values(), key=lambda item: item["created_at"] or "")


def has_session_file(
    db: Session,
    *,
    workspace_id: str,
    session_id: str,
    file_id: str,
) -> bool:
    """Check membership in the session's project/family file directory."""
    scope = resolve_session_file_scope(db, workspace_id, session_id)
    if (
        db.scalar(
            select(FileReference.id)
            .join(Message, Message.id == FileReference.target_id)
            .where(
                FileReference.workspace_id == workspace_id,
                FileReference.target_type == "message",
                FileReference.file_id == file_id,
                Message.workspace_id == workspace_id,
                Message.session_id.in_(scope.session_ids),
            )
            .limit(1)
        )
        is not None
    ):
        return True
    if (
        db.scalar(
            select(ImageGenerationTask.id)
            .where(
                ImageGenerationTask.workspace_id == workspace_id,
                ImageGenerationTask.session_id.in_(scope.session_ids),
                ImageGenerationTask.file_id == file_id,
                ImageGenerationTask.status == "completed",
            )
            .limit(1)
        )
        is not None
    ):
        return True
    if (
        db.scalar(
            select(SessionWorkspaceEntry.id)
            .where(
                SessionWorkspaceEntry.workspace_id == workspace_id,
                SessionWorkspaceEntry.chat_session_id.in_(scope.session_ids),
                SessionWorkspaceEntry.file_id == file_id,
            )
            .limit(1)
        )
        is not None
    ):
        return True
    return False
