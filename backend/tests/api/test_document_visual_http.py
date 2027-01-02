"""Generated PDF + multimodal provider double exercise durable ingestion and billing."""
from __future__ import annotations

import base64
import io
import json
from types import SimpleNamespace
from uuid import uuid4

import pymupdf
from PIL import Image
from sqlalchemy import select, update


def scanned_pdf(*, native=""):
    with pymupdf.open() as source:
        page = source.new_page(width=460, height=150)
        page.insert_text((20, 75), "Searchable scanned evidence", fontsize=24)
        scan = page.get_pixmap(dpi=150).tobytes("png")
    with pymupdf.open() as doc:
        doc.new_page(width=500, height=350)
        page = doc.new_page(width=500, height=350)
        if native:
            page.insert_text((20, 35), native, fontsize=18)
        page.insert_image(pymupdf.Rect(20, 65, 480, 215), stream=scan)
        return doc.tobytes()


def configure_model(workspace, monkeypatch):
    from app.core.database import SessionLocal
    from app.domain.models import ProviderConfig
    from app.providers.ports.model import ProviderStreamEvent
    from app.services import document_vision
    with SessionLocal() as db:
        row = ProviderConfig(id=str(uuid4()), workspace_id=workspace, display_name="Document multimodal fixture",
            provider_type="openai_compatible_vision", base_url="http://document-vision.invalid/v1",
            enabled=True, remote_capability=True, capabilities={"default_vision_model_id": "multimodal-fixture"})
        db.add(row)
        db.commit()
        provider_id = row.id
    calls = []
    class Model:
        available = True
        supports_image_input = True
        image_input_mode = "native"
        remote_capability = True
        model_id = "multimodal-fixture"
        context_window_tokens = 128000
        max_output_tokens = 8192
        last_usage = {}
        last_request_id = "fixture-request"
        callback = None
        complete = True
        def stream_chat(self, messages):
            calls.append(messages)
            if self.callback:
                self.callback()
            self.last_usage = {"input_tokens": 100, "output_tokens": 30}
            native = json.loads(messages[1].content)["native_text"]
            text = native + "\nSearchable scanned evidence"
            yield ProviderStreamEvent("text_delta", content=json.dumps({"text": text, "complete": self.complete}))
            yield ProviderStreamEvent("completed", finish_reason="stop")
    model = Model()
    model.provider_id = provider_id
    monkeypatch.setattr(document_vision, "multimodal_provider_for_workspace", lambda *_args: model)
    return model, calls


def upload_and_parse(client, headers, payload):
    uploaded = client.post("/api/v1/files", headers=headers, files={"file": ("scanned.pdf", payload, "application/pdf")})
    assert uploaded.status_code == 201, uploaded.text
    file_id = uploaded.json()["id"]
    return file_id, reparse(client, headers, file_id)


def reparse(client, headers, file_id):
    requested = client.post(f"/api/v1/files/{file_id}/parse", headers=headers)
    assert requested.status_code == 202, requested.text
    return requested.json()["id"]


def execute_queue():
    from app.services.durable_queue import run_one_durable_job
    while run_one_durable_job("visual-document-regression", kind="document.parse_index"):
        pass


