from __future__ import annotations

from fastapi import APIRouter

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.domain.schemas.browser_profiles import (
    BrowserProfileCreateRequest,
    BrowserProfileListResponse,
    BrowserProfileStorageStateUpdateRequest,
    BrowserProfileView,
)
from app.services.browser_profiles import BrowserProfileService

router = APIRouter(prefix="/browser-profiles", tags=["browser-profiles"])


def _service(db: DB, context: CurrentWorkspace, settings: AppSettings) -> BrowserProfileService:
    return BrowserProfileService(db, context.workspace_id, context.principal.user_id, settings)


@router.get("", response_model=BrowserProfileListResponse)
def list_browser_profiles(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> BrowserProfileListResponse:
    return BrowserProfileListResponse(items=_service(db, context, settings).list_profiles())


@router.post("", response_model=BrowserProfileView, status_code=201)
def create_browser_profile(
    payload: BrowserProfileCreateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> BrowserProfileView:
    return _service(db, context, settings).create_profile(payload)


@router.put("/{profile_id}/storage-state", response_model=BrowserProfileView)
def update_browser_profile_storage_state(
    profile_id: str,
    payload: BrowserProfileStorageStateUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> BrowserProfileView:
    return _service(db, context, settings).update_storage_state(profile_id, payload.storage_state)


@router.post("/{profile_id}/revoke", response_model=BrowserProfileView)
def revoke_browser_profile(
    profile_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> BrowserProfileView:
    return _service(db, context, settings).revoke_profile(profile_id)


@router.delete("/{profile_id}", status_code=204)
def delete_browser_profile(
    profile_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> None:
    _service(db, context, settings).delete_profile(profile_id)
