"""Real OCR with no multimodal provider; skipped only when the local runtime is absent."""
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from test_document_visual_http import completed_job, configure_model, execute_queue, reparse, scanned_pdf, upload_and_parse


@pytest.fixture
def offline_ocr(monkeypatch):
    from app.core.config import get_settings
    from app.services import document_vision
    from app.services.document_ocr import TesseractFallback
    settings = get_settings()
    monkeypatch.setattr(settings, 'document_ocr_fallback_enabled', True)
    runtime = TesseractFallback(settings)
    if not runtime.available:
        pytest.skip(runtime.status.reason)
    monkeypatch.setattr(document_vision, 'multimodal_provider_for_workspace', lambda *_args: SimpleNamespace(available=False))
    return runtime


def test_real_ocr_without_model_is_indexed_and_has_no_remote_usage(offline_ocr, client, register_user, auth_headers):
    from app.core.database import SessionLocal
    from app.domain.models import UsageEvent
    token, workspace, _, _ = register_user('local_ocr')
    headers = auth_headers(token, workspace)
    payload = scanned_pdf(native='Exact native heading 1.2345')
    file_id, job_id = upload_and_parse(client, headers, payload)
    execute_queue()
    completed_job(client, headers, job_id)
    chunks = client.get(f'/api/v1/files/{file_id}/chunks', headers=headers).json()
    assert chunks[0]['locator'] == 'page:2'
    assert 'Searchable scanned evidence' in chunks[0]['content']
    assert chunks[0]['content'].count('Exact native heading 1.2345') == 1
    revision = client.get(f'/api/v1/files/{file_id}/document-revisions', headers=headers).json()[0]
    manifest = revision['artifact_manifest']
    assert manifest['vision_pages'] == [] and manifest['ocr_pages'] == [2]
    assert manifest['visual_reader']['mode'] == 'ocr_fallback'
    assert manifest['visual_reader']['engine'] == 'tesseract'
    assert manifest['visual_reader']['languages'] == offline_ocr.status.languages
    assert manifest['visual_reader']['pages'][0]['confidence'] is not None
    assert client.get(f'/api/v1/files/{file_id}/content', headers=headers).content == payload
    result = client.post('/api/v1/document-query/preview', headers=headers, json={'file_ids': [file_id], 'query': 'Searchable scanned evidence'})
    assert result.status_code == 200 and result.json()['hits'][0]['file_id'] == file_id, result.text
    capabilities = client.get('/api/v1/files/parser-capabilities', headers=headers).json()
    caps = {item['capability_id']: item for item in capabilities}
    assert not caps['pdf_vision']['available'] and caps['pdf_ocr_fallback']['available']
    assert caps['image_ocr']['parser_name'] == 'tesseract_ocr'
    with SessionLocal() as db:
        assert db.scalar(select(UsageEvent).where(UsageEvent.workspace_id == workspace, UsageEvent.feature == 'document_vision')) is None


def test_configuring_and_removing_model_reselects_reader_and_active_revision(offline_ocr, client, register_user, auth_headers, monkeypatch):
    from app.core.database import SessionLocal
    from app.domain.models import FileRecord
    token, workspace, _, _ = register_user('ocr_to_vision')
    headers = auth_headers(token, workspace)
    file_id, job_id = upload_and_parse(client, headers, scanned_pdf())
    execute_queue()
    first = completed_job(client, headers, job_id)
    model, calls = configure_model(workspace, monkeypatch)
    job_id = reparse(client, headers, file_id)
    execute_queue()
    second = completed_job(client, headers, job_id)
    assert first['document_revision_id'] != second['document_revision_id'] and len(calls) == 1
    model.available = False
    job_id = reparse(client, headers, file_id)
    execute_queue()
    third = completed_job(client, headers, job_id)
    assert third['document_revision_id'] not in {first['document_revision_id'], second['document_revision_id']}
    assert len(calls) == 1
    revisions = client.get(f'/api/v1/files/{file_id}/document-revisions', headers=headers).json()
    assert len(revisions) == 3
    assert [item['artifact_manifest']['visual_reader']['mode'] for item in revisions] == ['ocr_fallback', 'multimodal', 'ocr_fallback']
    with SessionLocal() as db:
        assert db.get(FileRecord, file_id).active_revision_id == third['document_revision_id']