def completed_job(client, headers, job_id):
    response = client.get(f"/api/v1/document-jobs/{job_id}", headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "completed", response.text
    return response.json()


def test_multimodal_pages_reach_durable_index_search_usage_and_provenance(client, register_user, auth_headers, monkeypatch):
    from app.core.database import SessionLocal
    from app.domain.models import DocumentJob, UsageEvent
    token, workspace, _, _ = register_user("visual_scan")
    headers = auth_headers(token, workspace)
    model, calls = configure_model(workspace, monkeypatch)
    payload = scanned_pdf(native="Exact original heading 1.2345")
    file_id, job_id = upload_and_parse(client, headers, payload)
    # A second connection must be able to write while the provider is called.
    def concurrent_write():
        with SessionLocal() as writer:
            writer.execute(update(DocumentJob).where(DocumentJob.id == job_id).values(progress=21))
            writer.commit()
    model.callback = concurrent_write
    execute_queue()
    completed_job(client, headers, job_id)
    assert len(calls) == 1
    message = calls[0][1]
    assert json.loads(message.content)["locator"] == "page:2"
    assert json.loads(message.content)["native_text"] == "Exact original heading 1.2345"
    image = message.content_parts[0]
    assert image["type"] == "input_image" and image["detail"] == "high"
    with Image.open(io.BytesIO(base64.b64decode(image["image_url"].split(",", 1)[1]))) as rendered:
        assert rendered.format == "PNG" and rendered.width > 1000
    chunks = client.get(f"/api/v1/files/{file_id}/chunks", headers=headers).json()
    assert chunks[0]["locator"] == "page:2"
    assert chunks[0]["content"].count("Exact original heading 1.2345") == 1
    assert "Searchable scanned evidence" in chunks[0]["content"]
    result = client.post("/api/v1/document-query/preview", headers=headers, json={"file_ids": [file_id], "query": "Searchable scanned evidence"})
    assert result.status_code == 200 and result.json()["hits"][0]["file_id"] == file_id, result.text
    revision = client.get(f"/api/v1/files/{file_id}/document-revisions", headers=headers).json()[0]
    assert revision["quality_report"]["text_complete"] is True
    assert revision["artifact_manifest"]["vision_pages"] == [2]
    assert revision["artifact_manifest"]["visual_reader"]["provider_id"] == model.provider_id
    assert revision["artifact_manifest"]["visual_reader"]["model_id"] == model.model_id
    assert client.get(f"/api/v1/files/{file_id}/content", headers=headers).content == payload
    with SessionLocal() as db:
        events = db.scalars(select(UsageEvent).where(UsageEvent.workspace_id == workspace, UsageEvent.feature == "document_vision")).all()
        assert len(events) == 1 and events[0].input_tokens == 100 and events[0].output_tokens == 30
    caps = client.get("/api/v1/files/parser-capabilities", headers=headers).json()
    assert next(c for c in caps if c["capability_id"] == "pdf_vision")["available"] is True


def test_model_switch_and_legacy_parse_cache_trigger_reparse(client, register_user, auth_headers, monkeypatch):
    from app.core.database import SessionLocal
    from app.domain.models import DocumentRevision
    from app.services.document_learning import CHUNKER_VERSION, _hash
    token, workspace, _, _ = register_user("visual_cache")
    headers = auth_headers(token, workspace)
    model, calls = configure_model(workspace, monkeypatch)
    file_id, job_id = upload_and_parse(client, headers, scanned_pdf())
    execute_queue()
    completed_job(client, headers, job_id)
    job_id = reparse(client, headers, file_id)
    execute_queue()
    completed_job(client, headers, job_id)
    assert len(calls) == 1
    revision = client.get(f"/api/v1/files/{file_id}/document-revisions", headers=headers).json()[0]
    with SessionLocal() as db:
        db.get(DocumentRevision, revision["id"]).config_hash = _hash(CHUNKER_VERSION)
        db.commit()
    job_id = reparse(client, headers, file_id)
    execute_queue()
    completed_job(client, headers, job_id)
    assert len(calls) == 2
    model.model_id = "another-multimodal-model"
    job_id = reparse(client, headers, file_id)
    execute_queue()
    completed_job(client, headers, job_id)
    revisions = client.get(f"/api/v1/files/{file_id}/document-revisions", headers=headers).json()
    assert len(calls) == 3 and len(revisions) == 3
    assert revisions[0]["artifact_manifest"]["visual_reader"]["model_id"] == model.model_id


def test_missing_multimodal_model_has_actionable_failure(client, register_user, auth_headers, monkeypatch):
    from app.core.config import get_settings
    monkeypatch.setattr(get_settings(), "document_ocr_fallback_enabled", False)
    from app.services import document_vision
    monkeypatch.setattr(document_vision, "multimodal_provider_for_workspace", lambda *_args: SimpleNamespace(available=False))
    token, workspace, _, _ = register_user("visual_missing")
    headers = auth_headers(token, workspace)
    file_id, job_id = upload_and_parse(client, headers, scanned_pdf())
    execute_queue()
    job = client.get(f"/api/v1/document-jobs/{job_id}", headers=headers).json()
    assert job["status"] == "failed" and job["error_code"] == "file_parse_capability_unavailable"
    assert "多模态" in job["error_message"]
    assert client.get(f"/api/v1/files/{file_id}", headers=headers).json()["parse_status"] == "processor_required"


def test_partial_native_result_can_be_reparsed_after_model_is_configured(client, register_user, auth_headers, monkeypatch):
    from app.core.config import get_settings
    monkeypatch.setattr(get_settings(), "document_ocr_fallback_enabled", False)
    from app.services import document_vision
    monkeypatch.setattr(document_vision, "multimodal_provider_for_workspace", lambda *_args: SimpleNamespace(available=False))
    token, workspace, _, _ = register_user("visual_partial")
    headers = auth_headers(token, workspace)
    file_id, job_id = upload_and_parse(client, headers, scanned_pdf(native="Keep original"))
    execute_queue()
    completed_job(client, headers, job_id)
    old = client.get(f"/api/v1/files/{file_id}/document-revisions", headers=headers).json()[0]
    assert old["quality_report"]["text_complete"] is False and old["quality_report"]["warnings"]
    configure_model(workspace, monkeypatch)
    job_id = reparse(client, headers, file_id)
    execute_queue()
    completed_job(client, headers, job_id)
    revisions = client.get(f"/api/v1/files/{file_id}/document-revisions", headers=headers).json()
    assert len(revisions) == 2 and revisions[0]["quality_report"]["text_complete"] is True


def test_cancel_during_model_reading_does_not_activate_partial_chunks(client, register_user, auth_headers, monkeypatch):
    from app.core.database import SessionLocal
    from app.domain.models import DocumentJob
    token, workspace, _, _ = register_user("visual_cancel")
    headers = auth_headers(token, workspace)
    model, calls = configure_model(workspace, monkeypatch)
    file_id, job_id = upload_and_parse(client, headers, scanned_pdf())
    def cancel():
        with SessionLocal() as db:
            db.execute(update(DocumentJob).where(DocumentJob.id == job_id).values(status="cancelled"))
            db.commit()
    model.callback = cancel
    execute_queue()
    job = client.get(f"/api/v1/document-jobs/{job_id}", headers=headers).json()
    assert job["status"] == "cancelled" and len(calls) == 1
    assert client.get(f"/api/v1/files/{file_id}/chunks", headers=headers).json() == []


def test_incomplete_page_without_ocr_is_not_indexed(client, register_user, auth_headers, monkeypatch):
    from app.services.document_ocr import TesseractFallback
    monkeypatch.setattr(TesseractFallback, 'available', property(lambda self: False))
    token, workspace, _, _ = register_user("visual_unreadable")
    headers = auth_headers(token, workspace)
    model, _calls = configure_model(workspace, monkeypatch)
    model.complete = False
    file_id, job_id = upload_and_parse(client, headers, scanned_pdf())
    execute_queue()
    job = client.get(f"/api/v1/document-jobs/{job_id}", headers=headers).json()
    assert job["status"] == "failed" and job["error_code"] == "document_parse_failed"
    assert client.get(f"/api/v1/files/{file_id}/chunks", headers=headers).json() == []
