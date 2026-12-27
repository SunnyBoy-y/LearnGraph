"""Native paper imports use isolated databases and generated PDFs, never user data."""
import asyncio
import hashlib
from datetime import datetime, timezone
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool
from starlette.datastructures import Headers, UploadFile

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.models import AuditEvent, Base, FileRecord, FileReference, SourceCitation, SourceRecord
from app.domain.schemas.files import FileReferenceCreate
from app.domain.schemas.papers import Paper, PaperReadRequest, PaperSaveRequest
from app.services.external_acquisition import AcquisitionApprovalRequired, PublicImageDownloadClient
from app.services.file_references import FileReferenceService
from app.services.files import FileService
from app.services.paper_documents import PaperDocumentService


def pdf_bytes(*, text=True, encrypted=False, pages=1):
    writer = PdfWriter()
    for _ in range(pages):
        page = writer.add_blank_page(width=600, height=800)
        if text:
            font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"), NameObject("/BaseFont"): NameObject("/Helvetica")})
            page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): writer._add_object(font)})})
            stream = DecodedStreamObject()
            stream.set_data(b"BT /F1 12 Tf 50 700 Td (Exact original paper evidence.) Tj ET")
            page[NameObject("/Contents")] = writer._add_object(stream)
    if encrypted:
        writer.encrypt("test-only-password")
    output = BytesIO()
    writer.write(output)
    return output.getvalue()


@pytest.fixture
def env(tmp_path, monkeypatch):
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    db = Session(engine)
    from app.domain.models import WorkspaceSetting
    db.add(WorkspaceSetting(workspace_id="paper-tests", key="access.allowlist", value={"allow_all": False, "allowed_domains": []}))
    db.commit()
    paper = Paper(provider="arxiv", paper_id="2401.12345v1", title="Learning: Original / Evidence", authors=["Example Researcher"],
        url="https://arxiv.org/abs/2401.12345v1", pdf_url="https://papers.example/paper.pdf", abstract="Abstract, not full text.",
        open_access=True, publication_type="preprint", evidence_kind="abstract", fetched_at=datetime.now(timezone.utc))
    provider = MagicMock()
    provider.resolve.return_value = paper
    payload = pdf_bytes()
    download = MagicMock(return_value=SimpleNamespace(data=payload, final_url=paper.pdf_url))
    monkeypatch.setattr(PublicImageDownloadClient, "_download", download)
    settings = Settings(storage_root=tmp_path)
    service = PaperDocumentService(db, "paper-tests", "reader", settings, provider=provider)
    yield SimpleNamespace(db=db, service=service, provider=provider, download=download, payload=payload, paper=paper)
    db.close()
    engine.dispose()


def request(**overrides):
    return PaperReadRequest(provider="arxiv", paper_id="2401.12345v1", **{"authorized_domains": ["papers.example"], **overrides})


def count(db, model):
    return db.scalar(select(func.count()).select_from(model))


def test_import_has_no_effect_without_domain_consent(env):
    with pytest.raises(AppError) as exc:
        asyncio.run(env.service.import_document(request(authorized_domains=[])))
    assert exc.value.code == "paper_domain_authorization_required"
    env.download.assert_not_called()
    assert count(env.db, FileRecord) == count(env.db, SourceRecord) == 0


def test_import_preserves_original_bytes_and_metadata_without_claiming_body_read(env):
    result = asyncio.run(env.service.import_document(request()))
    file, content = FileService(env.db, "paper-tests", "reader", env.service.settings).content(result.file.id)
    assert content == env.payload and file.sha256 == hashlib.sha256(env.payload).hexdigest()
    assert result.document_sha256 == file.sha256 and result.original_url == env.paper.pdf_url
    assert file.source == "library_upload" and file.parse_status == "not_requested"
    assert "/" not in file.original_name and ":" not in file.original_name and file.original_name.endswith(".pdf")
    assert result.source.metadata_json["page_read"] is False and result.source.cache_status == "abstract"
    assert count(env.db, SourceCitation) == 0
    assert len(env.service.documents(result.source.id)) == 1


def test_repeat_import_reuses_the_native_file_without_any_upstream_lookup(env):
    first = asyncio.run(env.service.import_document(request()))
    second = asyncio.run(env.service.import_document(request(authorized_domains=[])))
    assert second.file.id == first.file.id and second.reused
    assert count(env.db, FileRecord) == count(env.db, SourceRecord) == count(env.db, FileReference) == 1
    assert env.provider.resolve.call_count == env.download.call_count == 1


