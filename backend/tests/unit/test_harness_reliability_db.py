import asyncio
import hashlib
from io import BytesIO

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool
from starlette.datastructures import UploadFile

from app.core.config import Settings
from app.domain.models import (Base, Workspace, ChatSession, Message, MessageVersion,
                               MessagePartRecord, SandboxAgentTask, DocumentJob, FileRecord)
from app.domain.models import MessageStreamEvent
from app.services.document_harness import DocumentHarnessService
from app.services.document_learning import DocumentLearningService
from app.services.files import FileService
from app.services.task_part_projection import project_task_terminal, hydrate_task_parts


@pytest.fixture
def context(tmp_path):
    # Upload hands DB work to a worker thread. Keep one shared in-memory DB
    # across those sequential handoffs, as the other async file fixtures do.
    engine = create_engine("sqlite:///:memory:", poolclass=StaticPool,
                           connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        db.add(Workspace(id="w", owner_user_id="u", name="workspace"))
        db.commit()
        yield db, Settings(storage_root=tmp_path / "storage")
    engine.dispose()


def upload(db, settings, name, content):
    return asyncio.run(FileService(db, "w", "u", settings).upload(
        UploadFile(BytesIO(content), filename=name), source="chat_attachment"))


def test_renamed_attachment_reuses_record_and_physical_object(context):
    db, settings = context
    first = upload(db, settings, "lecture.pdf", b"%PDF-original-content")
    second = upload(db, settings, "lecture (1).pdf", b"%PDF-original-content")
    assert first.id == second.id
    assert len(list(db.scalars(select(FileRecord)))) == 1
    assert len([p for p in settings.storage_root.rglob("*") if p.is_file()]) == 1
    assert FileService(db, "w", "u", settings).lookup_by_name_and_hash(
        original_name="renamed.pdf", sha256=hashlib.sha256(b"%PDF-original-content").hexdigest()).id == first.id


def test_document_read_requests_indexing_once_and_exposes_pending(context, monkeypatch):
    db, settings = context
    file = upload(db, settings, "lecture.md", b"# Lecture\nAn indexed concept.")
    queued = []
    monkeypatch.setattr(DocumentLearningService, "_enqueue", lambda self, job: queued.append(job.id))
    harness = DocumentHarnessService(db, "w", "u", settings)
    first = harness.file_read(file.id)
    second = harness.file_read(file.id)
    assert first["status"] == second["status"] == "processing"
    assert first["coverage"] == "none"
    assert first["job_id"] == second["job_id"]
    assert queued == [first["job_id"]]
    assert len(list(db.scalars(select(DocumentJob)))) == 1


def test_terminal_task_updates_persisted_part_and_message_snapshot(context):
    db, _ = context
    chat = ChatSession(id="s", workspace_id="w", title="test")
    message = Message(id="m", workspace_id="w", session_id="s", role="assistant", status="completed",
                      parts=[{"id": "part", "type": "subagent_task", "status": "streaming", "data": {"task_id": "sa_t"}}])
    version = MessageVersion(id="v", workspace_id="w", message_id="m", version=1, status="completed")
    part = MessagePartRecord(id="part", workspace_id="w", message_version_id="v", ordinal=0,
                             part_type="subagent_task", status="streaming", data={"task_id": "sa_t", "phase": "queued"})
    task = SandboxAgentTask(id="t", workspace_id="w", owner_user_id="u", task_id="sa_t", chat_session_id="s",
                            parent_message_id="m", title="child", status="PARTIAL", status_reason="HandoffIncomplete")
    db.add_all([chat, message, version, part, task])
    db.commit()
    view = hydrate_task_parts(db, "w", message.parts)
    assert view[0]["data"]["status"] == "partial"
    assert part.status == "streaming" and message.parts[0]["status"] == "streaming"
    project_task_terminal(db, task)
    db.commit()
    db.expire_all()
    assert db.get(MessagePartRecord, "part").status == "completed"
    assert db.get(MessagePartRecord, "part").data["status"] == "partial"
    assert db.get(Message, "m").parts[0]["data"]["status_reason"] == "HandoffIncomplete"
    events = list(db.scalars(select(MessageStreamEvent)))
    assert len(events) == 1 and events[0].event_type == "part.replaced"
    project_task_terminal(db, task)
    db.commit()
    assert len(list(db.scalars(select(MessageStreamEvent)))) == 1
