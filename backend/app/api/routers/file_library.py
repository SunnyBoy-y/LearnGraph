from typing import Annotated, Literal

from fastapi import APIRouter, Query, UploadFile, status

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.domain.schemas.common import ActionResponse
from app.domain.schemas.file_library import (
    CleanupRequest, FolderView, FolderWrite, LibraryMove, OrganizationPlan, OrganizationRequest,
)
from app.domain.schemas.files import FilePageView, FileStatisticsView, FileView
from app.services.library_cleanup import LibraryCleanup
from app.services.storage_inventory import StorageInventory
from app.services.file_library import FileLibraryService
from app.services.file_browser import FileBrowser

router = APIRouter(prefix="/library", tags=["file-library"])


@router.get("/page", response_model=FilePageView, response_model_exclude_none=True)
def library_page(db: DB, context: CurrentWorkspace,
                 page: Annotated[int, Query(ge=1)] = 1,
                 page_size: Annotated[int, Query(ge=1, le=200)] = 20,
                 q: Annotated[str, Query(max_length=200)] = "",
                 status: Literal["all", "indexed", "pending", "attachment", "processing", "failed", "unavailable"] = "all",
                 origin: Literal["all", "learning", "conversation", "generated", "other"] = "all",
                 category: Literal["all", "image", "document", "spreadsheet", "powerpoint", "pdf", "audio", "video", "archive", "other"] = "all",
                 sort: Literal["recent", "oldest", "name-asc", "name-desc", "size-desc", "size-asc"] = "recent",
                 directory: Annotated[str, Query(max_length=100)] = "", include_stats: bool = True):
    return FileBrowser(db, context).page(page=page, page_size=page_size, q=q, status=status,
        origin=origin, category=category, sort=sort, directory=directory, include_stats=include_stats)


@router.get("/stats", response_model=FileStatisticsView)
def library_statistics(db: DB, context: CurrentWorkspace,
                       origin: Literal["all", "learning", "conversation", "generated", "other"] = "all",
                       directory: Annotated[str, Query(max_length=100)] = ""):
    return FileBrowser(db, context).statistics(origin=origin, directory=directory)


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
def scan_cleanup(db: DB, context: CurrentWorkspace, settings: AppSettings, details: bool = False):
    cleaner = LibraryCleanup(db, context, settings)
    return cleaner.report() if details else cleaner.scan()


@router.post('/restore/{token}')
def restore_object(token: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
                   file: UploadFile | None = None):
    return StorageInventory(LibraryCleanup(db, context, settings)).scan().restore(token, file)


@router.post('/cleanup')
def clean_files(payload: CleanupRequest, db: DB, context: CurrentWorkspace, settings: AppSettings):
    return LibraryCleanup(db, context, settings).clean(payload.ids)