def test_unversioned_import_rechecks_metadata_but_reuses_the_resolved_original(env):
    unversioned = request().model_copy(update={"paper_id": "2401.12345"})
    first = asyncio.run(env.service.import_document(unversioned))
    second = asyncio.run(env.service.import_document(unversioned))
    assert first.file.id == second.file.id and second.reused
    assert env.provider.resolve.call_count == 2
    assert env.download.call_count == 1


def test_unversioned_import_does_not_reuse_an_older_version_after_the_provider_updates(env):
    unversioned = request().model_copy(update={"paper_id": "2401.12345"})
    first = asyncio.run(env.service.import_document(unversioned))
    latest_paper = env.paper.model_copy(update={"paper_id": "2401.12345v2", "pdf_url": "https://papers.example/paper-v2.pdf"})
    env.provider.resolve.return_value = latest_paper
    env.download.return_value = SimpleNamespace(data=env.payload + b"\n% version 2\n", final_url=latest_paper.pdf_url)
    latest = asyncio.run(env.service.import_document(unversioned))
    repeated = asyncio.run(env.service.import_document(unversioned))
    assert latest.paper_id == "2401.12345v2" and first.file.id != latest.file.id
    assert repeated.file.id == latest.file.id and repeated.reused
    assert env.download.call_count == 2 and count(env.db, FileRecord) == 2
    assert env.service.documents(first.source.id)[0].file.id == first.file.id


def test_import_does_not_downgrade_saved_full_text_or_replace_citations(env):
    source = env.service.save(PaperSaveRequest(**request().model_dump(), include_full_text=True))
    quotes = [(row.locator, row.quote) for row in env.db.scalars(select(SourceCitation)).all()]
    result = asyncio.run(env.service.import_document(request()))
    assert result.source.id == source.id and result.source.cache_status == "full_text"
    assert [(row.locator, row.quote) for row in env.db.scalars(select(SourceCitation)).all()] == quotes


def test_import_accepts_scanned_pdf_for_native_reading_without_ocr_claims(env):
    env.download.return_value = SimpleNamespace(data=pdf_bytes(text=False), final_url=env.paper.pdf_url)
    result = asyncio.run(env.service.import_document(request()))
    assert result.file.mime_type == "application/pdf" and not result.source.metadata_json["page_read"]


@pytest.mark.parametrize("payload,code", [(b"<html>sign in</html>", "paper_not_pdf"), (b"%PDF-1.4 invalid", "paper_pdf_invalid")])
def test_invalid_downloads_do_not_create_sources_or_files(env, payload, code):
    env.download.return_value = SimpleNamespace(data=payload, final_url=env.paper.pdf_url)
    with pytest.raises(AppError) as exc:
        asyncio.run(env.service.import_document(request()))
    assert exc.value.code == code
    assert count(env.db, FileRecord) == count(env.db, SourceRecord) == 0


@pytest.mark.parametrize("options,code", [({"encrypted": True}, "paper_pdf_encrypted"), ({"pages": 201}, "paper_pdf_page_limit")])
def test_import_validates_pdf_structure_and_bounds_before_writing(env, options, code):
    env.download.return_value = SimpleNamespace(data=pdf_bytes(**options), final_url=env.paper.pdf_url)
    with pytest.raises(AppError) as exc:
        asyncio.run(env.service.import_document(request()))
    assert exc.value.code == code
    assert count(env.db, FileRecord) == count(env.db, SourceRecord) == 0


def test_redirect_requires_separate_approval_before_any_persistence(env):
    env.download.side_effect = AcquisitionApprovalRequired("cdn.other.example")
    with pytest.raises(AppError) as exc:
        asyncio.run(env.service.import_document(request()))
    assert exc.value.code == "paper_redirect_authorization_required"
    assert count(env.db, FileRecord) == count(env.db, SourceRecord) == 0


def test_quota_rejection_does_not_leave_a_metadata_only_import(env):
    env.service.settings.workspace_storage_quota_bytes = 1
    with pytest.raises(AppError) as exc:
        asyncio.run(env.service.import_document(request()))
    assert exc.value.code == "workspace_storage_quota_exceeded"
    assert count(env.db, FileRecord) == count(env.db, SourceRecord) == 0


def test_reference_failure_rolls_back_file_source_and_audit_rows(env, monkeypatch):
    def fail(*_args, **_kwargs):
        raise RuntimeError("test reference failure")
    monkeypatch.setattr(FileReferenceService, "add", fail)
    with pytest.raises(RuntimeError, match="reference failure"):
        asyncio.run(env.service.import_document(request()))
    assert count(env.db, FileRecord) == count(env.db, SourceRecord) == count(env.db, FileReference) == 0
    assert count(env.db, AuditEvent) == 0


