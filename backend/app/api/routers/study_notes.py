from pathlib import Path
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, Query, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.core.errors import AppError
from app.domain.models import FileRecord, NoteSuggestion, StudyNote
from app.providers.storage_factory import object_storage_provider
from app.services.study_note_export import export_study_note
from app.services.study_notes import Notes

router = APIRouter(prefix="/study-notes", tags=["study-notes"])


class Draft(BaseModel):
    title: str = Field(default="", max_length=300)
    blocks: list[dict] = Field(default_factory=list)


class Save(Draft):
    revision: int = Field(ge=1)


class Decision(BaseModel):
    revision: int = Field(ge=1)
    accept: bool


def service(db, context):
    return Notes(db, context.workspace_id, context.principal.user_id)


def document(note):
    return {"id": note.id, "title": note.title, "blocks": note.blocks, "revision": note.revision}


def _attachment_header(filename: str) -> str:
    safe_name = Path(filename).name or "note"
    ascii_stem = "".join(
        ch if ch.isascii() and 0x20 <= ord(ch) < 0x7F and ch not in {'"', "\\", ";"} else "_"
        for ch in Path(safe_name).stem
    ).strip(" ._") or "study-note"
    ascii_suffix = "".join(
        ch for ch in Path(safe_name).suffix if ch.isascii() and (ch.isalnum() or ch in {".", "_", "-"})
    )
    encoded = quote(safe_name, safe="")
    return f'attachment; filename="{ascii_stem}{ascii_suffix}"; filename*=UTF-8\'\'{encoded}'


@router.get("")
def index(db: DB, context: CurrentWorkspace):
    return service(db, context).index()


@router.post("")
def create(payload: Draft, db: DB, context: CurrentWorkspace):
    note = StudyNote(**service(db, context).scope, **payload.model_dump())
    db.add(note)
    db.commit()
    return document(note)


@router.get("/{note_id}")
def read(note_id: str, db: DB, context: CurrentWorkspace):
    return document(service(db, context).get(note_id))


@router.get("/{note_id}/export")
def export(
    note_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    format: Literal["pdf", "docx"] = Query("pdf"),
):
    note = service(db, context).get(note_id)
    storage = object_storage_provider(db, context.workspace_id, settings)

    def resolve_file(file_id: str):
        record = db.scalar(
            select(FileRecord).where(
                FileRecord.id == file_id,
                FileRecord.workspace_id == context.workspace_id,
                FileRecord.lifecycle_status == "active",
            )
        )
        if record is None:
            return None
        try:
            data = storage.read_bytes(record.object_key, limit_bytes=20 * 1024 * 1024)
        except Exception:
            return None
        return data, record.mime_type, record.original_name

    payload, media_type, filename = export_study_note(note, format, resolve_file=resolve_file)
    return Response(
        content=payload,
        media_type=media_type,
        headers={
            "Content-Disposition": _attachment_header(filename),
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.put("/{note_id}")
def save(note_id: str, payload: Save, db: DB, context: CurrentWorkspace):
    service(db, context).write(note_id, **payload.model_dump())
    db.commit()
    return {"revision": payload.revision + 1}


@router.delete("/{note_id}")
def remove(note_id: str, revision: int, db: DB, context: CurrentWorkspace):
    notes = service(db, context)
    query = delete(StudyNote).filter_by(**notes.scope, id=note_id, revision=revision)
    if not db.execute(query).rowcount:
        raise AppError(409, "note_conflict", "笔记已变化，请刷新列表。")
    db.commit()
    return {"deleted": True}


@router.get("/{note_id}/suggestions")
def suggestions(note_id: str, db: DB, context: CurrentWorkspace):
    note = service(db, context).get(note_id)
    query = select(NoteSuggestion).filter_by(note_id=note.id).order_by(NoteSuggestion.created_at)
    return list(db.scalars(query))


@router.post("/{note_id}/suggestions/{suggestion_id}")
def review(note_id: str, suggestion_id: str, payload: Decision, db: DB, context: CurrentWorkspace):
    note = service(db, context).review(note_id, suggestion_id, payload.revision, payload.accept)
    return document(note)
