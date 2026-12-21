from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select, update

from app.core.errors import AppError
from app.domain.models import Workspace, WorkspaceUserPreference, utc_now


class PreferencePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")


Identifier = Annotated[str, Field(min_length=1, max_length=200)]


class DisplayPatch(PreferencePayload):
    stream_stats: bool | None = Field(None, strict=True)
    cache_hit: bool | None = Field(None, strict=True)


class MemoryComposerModel(PreferencePayload):
    provider_id: Identifier
    model_id: Annotated[str, Field(min_length=1, max_length=512)]


class MemoryComposerPreference(PreferencePayload):
    model: MemoryComposerModel | None


class WorkbenchTabPreference(PreferencePayload):
    kind: Literal["learning", "files", "notes", "capability", "voice", "chat", "file", "artifact"]
    id: Annotated[str, Field(min_length=1, max_length=1800)]
    resource_id: Identifier | None = None
    session_id: Identifier | None = None
    file_path: Annotated[str, Field(min_length=1, max_length=1024)] | None = None
    alias: Annotated[str, Field(max_length=80)] | None = None
    pinned: bool = False


class WorkbenchTabsPreference(PreferencePayload):
    tabs: list[WorkbenchTabPreference] = Field(max_length=100)
    expected_revision: int = Field(ge=0)


class CanvasPoint(PreferencePayload):
    x: float = Field(ge=-1e7, le=1e7)
    y: float = Field(ge=-1e7, le=1e7)


class CanvasPositionPatch(PreferencePayload):
    view: Literal["route", "relations"]
    node_id: Identifier | None = None
    position: CanvasPoint | None = None


class WorkspaceUserPreferences:
    def __init__(self, db, workspace_id: str, user_id: str):
        self.db = db
        self.workspace_id = workspace_id
        self.user_id = user_id

    def _row(self, key: str):
        return self.db.scalar(select(WorkspaceUserPreference).where(
            WorkspaceUserPreference.workspace_id == self.workspace_id,
            WorkspaceUserPreference.user_id == self.user_id,
            WorkspaceUserPreference.key == key,
        ).execution_options(populate_existing=True))

    def read(self, key: str, default: Any):
        row = self._row(key)
        return {"value": row.value, "revision": row.revision} if row else {"value": default, "revision": 0}

    def write(self, key: str, build_value, *, expected_revision: int | None = None):
        if expected_revision is not None and expected_revision > 0:
            row = self._row(key)
            if row is None or row.revision != expected_revision:
                raise AppError(409, "preference_conflict", "另一设备已更新此设置，请重试。")
            value = build_value(row.value)
            next_revision = expected_revision + 1
            result = self.db.execute(
                update(WorkspaceUserPreference)
                .where(
                    WorkspaceUserPreference.workspace_id == self.workspace_id,
                    WorkspaceUserPreference.user_id == self.user_id,
                    WorkspaceUserPreference.key == key,
                    WorkspaceUserPreference.revision == expected_revision,
                )
                .values(value=value, revision=next_revision, updated_at=utc_now())
            )
            if result.rowcount != 1:
                self.db.rollback()
                raise AppError(409, "preference_conflict", "另一设备已更新此设置，请重试。")
            self.db.commit()
            return {"value": value, "revision": next_revision}

        # An UPDATE serializes initial inserts and changes on SQLite and row-locking databases.
        self.db.execute(update(Workspace).where(Workspace.id == self.workspace_id)
                        .values(id=Workspace.id, updated_at=Workspace.updated_at))
        row = self._row(key)
        revision = row.revision if row else 0
        if expected_revision is not None and revision != expected_revision:
            raise AppError(409, "preference_conflict", "另一设备已更新此设置，请重试。")
        value = build_value(row.value if row else None)
        if row:
            row.value = value
            row.revision = revision + 1
        else:
            self.db.add(WorkspaceUserPreference(
                workspace_id=self.workspace_id, user_id=self.user_id,
                key=key, value=value, revision=1,
            ))
        self.db.commit()
        return {"value": value, "revision": revision + 1}
