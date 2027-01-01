from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints
from typing import Annotated, Literal

from app.providers.realtime_information import search_cities
from app.services.location import ClientId, LocationPreferences, LocationPreferencesPatch, location_preference_key
from app.services.user_preferences import (
    DisplayPatch, MemoryComposerPreference, WorkbenchTabsPreference, WorkspaceUserPreferences,
)

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.domain.schemas.common import ActionResponse, AuditView
from app.domain.schemas.management import SettingUpdateRequest, SettingView
from app.services.management import AuditService, SettingsService
from app.services.native_settings import Apply, NativeSettings, SETTING_STORAGE_KEYS, lock_workspace_settings
from app.services.workspace_export import WorkspaceExportService


router = APIRouter(tags=["audit-settings"])


class AuditDeleteRequest(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=100)


def _safe_export_name(value: str) -> str:
    safe = "".join(
        character
        if character.isascii() and (character.isalnum() or character in "-_")
        else "_"
        for character in value
    )[:64]
    return safe or "workspace"


def _audit_service(db: DB, context: CurrentWorkspace) -> AuditService:
    return AuditService(db, context.workspace_id, context.principal.user_id)


@router.get("/workspace/export")
def export_workspace(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> Response:
    context.require_permission("workspace.manage")
    payload = WorkspaceExportService(
        db,
        context.workspace,
        context.principal.user_id,
        settings.storage_root,
        settings.max_upload_bytes,
        settings.memory_root,
    ).export_zip()
    return Response(
        content=payload,
        media_type="application/zip",
        headers={
            "Content-Disposition": (
                "attachment; filename=\"learngraph-workspace-"
                f"{_safe_export_name(context.workspace_id)}.zip\""
            ),
            "Cache-Control": "no-store",
        },
    )


@router.get("/audit", response_model=list[AuditView])
def audit_log(
    db: DB,
    context: CurrentWorkspace,
    action: str | None = Query(default=None, max_length=120),
) -> list[AuditView]:
    return [AuditView.model_validate(item) for item in _audit_service(db, context).list(action)]


@router.delete("/audit/{event_id}", response_model=ActionResponse)
def delete_audit_event(
    event_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> ActionResponse:
    context.require_permission("workspace.manage")
    snapshot = _audit_service(db, context).delete(event_id)
    return ActionResponse(
        status="deleted",
        message="Audit event deleted",
        resource_id=str(snapshot["id"]),
        details={
            "action": snapshot["action"],
            "resource_type": snapshot["resource_type"],
            "resource_id": snapshot["resource_id"],
            "outcome": snapshot["outcome"],
        },
    )


@router.post("/audit/delete", response_model=ActionResponse)
def delete_audit_events(
    payload: AuditDeleteRequest,
    db: DB,
    context: CurrentWorkspace,
) -> ActionResponse:
    context.require_permission("workspace.manage")
    result: dict[str, Any] = _audit_service(db, context).delete_many(payload.ids)
    return ActionResponse(
        status="deleted",
        message=f"Deleted {result['deleted']} audit events",
        resource_id=context.workspace_id,
        details=result,
    )


@router.get("/settings", response_model=list[SettingView])
def list_settings(db: DB, context: CurrentWorkspace) -> list[SettingView]:
    return [SettingView.model_validate(item) for item in SettingsService(db, context.workspace_id, context.principal.user_id).list()]


@router.get("/settings/native")
def read_native_settings(db: DB, context: CurrentWorkspace, keys: list[str] = Query(default=[], max_length=16)) -> list[dict]:
    native = NativeSettings(db, context.workspace_id, context.principal.user_id, "workspace.manage" in context.permissions)
    return native.read(keys)


@router.put("/settings/native/{key}", response_model=SettingView | None)
def apply_native_setting(key: str, payload: Apply, db: DB, context: CurrentWorkspace) -> SettingView | None:
    native = NativeSettings(db, context.workspace_id, context.principal.user_id, "workspace.manage" in context.permissions)
    saved = native.apply(key, payload)
    return SettingView.model_validate(saved) if saved is not None else None


class UiPreferencesPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    locale: Literal["system", "zh-CN", "en-US"] | None = None
    theme: Literal["light", "dark", "system"] | None = None
    winterTheme: StrictBool | None = None
    colorTheme: Annotated[str, StringConstraints(min_length=1, max_length=32)] | None = None
    customColor: Annotated[str, StringConstraints(pattern=r"^#[0-9a-fA-F]{6}$")] | None = None
    sidebar_project_sort: Literal["recent_activity", "created_desc", "created_asc", "title_asc"] | None = None


@router.patch("/settings/ui.preferences", response_model=SettingView)
def patch_ui_preferences(payload: UiPreferencesPatch, db: DB, context: CurrentWorkspace) -> SettingView:
    context.require_permission("workspace.manage")
    lock_workspace_settings(db, context.workspace_id)
    service = SettingsService(db, context.workspace_id, context.principal.user_id)
    current = service.get("ui.preferences")["value"]
    value = {**(current if isinstance(current, dict) else {}), **payload.model_dump(exclude_none=True)}
    return SettingView.model_validate(service.update("ui.preferences", SettingUpdateRequest(value=value)))


def _personal(db: DB, context: CurrentWorkspace) -> WorkspaceUserPreferences:
    return WorkspaceUserPreferences(db, context.workspace_id, context.principal.user_id)


@router.get("/user-preferences/location/{client_id}")
def read_location_preferences(client_id: ClientId, response: Response, db: DB, context: CurrentWorkspace) -> dict:
    response.headers["Cache-Control"] = "no-store"
    return _personal(db, context).read(location_preference_key(client_id), LocationPreferences().model_dump())


@router.patch("/user-preferences/location/{client_id}")
def patch_location_preferences(client_id: ClientId, payload: LocationPreferencesPatch, response: Response, db: DB, context: CurrentWorkspace) -> dict:
    changes = payload.model_dump(exclude_unset=True)
    for key in ("allow_ip", "allow_device"):
        if changes.get(key) is None:
            changes.pop(key, None)
    response.headers["Cache-Control"] = "no-store"
    return _personal(db, context).write(location_preference_key(client_id), lambda current: LocationPreferences.model_validate({
        **(current or {}), **changes,
    }).model_dump())


@router.get("/location/cities")
def search_location_cities(
    response: Response,
    context: CurrentWorkspace,
    q: str = Query(..., min_length=1, max_length=120),
    limit: int = Query(6, ge=1, le=10),
) -> dict:
    _ = context
    response.headers["Cache-Control"] = "no-store"
    return {"items": search_cities(q, limit=limit)}


@router.get("/user-preferences/chat-display")
def read_chat_display(db: DB, context: CurrentWorkspace) -> dict:
    return _personal(db, context).read("chat-display", {"stream_stats": True, "cache_hit": True})


@router.patch("/user-preferences/chat-display")
def patch_chat_display(payload: DisplayPatch, db: DB, context: CurrentWorkspace) -> dict:
    return _personal(db, context).write("chat-display", lambda current: {
        **(current or {}), **payload.model_dump(exclude_none=True),
    })


@router.get("/user-preferences/memory-composer")
def read_memory_composer(db: DB, context: CurrentWorkspace) -> dict:
    return _personal(db, context).read("memory-composer", {"model": None})


@router.put("/user-preferences/memory-composer")
def put_memory_composer(payload: MemoryComposerPreference, db: DB, context: CurrentWorkspace) -> dict:
    return _personal(db, context).write("memory-composer", lambda _: payload.model_dump())


@router.get("/user-preferences/workbench-tabs")
def read_workbench_tabs(db: DB, context: CurrentWorkspace) -> dict:
    return _personal(db, context).read("workbench-tabs", [])


@router.put("/user-preferences/workbench-tabs")
def put_workbench_tabs(payload: WorkbenchTabsPreference, db: DB, context: CurrentWorkspace) -> dict:
    return _personal(db, context).write(
        "workbench-tabs", lambda _: [tab.model_dump(exclude_none=True) for tab in payload.tabs],
        expected_revision=payload.expected_revision,
    )


@router.put("/settings/{key}", response_model=SettingView)
def update_setting(
    key: str,
    payload: SettingUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
) -> SettingView:
    if key in {"memory.shared_policy", "memory.enhancement"}:
        context.require_permission("workspace.manage")
    if key in SETTING_STORAGE_KEYS:
        context.require_permission("workspace.manage")
        lock_workspace_settings(db, context.workspace_id)
    return SettingView.model_validate(
        SettingsService(db, context.workspace_id, context.principal.user_id).update(key, payload)
    )
