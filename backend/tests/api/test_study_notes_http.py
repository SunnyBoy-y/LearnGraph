"""Study notes HTTP export tests."""
from __future__ import annotations

import io
import zipfile

import pytest
from PIL import Image


def test_study_note_export_pdf_and_docx_http(client, register_user, auth_headers):
    pytest.importorskip("fitz")
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)

    img_buf = io.BytesIO()
    Image.new("RGB", (32, 24), "#2563eb").save(img_buf, "PNG")
    upload = client.post(
        "/api/v1/files",
        headers=headers,
        files={"file": ("diagram.png", io.BytesIO(img_buf.getvalue()), "image/png")},
    )
    assert upload.status_code == 201, upload.text
    file_id = upload.json()["id"]

    created = client.post(
        "/api/v1/study-notes",
        headers=headers,
        json={
            "title": "信息技术服务管理期末重点",
            "blocks": [
                {
                    "id": "h1",
                    "type": "heading",
                    "props": {"level": 1},
                    "content": [{"type": "text", "text": "核心概念", "styles": {}}],
                },
                {
                    "id": "p1",
                    "type": "paragraph",
                    "content": [{"type": "text", "text": "导出测试正文", "styles": {}}],
                },
                {
                    "id": "img1",
                    "type": "image",
                    "props": {"url": f"lg-file:{file_id}", "caption": "示意图"},
                },
            ],
        },
    )
    assert created.status_code == 200, created.text
    note_id = created.json()["id"]

    pdf_resp = client.get(f"/api/v1/study-notes/{note_id}/export?format=pdf", headers=headers)
    assert pdf_resp.status_code == 200, pdf_resp.text
    assert pdf_resp.headers["content-type"].startswith("application/pdf")
    assert "attachment;" in pdf_resp.headers["content-disposition"]
    assert pdf_resp.content.startswith(b"%PDF-")

    docx_resp = client.get(f"/api/v1/study-notes/{note_id}/export?format=docx", headers=headers)
    assert docx_resp.status_code == 200, docx_resp.text
    assert docx_resp.headers["content-type"].startswith(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    )
    with zipfile.ZipFile(io.BytesIO(docx_resp.content)) as zf:
        names = set(zf.namelist())
        assert "word/document.xml" in names
        assert any(name.startswith("word/media/image") and name.endswith(".png") for name in names)
