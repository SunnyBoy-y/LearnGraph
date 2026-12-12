from datetime import timedelta

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings, get_settings
from app.core.database import get_db
from app.domain.models import utc_now
from app.preview import preview_app


def test_expiring_chinese_file_share_downloads_on_preview_origin(client, register_user, auth_headers, monkeypatch):
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    content = b"native-file-share-fallback"
    uploaded = client.post("/api/v1/files", headers=headers,
                           files={"file": ("微信报告.txt", content, "text/plain")})
    assert uploaded.status_code == 201
    artifact = client.post("/api/v1/artifacts", headers=headers, json={"name": "微信兜底"})
    version = client.post(f"/api/v1/artifacts/{artifact.json()['id']}/versions", headers=headers,
                          json={"file_id": uploaded.json()["id"]})
    shared = client.post(f"/api/v1/artifacts/versions/{version.json()['id']}/share-tokens", headers=headers,
                         json={"expires_at": (utc_now() + timedelta(hours=24)).isoformat(), "max_downloads": 1})
    assert shared.status_code == 201, shared.text
    raw_token = shared.json()["token"]
    monkeypatch.setattr(preview_app, "dependency_overrides", dict(client.app.dependency_overrides))
    preview = TestClient(preview_app)
    response = preview.get(f"/api/v1/artifact-share/{raw_token}")
    assert response.status_code == 200, response.text
    assert response.content == content
    assert "filename*=UTF-8''" in response.headers["content-disposition"]
    assert response.headers["x-content-type-options"] == "nosniff"
    assert preview.get(f"/api/v1/artifact-share/{raw_token}").status_code == 404


@pytest.mark.parametrize("status", [200, 404])
def test_read_only_preview_streams_share_through_main_api(monkeypatch, status):
    monkeypatch.setattr(preview_app, "dependency_overrides", {
        get_db: lambda: None,
        get_settings: lambda: Settings(sqlite_read_only=True),
    })
    preview = TestClient(preview_app)
    original_client = httpx.Client
    requests = []

    def handle(request):
        requests.append(request)
        return httpx.Response(status, headers={"content-type": "application/octet-stream",
                                              "cache-control": "private, no-store"},
                              stream=httpx.ByteStream(b"file" if status == 200 else b"missing"))

    def client_factory(**kwargs):
        assert kwargs["trust_env"] is False
        return original_client(transport=httpx.MockTransport(handle), **kwargs)

    monkeypatch.setattr("app.preview.httpx.Client", client_factory)
    response = preview.get("/api/v1/artifact-share/test-token", headers={"Authorization": "Bearer unrelated-session"})
    assert response.status_code == status
    assert response.content == (b"file" if status == 200 else b"missing")
    assert str(requests[0].url) == "http://127.0.0.1:8000/api/v1/artifact-share/test-token"
    assert "authorization" not in requests[0].headers
