from __future__ import annotations

from pathlib import Path
from urllib.parse import quote

from typing import Annotated, Literal
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from starlette.concurrency import run_in_threadpool
from fastapi import APIRouter, Depends, File, Header, Query, Request, Response, UploadFile, status
from fastapi.security import HTTPAuthorizationCredentials
from fastapi.responses import FileResponse, StreamingResponse

from app.api.deps import AppSettings, CurrentWorkspace, DB, authenticate_principal, bearer, workspace_context
from app.core.errors import AppError
from app.domain.schemas.common import ActionResponse
from app.domain.models import ChatSession, FileRecord, FileReference, ImageGenerationTask, Message, SessionWorkspaceEntry
from app.domain.schemas.files import (
    ChunkUploadInitRequest,
    ChunkUploadPartView,
    ChunkUploadSessionView,
    DocumentJobCreate,
    DocumentJobView,
    FileParserCapabilityView,
    AudioTranscriptionAsyncCreate,
    AudioTranscriptionCreate,
    AudioTranscriptionView,
    FileBatchDeleteConfirm,
    FileBatchDeleteImpact,
    FileBatchDeleteResponse,
    FileBatchSelection,
    FileReferenceCreate,
    FileReferenceView,
    FileStorageSummary,
    FileTextChunkView,
    FileView,
)
from app.domain.schemas.workflow import DeleteConfirm, DeleteImpact
from app.services.files import FileService
from app.services.file_previews import FilePreviewService
from app.services.file_stream_tickets import issue_file_stream_ticket, read_file_stream_ticket
from app.services.authorization import AuthorizationService
from app.services.document_learning import DocumentLearningService
from app.api.routers.file_library import router as file_library_router


router = APIRouter(prefix="/files", tags=["files"])
router.include_router(file_library_router)


def _content_disposition(original_name: str) -> str:
    """Build an HTTP-safe attachment name without losing the Unicode filename."""
    filename = Path(original_name).name or "download"
    ascii_stem = "".join(
        character
        if character.isascii()
        and 0x20 <= ord(character) < 0x7F
        and character not in {'"', "\\", ";"}
        else "_"
        for character in Path(filename).stem
    ).strip(" ._")
    ascii_suffix = "".join(
        character
        for character in Path(filename).suffix
        if character.isascii() and (character.isalnum() or character in {".", "_", "-"})
    )
    ascii_fallback = f"{ascii_stem or 'download'}{ascii_suffix}"
    encoded_filename = quote(filename, safe="")
    return (
        f'attachment; filename="{ascii_fallback}"; '
        f"filename*=UTF-8''{encoded_filename}"
    )


def service(db: DB, context: CurrentWorkspace, settings: AppSettings) -> FileService:
    return FileService(db, context.workspace_id, context.principal.user_id, settings)


def _require_file_access(
    db: DB,
    context: CurrentWorkspace,
    file_id: str,
    permission: str,
) -> None:
    if context.verified_resource == ("file", file_id, permission):
        return
    if not AuthorizationService(db, context.principal).can_access_resource(
        context.workspace,
        "file",
        file_id,
        permission,
    ):
        raise AppError(404, "not_found", "File not found in this workspace")