def test_file_and_source_acl_apply_to_reuse_and_document_listing(env):
    result = asyncio.run(env.service.import_document(request()))
    env.service.file_access = lambda *_: False
    assert env.service.documents(result.source.id) == []
    with pytest.raises(AppError) as exc:
        asyncio.run(env.service.import_document(request()))
    assert exc.value.status_code == 404
    env.service.file_access = None
    env.service.source_access = lambda *_: False
    with pytest.raises(AppError):
        env.service.documents(result.source.id)
    with pytest.raises(AppError):
        asyncio.run(env.service.import_document(request()))
    assert env.download.call_count == 1


def test_a_generic_reference_cannot_forge_an_original_paper_document(env):
    source = env.service.save(PaperSaveRequest(provider=env.paper.provider, paper_id=env.paper.paper_id))
    forged = FileRecord(workspace_id="paper-tests", original_name="forged.pdf", object_key="forged", mime_type="application/pdf",
        size_bytes=len(env.payload), sha256=hashlib.sha256(env.payload).hexdigest(), storage_status="stored")
    env.db.add(forged)
    env.db.flush()
    FileReferenceService(env.db, "paper-tests").add(forged.id, FileReferenceCreate(target_type="source", target_id=source.id,
        relation="paper_original", metadata={"provider": env.paper.provider, "paper_id": env.paper.paper_id,
        "file_id": forged.id, "source_id": source.id, "document_sha256": forged.sha256, "original_url": env.paper.pdf_url}))
    env.db.commit()
    assert env.service.documents(source.id) == []
    result = asyncio.run(env.service.import_document(request()))
    assert result.file.id != forged.id and env.download.call_count == 1
    assert [item.file.id for item in env.service.documents(source.id)] == [result.file.id]


def test_a_deleted_import_is_not_revived_or_overwritten(env):
    first = asyncio.run(env.service.import_document(request()))
    old = env.db.get(FileRecord, first.file.id)
    old.lifecycle_status = "deleted"
    env.db.commit()
    second = asyncio.run(env.service.import_document(request()))
    assert second.file.id != first.file.id
    assert env.db.get(FileRecord, first.file.id).lifecycle_status == "deleted"
    assert [item.file.id for item in env.service.documents(second.source.id)] == [second.file.id]


def test_normal_renamed_uploads_still_deduplicate_but_original_provenance_is_separate(env):
    files = FileService(env.db, 'paper-tests', 'reader', env.service.settings)

    async def upload(name):
        value = UploadFile(file=BytesIO(env.payload), filename=name,
                           headers=Headers({'content-type': 'application/pdf'}))
        try:
            return await files.upload(value)
        finally:
            await value.close()

    first = asyncio.run(upload('ordinary.pdf'))
    renamed = asyncio.run(upload('renamed.pdf'))
    assert first.id == renamed.id
    assert count(env.db, FileRecord) == 1
    original = asyncio.run(env.service.import_document(request()))
    assert original.file.id != first.id
    assert original.file.source == 'library_upload'
    assert count(env.db, FileRecord) == 2
    assert FileService(env.db, 'paper-tests', 'reader', env.service.settings).content(first.id)[1] == env.payload


def test_normal_upload_deduplication_does_not_resurrect_a_deleted_identity(env):
    files = FileService(env.db, 'paper-tests', 'reader', env.service.settings)

    async def upload():
        value = UploadFile(file=BytesIO(env.payload), filename='ordinary.pdf')
        try:
            return await files.upload(value)
        finally:
            await value.close()

    first = asyncio.run(upload())
    first.lifecycle_status = 'deleted'
    env.db.commit()
    second = asyncio.run(upload())
    assert second.id != first.id
    assert env.db.get(FileRecord, first.id).lifecycle_status == 'deleted'
    assert files.content(second.id)[1] == env.payload


def test_original_document_links_do_not_cross_workspace_boundaries(env):
    result = asyncio.run(env.service.import_document(request()))
    other = PaperDocumentService(env.db, "other-workspace", "reader", env.service.settings, provider=env.provider)
    with pytest.raises(AppError) as exc:
        other.documents(result.source.id)
    assert exc.value.status_code == 404
    imported = asyncio.run(other.import_document(request()))
    assert imported.source.id != result.source.id and imported.file.workspace_id == "other-workspace"
    assert imported.file.id != result.file.id
