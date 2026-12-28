"""Workspace search through Context.dev, with only the outbound HTTP boundary stubbed."""

import json

import httpx
import pytest
from sqlalchemy import select

from app.core.database import SessionLocal
from app.domain.models import UsageEvent


@pytest.fixture
def context_provider(client, register_user, auth_headers, monkeypatch):
    token, workspace, *_ = register_user("ctx")
    headers = auth_headers(token, workspace)
    catalog = client.get("/api/v1/providers/catalog", headers=headers).json()
    spec = next(item for item in catalog if item["provider_type"] == "context_dev")
    monkeypatch.setattr("app.providers.remote.fetch._resolve_public_host", lambda host: host)
    response = client.post("/api/v1/providers", headers=headers, json={
        "display_name": "Context.dev", "provider_type": "context_dev",
        "base_url": spec["default_base_url"],
    })
    assert response.status_code == 201 and not response.json()["enabled"]
    path = "/api/v1/providers/" + response.json()["id"]
    assert client.patch(path, headers=headers, json={"enabled": True}).status_code == 409
    saved = client.patch(path, headers=headers, json={"api_key": "test-context-key", "enabled": True})
    assert saved.status_code == 200 and "test-context-key" not in saved.text
    return headers, path


def test_context_search(client, context_provider, monkeypatch):
    headers, path = context_provider
    calls = []

    def respond(self, request):
        calls.append(request)
        return httpx.Response(200, json={"results": [
            {"title": "Invalid", "url": "javascript:void(0)"},
            {"title": "Other", "url": "https://other.example/"},
            {"title": "Docs", "url": "https://docs.python.org/3/", "description": "Index",
             "highlights": ["First passage", None, "Second passage"]},
            {"title": "Python", "url": "https://python.org/", "highlights": [], "description": "Home"},
        ]})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    response = client.post("/api/v1/search", headers=headers, json={
        "query": "asyncio", "max_results": 2, "allowed_domains": ["python.org"],
    })
    assert response.status_code == 200
    (request,) = calls
    assert request.method == "POST" and str(request.url) == "https://api.context.dev/v1/search"
    assert request.headers["authorization"] == "Bearer test-context-key"
    body = json.loads(request.content)
    assert body["query"] == "asyncio" and body["limit"] == 2
    assert body["index"]["id"] == "web" and "highlights" in body["index"]
    assert body["index"]["includeDomains"] == ["python.org"]
    first, second = response.json()["results"]
    assert first["snippet"] == "First passage\nSecond passage"
    assert first["source_type"] == "context_dev_web_search"
    assert second["snippet"] == "Home"

    invalid = client.post("/api/v1/search", headers=headers, json={"query": "x" * 501})
    assert invalid.status_code == 422 and len(calls) == 1
    with SessionLocal() as db:
        events = db.scalars(select(UsageEvent).where(UsageEvent.provider_id == path.split("/")[-1])).all()
        assert len(events) == 1


def test_context_key_stays_on_its_connection(client, context_provider, monkeypatch):
    headers, path = context_provider
    calls = []

    def reject(self, request):
        calls.append(request)
        return httpx.Response(401, text="upstream-detail test-context-key")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", reject)
    changed = client.patch(path, headers=headers, json={"provider_type": "exa", "base_url": "https://api.exa.ai"})
    assert changed.status_code == 409
    probe = client.post(path + "/probe", headers=headers)
    assert probe.status_code == 502 and "HTTP 401" in probe.text
    assert "test-context-key" not in probe.text and "upstream-detail" not in probe.text
    (request,) = calls
    assert request.url.host == "api.context.dev"
    assert request.headers["authorization"] == "Bearer test-context-key"


def test_context_import_does_not_copy_keys(client, context_provider, monkeypatch):
    headers, path = context_provider
    other = client.post("/api/v1/providers", headers=headers, json={
        "display_name": "Exa", "provider_type": "exa", "api_key": "test-exa-key",
        "base_url": "https://api.exa.ai",
    }).json()
    monkeypatch.setattr("app.services.management.ProviderService._decrypt_secret",
                        lambda *_: pytest.fail("cross-provider import decrypted the source key"))
    for source, target in ((path.split("/")[-1], "exa"), (other["id"], "context_dev")):
        item = {"target_provider_type": target}
        response = client.post("/api/v1/providers/import", headers=headers,
                               json={"source_provider_id": source, **item})
        assert response.status_code == 409
        batch = client.post("/api/v1/providers/import-batch", headers=headers,
                            json={"source_provider_id": source, "targets": [item]})
        assert batch.json() == {"created": [], "skipped": [{**item, "reason": "provider_protocol_incompatible"}]}


def test_context_balance_template_cannot_use_search_key(client, context_provider, monkeypatch):
    headers, path = context_provider
    monkeypatch.setattr("app.services.management.ProviderService._optional_secret",
                        lambda *_: pytest.fail("balance template accessed the search key"))
    response = client.post(path + "/balance-query/execute", headers=headers, json={
        "request": {"url": "https://example.org", "headers": {"Authorization": "Bearer {{apiKey}}"}},
    })
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "provider_balance_unsupported"