@router.get("", response_model=list[FileView])
def list_files(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    q: Annotated[str | None, Query(max_length=200)] = None,
    limit: Annotated[int | None, Query(ge=1, le=50)] = None,
) -> list[FileView]:
    authz = AuthorizationService(db, context.principal)
    # B1-4: batch authorization instead of per-item can_access_resource.
    # When the client asks for a name filter (chat @ mention), use the bounded
    # search path. Unfiltered list remains full-workspace for the materials UI.
    if q is not None and q.strip():
        records = service(db, context, settings).search(q=q, limit=limit or 20)
    elif limit is not None:
        records = service(db, context, settings).search(q=None, limit=limit)
    else:
        records = service(db, context, settings).list()
    # B1-4: batch authorization instead of per-item can_access_resource.
    accessible = authz.filter_accessible_ids(
        context.workspace, "file", [item.id for item in records], "read"
    )
    visible = [FileView.model_validate(item) for item in records if item.id in accessible]
    if q is not None or limit is not None or not visible:
        return visible

    # Older chat uploads shared the same upload endpoint as library uploads.
    # Recover their conversation association from durable links, never from parse state.
    refs = select(FileReference.file_id, Message.session_id, Message.created_at).join(
        Message, Message.id == FileReference.target_id,
    ).where(
        FileReference.workspace_id == context.workspace_id,
        FileReference.target_type == "message",
        FileReference.relation.in_(("chat_context", "attachment", "chat_attachment", "generated_image")),
    ).add_columns(FileReference.relation.label("relation"))
    entries = select(
        SessionWorkspaceEntry.file_id, SessionWorkspaceEntry.chat_session_id,
        SessionWorkspaceEntry.created_at, SessionWorkspaceEntry.source,
    ).where(SessionWorkspaceEntry.workspace_id == context.workspace_id)
    generations = select(
        ImageGenerationTask.file_id, ImageGenerationTask.session_id,
        ImageGenerationTask.created_at, ImageGenerationTask.status,
    ).where(ImageGenerationTask.workspace_id == context.workspace_id, ImageGenerationTask.status == "completed")
    links = refs.union_all(entries, generations).subquery()
    rows = db.execute(
        select(links.c.file_id, ChatSession.id, ChatSession.title, links.c.relation)
        .join(ChatSession, ChatSession.id == links.c.session_id)
        .where(ChatSession.workspace_id == context.workspace_id)
        .order_by(links.c.created_at, ChatSession.id)
    ).all()
    rows = [row for row in rows if row[0] in accessible]
    readable_sessions = authz.filter_accessible_ids(
        context.workspace, "session", list(dict.fromkeys(row[1] for row in rows)), "read",
    ) if rows else set()
    generated_sources = {"agent", "agent_write", "agent_publish", "generated_image", "completed", "image_generation", "learning_package", "graph_cover"}
    attachment_sources = {"chat_attachment", "chat_context", "attachment"}
    session_links: dict[tuple[str, str], tuple[str, str]] = {}
    for file_id, session_id, title, relation in rows:
        if session_id not in readable_sessions:
            continue
        kind = "generated" if relation in generated_sources else "conversation" if relation in attachment_sources else "other"
        session_links.setdefault((file_id, kind), (session_id, title))
    for item in visible:
        if item.source in generated_sources or (item.id, "generated") in session_links:
            item.origin = "generated"
        elif item.source in attachment_sources or (item.source == "upload" and (item.id, "conversation") in session_links):
            item.origin = "conversation"
        elif item.source in {"upload", "library_upload"}:
            item.origin = "learning"
        else:
            item.origin = "other"
        link = session_links.get((item.id, item.origin)) or session_links.get((item.id, "conversation"))
        if link:
            item.source_session_id, item.source_session_title = link
    from app.services.library_directories import attach_directories
    attach_directories(db, context, authz, visible, rows, readable_sessions)
    return visible


@router.get("/lookup", response_model=FileView)
def lookup_file(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    name: Annotated[str, Query(min_length=1, max_length=255)],
    sha256: Annotated[str, Query(min_length=64, max_length=64)],
) -> FileView:
    """Return an existing FileRecord when name + content hash already match.

    Used by the chat composer to reuse a materials-library file without
    re-uploading bytes. Absence is a typed 404 so the client can fall back to
    multipart upload (which still dedups server-side as a second line of defense).
    """

    authz = AuthorizationService(db, context.principal)
    record = service(db, context, settings).lookup_by_name_and_hash(
        original_name=name,
        sha256=sha256,
    )
    if record is None or not authz.can_access_resource(
        context.workspace, "file", record.id, "read"
    ):
        raise AppError(404, "file_not_found", "No matching file in this workspace")
    return FileView.model_validate(record)


