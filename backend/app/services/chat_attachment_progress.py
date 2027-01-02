"""Transient attachment progress before the durable chat stream starts."""
from __future__ import annotations

import json
import time
from threading import Event, Lock
from uuid import uuid4

from sqlalchemy import select

from app.core.errors import AppError
from app.domain.models import DocumentJob, FileRecord

_lock = Lock()
_pending: dict[tuple[str, str, str, str], Event] = {}


def waiting_for_attachments(workspace_id: str, session_id: str) -> bool:
    with _lock:
        return any(key[:2] == (workspace_id, session_id) for key in _pending)


def cancel_attachment_wait(workspace_id: str, session_id: str, actor_id: str, wait_id: str) -> None:
    with _lock:
        stopped = _pending.get((workspace_id, session_id, actor_id, wait_id))
        if stopped is None:
            raise AppError(409, "attachment_wait_ended", "附件等待状态已变化，请刷新后确认。")
        stopped.set()


def attachment_jobs(db, workspace_id, file_ids, job_ids):
    if not job_ids:
        return {}
    jobs = dict(db.execute(select(DocumentJob.id, DocumentJob.file_id).join(
        FileRecord, FileRecord.id == DocumentJob.file_id,
    ).where(
        DocumentJob.workspace_id == workspace_id, DocumentJob.id.in_(job_ids),
        DocumentJob.job_type == "parse_index", FileRecord.workspace_id == workspace_id,
        FileRecord.id.in_(file_ids), FileRecord.lifecycle_status == "active",
        FileRecord.storage_status == "stored",
    )).all())
    if len(set(jobs.values())) != len(job_ids):
        raise AppError(422, "invalid_attachment_jobs", "附件与解析任务不匹配。")
    return jobs


def wait_for_attachments(session_factory, workspace_id: str, session_id: str, actor_id: str, jobs: dict[str, str]):
    # A turn can be stopped before it has a message ID. Never cancel the
    # document jobs themselves: another turn can be using the same index.
    wait_id = f"attachment-wait-{uuid4()}"
    key = (workspace_id, session_id, actor_id, wait_id)
    stopped = Event()
    with _lock:
        _pending[key] = stopped
    try:
        yield from _watch_jobs(session_factory, workspace_id, jobs, wait_id, stopped)
    finally:
        with _lock:
            _pending.pop(key, None)
    if stopped.is_set():
        yield 'event: attachment.cancelled\ndata: {"type":"attachment.cancelled"}\n\n'
        return False
    return True


def _watch_jobs(session_factory, workspace_id, jobs, wait_id, stopped):
    # No transaction or pooled connection is held across a sleep or network yield.
    deadline = time.monotonic() + 1800
    previous = {}
    while not stopped.is_set():
        with session_factory() as db:
            rows = db.execute(select(
                DocumentJob.id, DocumentJob.file_id, DocumentJob.status, DocumentJob.progress,
                DocumentJob.stage, DocumentJob.error_message,
            ).where(DocumentJob.workspace_id == workspace_id, DocumentJob.id.in_(jobs))).all()
        if {r.id: r.file_id for r in rows} != jobs:
            raise AppError(404, "attachment_job_missing", "找不到附件解析任务。")
        failed = None
        for row in rows:
            if row.status not in {"queued", "running", "completed"}:
                failed = row
            if previous.get(row.id) == row:
                continue
            previous[row.id] = row
            # No event ID: this is not a cursor into the persisted message log.
            event = {"type": "attachment.progress", "payload": {
                "job_id": row.id, "file_id": row.file_id, "status": row.status, "wait_id": wait_id,
                "progress": row.progress, "stage": row.stage,
            }}
            yield f"event: attachment.progress\ndata: {json.dumps(event)}\n\n"
        if failed is not None:
            raise AppError(409, "attachment_parse_failed", failed.error_message or "附件解析未完成，请重试。")
        if all(r.status == "completed" for r in rows):
            return
        if time.monotonic() >= deadline:
            raise AppError(408, "attachment_parse_timeout", "附件仍在处理，请在资料库确认状态后重试。")
        stopped.wait(0.6)
