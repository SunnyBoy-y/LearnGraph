from fastapi import APIRouter
from pydantic import BaseModel, Field
from sqlalchemy import delete, select

from app.api.deps import CurrentWorkspace, DB
from app.core.errors import AppError
from app.domain.models import NoteSuggestion, StudyNote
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