@router.get("/storage-summary", response_model=FileStorageSummary)
def file_storage_summary(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> FileStorageSummary:
    authz = AuthorizationService(db, context.principal)
    count, total = db.execute(select(func.count(FileRecord.id), func.coalesce(func.sum(FileRecord.size_bytes), 0)).where(
        FileRecord.workspace_id == context.workspace_id,
        authz.resource_predicate(context.workspace, "file", FileRecord),
    )).one()
    return FileStorageSummary(
        file_count=count,
        total_bytes=int(total),
    )


@router.get("/parser-capabilities", response_model=list[FileParserCapabilityView])
def parser_capabilities(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> list[FileParserCapabilityView]:
    return [
        FileParserCapabilityView.model_validate(item.__dict__)
        for item in service(db, context, settings).capabilities()
    ]


@router.post("", response_model=FileView, status_code=status.HTTP_201_CREATED)
async def upload_file(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    file: UploadFile = File(...),
    source: Literal["upload", "library_upload", "chat_attachment"] = "upload",
) -> FileView:
    handler = await run_in_threadpool(service, db, context, settings)
    return FileView.model_validate(await handler.upload(file, source=source))


@router.post("/uploads/init", response_model=ChunkUploadSessionView, status_code=status.HTTP_201_CREATED)
def init_chunk_upload(
    payload: ChunkUploadInitRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ChunkUploadSessionView:
    result = service(db, context, settings).init_chunk_upload(
        filename=payload.filename,
        total_size=payload.total_size,
        chunk_size=payload.chunk_size,
        content_type=payload.content_type,
        source=payload.source,
        sha256=payload.sha256,
    )
    if result.get("existing_file") is not None:
        result["existing_file"] = FileView.model_validate(result["existing_file"])
    return ChunkUploadSessionView.model_validate(result)


@router.get("/uploads/{upload_id}", response_model=ChunkUploadSessionView)
def get_chunk_upload_status(
    upload_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ChunkUploadSessionView:
    return ChunkUploadSessionView.model_validate(
        service(db, context, settings).get_chunk_upload_status(upload_id)
    )


@router.put("/uploads/{upload_id}/chunks/{chunk_index}", response_model=ChunkUploadPartView)
async def upload_file_chunk(
    upload_id: str,
    chunk_index: int,
    request: Request,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ChunkUploadPartView:
    data = await request.body()
    return ChunkUploadPartView.model_validate(
        await run_in_threadpool(lambda: service(db, context, settings).store_upload_chunk(upload_id, chunk_index, data))
    )


@router.post("/uploads/{upload_id}/complete", response_model=FileView, status_code=status.HTTP_201_CREATED)
async def complete_chunk_upload(
    upload_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> FileView:
    handler = await run_in_threadpool(service, db, context, settings)
    record = await handler.complete_chunk_upload(upload_id)
    return FileView.model_validate(record)


@router.delete("/uploads/{upload_id}", response_model=ActionResponse)
def abort_chunk_upload(
    upload_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ActionResponse:
    service(db, context, settings).abort_chunk_upload(upload_id)
    return ActionResponse(status="deleted", message="Chunk upload session aborted", resource_id=upload_id)


@router.post(
    "/{file_id}/parse",
    response_model=DocumentJobView,
    status_code=status.HTTP_202_ACCEPTED,
)
def parse_file(
    file_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    idempotency_key: Annotated[
        str | None, Header(alias="Idempotency-Key", max_length=128)
    ] = None,
) -> DocumentJobView:
    """B1-8: parse runs on the durable queue; returns a 202 job handle.

    CPU-heavy document parsing (PDF/OCR) no longer blocks the request thread.
    The client polls GET /document-jobs/{job_id} until the job is terminal.
    """
    _require_file_access(db, context, file_id, "write")
    document_service = DocumentLearningService(
        db,
        context.workspace_id,
        context.principal.user_id,
        settings,
    )
    job, _ = document_service.create_job(file_id, DocumentJobCreate(), idempotency_key, dispatch=True)
    return DocumentJobView.model_validate(job)


@router.get("/{file_id}", response_model=FileView)
def get_file(file_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> FileView:
    _require_file_access(db, context, file_id, "read")
    return FileView.model_validate(service(db, context, settings).content_record(file_id))


class FileRename(BaseModel):
    name: str = Field(min_length=1, max_length=255)


@router.post("/{file_id}/save-to-library", response_model=FileView)
def save_file_to_library(
    file_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> FileView:
    """Promote an existing search image without replacing its chat file reference."""
    _require_file_access(db, context, file_id, "write")
    record = service(db, context, settings).content_record(file_id)
    if record.source not in {"external_download", "library_upload"} or record.mime_type not in {"image/jpeg", "image/png", "image/webp"}:
        raise AppError(422, "invalid_library_image", "只支持保存已缓存的检索图片")
    if record.source != "library_upload":
        record.source = "library_upload"
        db.commit()
        db.refresh(record)
    view = FileView.model_validate(record)
    view.origin = "learning"
    return view


@router.patch("/{file_id}", response_model=FileView)
def rename_file(file_id: str, payload: FileRename, db: DB, context: CurrentWorkspace, settings: AppSettings) -> FileView:
    _require_file_access(db, context, file_id, "write")
    record = service(db, context, settings).content_record(file_id)
    name = payload.name.strip()
    if not name or name in {".", ".."} or name.endswith(".") or any(c in '/\\:*?"<>|' or ord(c) < 32 or ord(c) == 127 for c in name):
        raise AppError(422, "invalid_filename", "请输入有效的文件名")
    if Path(name).suffix.casefold() != Path(record.original_name).suffix.casefold():
        raise AppError(422, "invalid_filename", "请保留原有文件扩展名")
    record.original_name = name
    db.commit()
    return FileView.model_validate(record)


@router.get("/{file_id}/preview.pdf")
def preview_office(file_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> Response:
    _require_file_access(db, context, file_id, "read")
    record = service(db, context, settings).content_record(file_id)
    path = FilePreviewService(db, context.workspace_id, context.principal.user_id, settings).office_pdf(record)
    return FileResponse(path, media_type="application/pdf", headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


@router.get("/{file_id}/archive")
def preview_archive(
    file_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
    entry: Annotated[int | None, Query(ge=0, lt=10_000)] = None,
    revision: Annotated[str | None, Query(max_length=64)] = None,
) -> Response:
    from app.services.session_file_content import SessionFileObject, archive_response

    _require_file_access(db, context, file_id, "read")
    files = service(db, context, settings)
    record = files.content_record(file_id)
    return archive_response(SessionFileObject(files.storage, record.object_key, record.size_bytes, record.sha256, record.original_name), entry, revision, settings)


@router.get("/{file_id}/stream-ticket")
def file_stream_ticket(file_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
                       credentials: Annotated[HTTPAuthorizationCredentials, Depends(bearer)]) -> dict:
    _require_file_access(db, context, file_id, "read")
    return {"ticket": issue_file_stream_ticket(settings, file_id, context.workspace_id, credentials.credentials)}


@router.get("/{file_id}/stream")
def stream_file(
    file_id: str,
    request: Request,
    db: DB,
    settings: AppSettings,
    ticket: Annotated[str, Query(min_length=1, max_length=4096)],
    playable: Annotated[bool, Query()] = False,
) -> Response:
    value = read_file_stream_ticket(settings, file_id, ticket)
    # Reuse ordinary session, membership and file ACL checks on every range,
    # including logout/revocation. The scoped ticket is never a login token.
    principal = authenticate_principal(
        HTTPAuthorizationCredentials(scheme="Bearer", credentials=value["bearer"]),
        db,
        update_last_seen=False,
    )
    context = workspace_context(request, value["workspace"], principal, db)
    _require_file_access(db, context, file_id, "read")
    file_service = service(db, context, settings)
    record = file_service.content_record(file_id)
    if playable:
        from app.services.chat_attachment_policy import is_audio_attachment

        if is_audio_attachment(record):
            wav_path = FilePreviewService(
                db, context.workspace_id, context.principal.user_id, settings
            ).playable_audio_wav(record, file_service.storage)
            if wav_path is not None:
                return FileResponse(
                    wav_path,
                    media_type="audio/wav",
                    headers={
                        "Cache-Control": "private, no-store",
                        "X-Content-Type-Options": "nosniff",
                    },
                )
    return _serve_file_content(request, file_service, record)


@router.get("/{file_id}/content")
def download_file(
    file_id: str,
    request: Request,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> Response:
    _require_file_access(db, context, file_id, "read")
    file_service = service(db, context, settings)
    record = file_service.content_record(file_id)
    return _serve_file_content(request, file_service, record)


def _serve_file_content(
    request: Request,
    file_service: FileService,
    record: FileRecord,
) -> Response:
    start = 0
    end = record.size_bytes - 1
    status_code = status.HTTP_200_OK
    etag = f'"sha256-{record.sha256}"'
    range_header = request.headers.get("range")
    if_range = request.headers.get("if-range")
    if range_header and if_range and if_range.strip() != etag:
        range_header = None
    if range_header:
        if range_header[:6].casefold() != "bytes=" or "," in range_header:
            return Response(status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE)
        raw_range = range_header[6:]
        if "-" not in raw_range:
            return Response(status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE)
        raw_start, raw_end = raw_range.split("-", 1)
        try:
            if not raw_start:
                suffix = int(raw_end)
                if suffix <= 0:
                    raise ValueError
                start = max(0, record.size_bytes - suffix)
            else:
                start = int(raw_start)
                end = int(raw_end) if raw_end else end
        except ValueError:
            return Response(status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE)
        if start < 0 or start >= record.size_bytes or end < start:
            return Response(
                status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE,
                headers={"Content-Range": f"bytes */{record.size_bytes}"},
            )
        end = min(end, record.size_bytes - 1)
        status_code = status.HTTP_206_PARTIAL_CONTENT
    length = max(0, end - start + 1)
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store",
        "Content-Disposition": _content_disposition(record.original_name),
        "Content-Length": str(length),
        "ETag": etag,
    }
    if status_code == status.HTTP_206_PARTIAL_CONTENT:
        headers["Content-Range"] = f"bytes {start}-{end}/{record.size_bytes}"
    return StreamingResponse(
        file_service.storage.iter_bytes(
            record.object_key,
            offset=start,
            length=length,
        ),
        status_code=status_code,
        media_type=record.mime_type,
        headers=headers,
    )


@router.get("/{file_id}/chunks", response_model=list[FileTextChunkView])
def list_file_chunks(file_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> list[FileTextChunkView]:
    _require_file_access(db, context, file_id, "read")
    return [
        FileTextChunkView.model_validate(item)
        for item in service(db, context, settings).list_chunks(file_id)
    ]


@router.get("/{file_id}/transcriptions", response_model=list[AudioTranscriptionView])
def list_file_transcriptions(
    file_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings
) -> list[AudioTranscriptionView]:
    _require_file_access(db, context, file_id, "read")
    return [
        AudioTranscriptionView.model_validate(item)
        for item in service(db, context, settings).list_transcriptions(file_id)
    ]


@router.post(
    "/{file_id}/transcriptions",
    response_model=AudioTranscriptionView,
    status_code=status.HTTP_201_CREATED,
)
def transcribe_file(
    file_id: str,
    payload: AudioTranscriptionCreate,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key", min_length=1, max_length=128)],
) -> AudioTranscriptionView:
    _require_file_access(db, context, file_id, "read")
    return AudioTranscriptionView.model_validate(
        service(db, context, settings).transcribe(file_id, payload, idempotency_key)
    )


@router.post(
    "/{file_id}/transcriptions/async",
    response_model=AudioTranscriptionView,
    status_code=status.HTTP_201_CREATED,
)
def transcribe_file_async(
    file_id: str,
    payload: AudioTranscriptionAsyncCreate,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key", min_length=1, max_length=128)],
    max_wait: Annotated[float, Query(alias="maxWaitSeconds", ge=1, le=300)] = 60.0,
) -> AudioTranscriptionView:
    """DashScope 录音文件识别：提交公网音频 URL；超时返回 processing 供轮询。"""
    _require_file_access(db, context, file_id, "read")
    return AudioTranscriptionView.model_validate(
        service(db, context, settings).transcribe_file_async(
            file_id,
            payload,
            idempotency_key,
            max_wait_seconds=max_wait,
        )
    )


@router.get("/{file_id}/transcriptions/{transcription_id}", response_model=AudioTranscriptionView)
def poll_file_transcription(
    file_id: str,
    transcription_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    max_wait: Annotated[float, Query(alias="maxWaitSeconds", ge=1, le=300)] = 120.0,
) -> AudioTranscriptionView:
    """续查一条 processing 中的异步录音识别任务，直至完成/失败或超时。"""
    _require_file_access(db, context, file_id, "read")
    return AudioTranscriptionView.model_validate(
        service(db, context, settings).poll_file_transcription(
            transcription_id, max_wait_seconds=max_wait
        )
    )


@router.get("/{file_id}/references", response_model=list[FileReferenceView])
def list_file_references(
    file_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> list[FileReferenceView]:
    _require_file_access(db, context, file_id, "read")
    return [
        FileReferenceView.model_validate(item)
        for item in service(db, context, settings).list_references(file_id)
    ]


@router.post(
    "/{file_id}/references",
    response_model=FileReferenceView,
    status_code=status.HTTP_201_CREATED,
    deprecated=True,
)
def create_file_reference(
    file_id: str,
    payload: FileReferenceCreate,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> FileReferenceView:
    _require_file_access(db, context, file_id, "write")
    if payload.target_type == "graph" and not AuthorizationService(db, context.principal).can_access_resource(
        context.workspace, "graph", payload.target_id, "write",
    ):
        raise AppError(404, "not_found", "Graph not found or not editable in this workspace")
    return FileReferenceView.model_validate(
        service(db, context, settings).add_reference(file_id, payload)
    )


@router.get("/{file_id}/delete-impact", response_model=DeleteImpact)
def file_delete_impact(
    file_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> DeleteImpact:
    _require_file_access(db, context, file_id, "delete")
    return service(db, context, settings).delete_impact(file_id)


@router.post("/batch-delete-impact", response_model=FileBatchDeleteImpact)
def file_batch_delete_impact(
    payload: FileBatchSelection,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> FileBatchDeleteImpact:
    for file_id in payload.file_ids:
        _require_file_access(db, context, file_id, "delete")
    return service(db, context, settings).batch_delete_impact(payload.file_ids)


@router.post("/batch-delete", response_model=FileBatchDeleteResponse)
def delete_files_batch(
    payload: FileBatchDeleteConfirm,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> FileBatchDeleteResponse:
    for file_id in payload.file_ids:
        _require_file_access(db, context, file_id, "delete")
    return service(db, context, settings).delete_batch(
        payload.file_ids, payload.confirmation_text
    )


@router.post("/{file_id}/delete", response_model=ActionResponse)
def delete_file_confirmed(
    file_id: str,
    payload: DeleteConfirm,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ActionResponse:
    _require_file_access(db, context, file_id, "delete")
    impact = service(db, context, settings).delete_confirmed(
        file_id, payload.confirmation_text
    )
    return ActionResponse(
        status="deleted",
        message="File, chunks, and reviewed reference links were deleted",
        resource_id=file_id,
        details={"impacts": [item.model_dump() for item in impact.impacts]},
    )


@router.delete("/{file_id}", response_model=ActionResponse, deprecated=True)
def delete_file(file_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> ActionResponse:
    _require_file_access(db, context, file_id, "delete")
    service(db, context, settings).delete(file_id)
    return ActionResponse(status="deleted", message="File metadata and local object were deleted", resource_id=file_id)
