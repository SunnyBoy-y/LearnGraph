"""Explicit OA PDF import into the existing file reader, without auto-indexing."""
from __future__ import annotations

import hashlib
import re
from io import BytesIO
from typing import Callable
from uuid import NAMESPACE_URL, uuid4, uuid5

from pypdf import PdfReader
from sqlalchemy import select, func
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers, UploadFile

from app.core.errors import AppError
from app.domain.models import AuditEvent, FileRecord, FileReference, SourceRecord
from app.domain.schemas.files import FileReferenceCreate, FileView
from app.domain.schemas.papers import Paper, PaperDocumentView, PaperImportResponse, PaperReadRequest, PaperSaveRequest
from app.domain.schemas.sources import SourceRecordView
from app.providers.remote.papers import normalized_paper_id
from app.services.files import FileService
from app.services.file_references import FileReferenceService
from app.services.papers import PaperService


class PaperDocumentService(PaperService):
    def __init__(self, *args, file_access: Callable[[str, str], bool] | None = None, **kwargs):
        super().__init__(*args, **kwargs)
        self.file_access = file_access

    def _file_allowed(self, file: FileRecord, action: str) -> bool:
        return self.file_access is None or self.file_access(file.id, action)

    def _records(self, *, source_id: str | None = None, request: PaperReadRequest | None = None):
        # Generic file-reference metadata is user-editable. Only a matching,
        # server-created import audit is proof of the original document.
        statement = select(FileReference, FileRecord, SourceRecord, AuditEvent).join(
            FileRecord, FileRecord.id == FileReference.file_id,
        ).join(SourceRecord, SourceRecord.id == FileReference.target_id).join(
            AuditEvent, (AuditEvent.resource_id == FileReference.id) &
            (AuditEvent.resource_type == "file_reference") & (AuditEvent.action == "paper.import_document") &
            (AuditEvent.outcome == "success"),
        ).where(
            FileReference.workspace_id == self.workspace_id, FileReference.target_type == "source",
            FileReference.relation == "paper_original", FileRecord.workspace_id == self.workspace_id,
            FileRecord.lifecycle_status == "active", FileRecord.storage_status == "stored",
            FileRecord.mime_type == "application/pdf", SourceRecord.workspace_id == self.workspace_id,
            AuditEvent.workspace_id == self.workspace_id,
        ).order_by(AuditEvent.created_at.desc(), AuditEvent.id.desc())
        if source_id:
            statement = statement.where(SourceRecord.id == source_id)
        if request:
            statement = statement.where(AuditEvent.details["provider"].as_string() == request.provider,
                                        AuditEvent.details["paper_id"].as_string() == request.paper_id)
        seen = set()
        for _reference, file, source, event in self.db.execute(statement.limit(200)).all():
            proof = event.details if isinstance(event.details, dict) else {}
            metadata = source.metadata_json if isinstance(source.metadata_json, dict) else {}
            if (file.id in seen or metadata.get("kind") != "paper" or
                proof.get("file_id") != file.id or proof.get("source_id") != source.id or
                proof.get("document_sha256") != file.sha256 or proof.get("provider") not in {"openalex", "arxiv"} or
                not isinstance(proof.get("paper_id"), str) or not isinstance(proof.get("original_url"), str)):
                continue
            seen.add(file.id)
            yield file, source, proof

    @staticmethod
    def _view(file: FileRecord, source: SourceRecord, proof: dict) -> PaperDocumentView:
        return PaperDocumentView(file=FileView.model_validate(file), source_id=source.id,
            provider=proof["provider"], paper_id=proof["paper_id"], original_url=proof["original_url"],
            document_sha256=proof["document_sha256"])

    def documents(self, source_id: str) -> list[PaperDocumentView]:
        source = self.db.scalar(select(SourceRecord).where(SourceRecord.id == source_id,
            SourceRecord.workspace_id == self.workspace_id))
        if source is None or source.metadata_json.get("kind") != "paper" or (
            self.source_access and not self.source_access(source_id, "read")
        ):
            raise AppError(404, "source_not_found", "Source was not found")
        return [self._view(file, record, proof) for file, record, proof in self._records(source_id=source_id)
                if self._file_allowed(file, "read")]

    def _cached(self, request: PaperReadRequest) -> PaperImportResponse | None:
        for file, source, proof in self._records(request=request):
            if not self._file_allowed(file, "read") or (self.source_access and not self.source_access(source.id, "read")):
                raise AppError(404, "paper_document_not_found", "论文 PDF 不存在或当前账号无权读取")
            self.audit.record(actor_id=self.actor_id, action="paper.import_reused", resource_type="file",
                              resource_id=file.id, details={"source_id": source.id})
            self.db.commit()
            return PaperImportResponse(**self._view(file, source, proof).model_dump(),
                source=SourceRecordView.model_validate(source), reused=True)
        return None

    @staticmethod
    def _validate_document(data: bytes) -> None:
        try:
            reader = PdfReader(BytesIO(data))
            if reader.is_encrypted:
                raise AppError(422, "paper_pdf_encrypted", "公开 PDF 已加密，未导入；可在原网站核实访问条件")
            if not 1 <= len(reader.pages) <= 200:
                raise AppError(422, "paper_pdf_page_limit", "仅支持导入 1 至 200 页的公开论文 PDF")
        except AppError:
            raise
        except Exception as exc:
            raise AppError(422, "paper_pdf_invalid", "无法验证 PDF 文件结构，未导入到资料库") from exc

    @staticmethod
    def _filename(paper: Paper) -> str:
        title = " ".join(re.sub(r'[<>:"/\\|?*\x00-\x1f]', " ", paper.title).split())[:160].rstrip(". ") or "Paper"
        identity = re.sub(r"[^A-Za-z0-9_.-]", "-", paper.paper_id)[:60]
        return f"{title} [{paper.provider}-{identity}].pdf"

    async def import_document(self, request: PaperReadRequest) -> PaperImportResponse:
        request = request.model_copy(update={"paper_id": normalized_paper_id(request.provider, request.paper_id)})
        unversioned = request.provider == "arxiv" and not re.search(r"v\d+$", request.paper_id)
        cached = None if unversioned else self._cached(request)
        if cached is not None:
            return cached
        paper = await run_in_threadpool(self._resolve, request)
        if unversioned:
            resolved = request.model_copy(update={"paper_id": paper.paper_id})
            cached = self._cached(resolved)
            if cached is not None:
                return cached
        identity = paper.doi.casefold() if paper.doi else f"{paper.provider}:{paper.paper_id}"
        source_id = str(uuid5(NAMESPACE_URL, f"learngraph:paper:{self.workspace_id}:{identity}"))
        existing_source = self.db.get(SourceRecord, source_id)
        if existing_source and self.source_access and not self.source_access(source_id, "write"):
            raise AppError(404, "source_not_found", "Source was not found")
        response = await run_in_threadpool(self._download_pdf, request, paper,
                                          max_bytes=min(20_000_000, self.settings.max_upload_bytes))
        await run_in_threadpool(self._validate_document, response.data)
        digest = hashlib.sha256(response.data).hexdigest()
        files = FileService(self.db, self.workspace_id, self.actor_id, self.settings)
        filename = self._filename(paper)
        existing = files.lookup_by_name_and_hash(original_name=filename, sha256=digest)
        if existing and existing.lifecycle_status != "active":
            filename = f"{filename[:-4]} ({uuid4().hex[:8]}).pdf"
            existing = None
        if existing and (not self._file_allowed(existing, "read") or not self._file_allowed(existing, "write")):
            raise AppError(404, "paper_document_not_found", "论文 PDF 不存在或当前账号无权关联")
        quota = self.settings.workspace_storage_quota_bytes
        if existing is None and quota and quota > 0:
            used = self.db.scalar(select(func.coalesce(func.sum(FileRecord.size_bytes), 0)).where(
                FileRecord.workspace_id == self.workspace_id, FileRecord.lifecycle_status != "deleted")) or 0
            if used + len(response.data) > quota:
                raise AppError(413, "workspace_storage_quota_exceeded", "工作区剩余空间不足，未导入论文 PDF")
        upload = UploadFile(file=BytesIO(response.data), filename=filename,
                            headers=Headers({"content-type": "application/pdf"}))
        try:
            file = existing or await files.upload(upload, source="library_upload", commit=False)
            if not self._file_allowed(file, "read") or not self._file_allowed(file, "write"):
                raise AppError(404, "paper_document_not_found", "论文 PDF 不存在或当前账号无权关联")
            source = self.save(PaperSaveRequest(provider=paper.provider, paper_id=paper.paper_id), paper=paper, commit=False)
            proof = {"file_id": file.id, "source_id": source.id, "provider": paper.provider,
                     "paper_id": paper.paper_id, "original_url": response.final_url, "document_sha256": digest}
            reference = FileReferenceService(self.db, self.workspace_id).add(file.id, FileReferenceCreate(
                target_type="source", target_id=source.id, relation="paper_original", metadata=proof))
            self.db.flush()
            self.audit.record(actor_id=self.actor_id, action="paper.import_document", resource_type="file_reference",
                              resource_id=reference.id, details=proof)
            self.db.commit()
            return PaperImportResponse(**self._view(file, source, proof).model_dump(),
                source=SourceRecordView.model_validate(source), reused=existing is not None)
        except Exception:
            self.db.rollback()
            raise
        finally:
            await upload.close()
