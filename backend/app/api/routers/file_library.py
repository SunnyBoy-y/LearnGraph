from fastapi import APIRouter, status

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.domain.schemas.common import ActionResponse
from app.domain.schemas.file_library import (
    CleanupRequest, FolderView, FolderWrite, LibraryMove, OrganizationPlan, OrganizationRequest,
)
from app.domain.schemas.files import FileView
from app.services.library_cleanup import LibraryCleanup
from app.services.file_library import FileLibraryService

router = APIRouter(prefix="/library", tags=["file-library"])


@router.get("/folders", response_model=list[FolderView])
def list_folders(db: DB, context: CurrentWorkspace, settings: AppSettings):
    return FileLibraryService(db, context, settings).folders()


@router.post("/folders", response_model=FolderView, status_code=status.HTTP_201_CREATED)
def create_folder(payload: FolderWrite, db: DB, context: CurrentWorkspace, settings: AppSettings):
    return FileLibraryService(db, context, settings).create_folder(payload.path)


@router.patch("/folders/{folder_id}", response_model=FolderView)
def rename_folder(folder_id: str, payload: FolderWrite, db: DB, context: CurrentWorkspace, settings: AppSettings):
    return FileLibraryService(db, context, settings).rename_folder(folder_id, payload.path)


@router.delete("/folders/{folder_id}", response_model=ActionResponse)
def delete_folder(folder_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings):
    FileLibraryService(db, context, settings).delete_folder(folder_id)
    return ActionResponse(status="deleted", message="目录已移除，文件已保留至未归类", resource_id=folder_id)


@router.post("/move", response_model=list[FileView])
def move_files(payload: LibraryMove, db: DB, context: CurrentWorkspace, settings: AppSettings):
    return FileLibraryService(db, context, settings).move(payload.file_ids, payload.folder_id)


@router.post("/organize-preview", response_model=OrganizationPlan)
def preview_organization(payload: OrganizationRequest, db: DB, context: CurrentWorkspace, settings: AppSettings):
    return FileLibraryService(db, context, settings).preview(payload)


@router.post("/organize-apply", response_model=list[FileView])
def apply_organization(payload: OrganizationPlan, db: DB, context: CurrentWorkspace, settings: AppSettings):
    return FileLibraryService(db, context, settings).apply(payload)


@router.get('/cleanup')
def scan_cleanup(db: DB, context: CurrentWorkspace, settings: AppSettings):
    return LibraryCleanup(db, context, settings).scan()


@router.post('/cleanup')
def clean_files(payload: CleanupRequest, db: DB, context: CurrentWorkspace, settings: AppSettings):
    return LibraryCleanup(db, context, settings).clean(payload.ids)
