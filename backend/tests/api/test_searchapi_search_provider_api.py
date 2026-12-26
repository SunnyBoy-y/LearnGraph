"""SearchApi lifecycle: opt-in, encrypted key, probe and existing search routes."""

import httpx
import pytest
from sqlalchemy import func, select

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.domain.models import UsageEvent, utc_now
from app.domain.schemas.search import SearchResult
from app.providers.factory import search_provider_for_workspace
from app.providers.remote.search import (
    CloudSearchProvider,
    SearchProviderTimeout,
    UnavailableSearchProvider,
)

KEY = "test-search-key"


def _create(client, headers, provider_type="searchapi", *, enabled=True, **extra):
    # A literal public IP keeps the bridge URL check offline.
    response = client.post(
        "/api/v1/providers", headers=headers,
        json={"display_name": provider_type, "provider_type": provider_type,
              "base_url": "https://1.1.1.1", **extra},
    )
    assert response.status_code == 201, response.text
    created = response.json()
    if enabled:
        response = client.patch(
            f"/api/v1/providers/{created['id']}", headers=headers, json={"enabled": True},
        )
        assert response.status_code == 200, response.text
    return created


def _route(workspace, route="auto"):
    with SessionLocal() as db:
        return search_provider_for_workspace(db, workspace, get_settings(), route=route)


def _mock_transport(monkeypatch, handler):
    original = httpx.Client

    def build(**kwargs):
        return original(**{**kwargs, "transport": httpx.MockTransport(handler)})

    monkeypatch.setattr("app.providers.remote.search.httpx.Client", build)


def test_searchapi_is_listed_and_unused_until_enabled(client, register_user, auth_headers):
    token, workspace, *_ = register_user("sa-optin")
    headers = auth_headers(token, workspace)
    catalog = client.get("/api/v1/providers/catalog", headers=headers)
    assert catalog.status_code == 200, catalog.text
    assert "searchapi" in {item["provider_type"] for item in catalog.json()}

    created = _create(client, headers, enabled=False, api_key=KEY)
    assert created["enabled"] is False
    assert KEY not in str(created)
    assert not isinstance(_route(workspace), CloudSearchProvider)

    response = client.patch(
        f"/api/v1/providers/{created['id']}", headers=headers, json={"enabled": True},
    )
    assert response.status_code == 200, response.text
    provider = _route(workspace)
    assert isinstance(provider, CloudSearchProvider)
    assert (provider.provider_id, provider.provider_type) == (created["id"], "searchapi")


def test_searchapi_cannot_be_enabled_without_a_key(client, register_user, auth_headers):
    token, workspace, *_ = register_user("sa-nokey")
    headers = auth_headers(token, workspace)
    created = _create(client, headers, enabled=False)

    response = client.patch(
        f"/api/v1/providers/{created['id']}", headers=headers, json={"enabled": True},
    )

    assert response.status_code == 409, response.text


def test_search_endpoint_uses_searchapi(client, register_user, auth_headers, monkeypatch):
    token, workspace, *_ = register_user("sa-search")
    headers = auth_headers(token, workspace)
    created = _create(client, headers, api_key=KEY)
    calls = []

    def search(adapter, query, max_results, *, allowed_domains):
        calls.append((adapter.provider_type, query, max_results, allowed_domains))
        return [SearchResult(
            title="Docs (docs.python.org)", url="https://www.google.com/goto?url=A",
            snippet="Official documentation", source_type="searchapi_web_search",
            fetched_at=utc_now(), site="docs.python.org",
        )]

    monkeypatch.setattr(CloudSearchProvider, "search", search)
    response = client.post(
        "/api/v1/search", headers=headers,
        json={"query": "Python documentation", "max_results": 3},
    )

    assert response.status_code == 200, response.text
    assert response.json()["provider_id"] == created["id"]
    result = response.json()["results"][0]
    assert result["title"] == "Docs (docs.python.org)"
    assert "site" not in result
    assert calls == [("searchapi", "Python documentation", 3, None)]


def test_probe_sends_the_stored_key(client, register_user, auth_headers, monkeypatch):
    token, workspace, *_ = register_user("sa-probe")
    headers = auth_headers(token, workspace)
    created = _create(client, headers, api_key=KEY)
    seen = []

    def respond(request):
        seen.append((request.url.path, request.headers["authorization"]))
        return httpx.Response(200, json={"search_metadata": {"status": "Success"}})

    _mock_transport(monkeypatch, respond)
    response = client.post(f"/api/v1/providers/{created['id']}/probe", headers=headers)

    assert response.status_code == 200, response.text
    assert response.json()["status"] == "healthy"
    assert seen == [("/api/v1/search", f"Bearer {KEY}")]


def test_probe_with_a_rejected_key_hides_key_and_payload(
    client, register_user, auth_headers, monkeypatch,
):
    token, workspace, *_ = register_user("sa-reject")
    headers = auth_headers(token, workspace)
    created = _create(client, headers, api_key=KEY)
    _mock_transport(
        monkeypatch, lambda request: httpx.Response(401, json={"error": f"upstream-detail {KEY}"}),
    )

    response = client.post(f"/api/v1/providers/{created['id']}/probe", headers=headers)

    assert response.status_code == 502, response.text
    assert "HTTP 401" in response.text
    assert KEY not in response.text and "upstream-detail" not in response.text


def test_probe_timeout_returns_gateway_timeout(client, register_user, auth_headers, monkeypatch):
    token, workspace, *_ = register_user("sa-timeout")
    headers = auth_headers(token, workspace)
    created = _create(client, headers, api_key=KEY)

    def probe(adapter):
        raise SearchProviderTimeout("Search provider timed out")

    monkeypatch.setattr(CloudSearchProvider, "probe", probe)
    response = client.post(f"/api/v1/providers/{created['id']}/probe", headers=headers)

    assert response.status_code == 504, response.text


def test_malformed_key_is_reported_without_echoing_it(client, register_user, auth_headers):
    token, workspace, *_ = register_user("sa-badkey")
    headers = auth_headers(token, workspace)
    created = _create(client, headers, api_key="two words")

    response = client.post(f"/api/v1/providers/{created['id']}/probe", headers=headers)
    assert response.status_code == 409, response.text
    assert "two words" not in response.text

    provider = _route(workspace)
    assert isinstance(provider, UnavailableSearchProvider)
    assert "two words" not in provider.reason


@pytest.mark.parametrize("sibling", ["tavily", "searchapi"])
def test_searchapi_follows_the_routing_rules_of_other_keyed_providers(
    client, register_user, auth_headers, sibling,
):
    token, workspace, *_ = register_user(f"sa-route-{sibling}")
    headers = auth_headers(token, workspace)
    local = _create(client, headers, "searxng")
    keyed = _create(client, headers, sibling, api_key=KEY)

    # Mixed local/cloud Auto search still needs an explicit choice.
    mixed = _route(workspace)
    assert isinstance(mixed, UnavailableSearchProvider)
    assert mixed.provider_id == "route_unconfigured"
    assert _route(workspace, "local").provider_id == local["id"]
    assert _route(workspace, "external").provider_id == keyed["id"]

    response = client.put(
        "/api/v1/settings/models.functional_defaults", headers=headers,
        json={"value": {"search": {"provider_id": keyed["id"], "model_id": "web_search"}}},
    )
    assert response.status_code == 200, response.text
    assert _route(workspace).provider_id == keyed["id"]


def test_overlong_searchapi_query_returns_422_without_http_or_usage(
    client, register_user, auth_headers, monkeypatch,
):
    token, workspace, *_ = register_user("sa-long")
    headers = auth_headers(token, workspace)
    created = _create(client, headers, api_key=KEY)
    _mock_transport(monkeypatch, lambda _: pytest.fail("invalid query reached upstream"))

    response = client.post("/api/v1/search", headers=headers, json={"query": "中" * 1000})

    assert response.status_code == 422, response.text
    assert response.json()["error"]["code"] == "search_query_too_long"
    assert "shorten" in response.json()["error"]["message"]
    assert KEY not in response.text and "中" * 20 not in response.text
    with SessionLocal() as db:
        assert db.scalar(select(func.count()).select_from(UsageEvent).where(
            UsageEvent.provider_id == created["id"])) == 0


def test_upstream_414_has_an_actionable_input_error(client, register_user, auth_headers, monkeypatch):
    token, workspace, *_ = register_user("sa-414")
    headers = auth_headers(token, workspace)
    _create(client, headers, api_key=KEY)
    _mock_transport(monkeypatch, lambda _: httpx.Response(414, text=f"upstream-detail {KEY}"))

    response = client.post("/api/v1/search", headers=headers, json={"query": "ordinary query"})

    assert response.status_code == 422, response.text
    assert response.json()["error"]["code"] == "search_query_too_long"
    assert KEY not in response.text and "upstream-detail" not in response.text


def test_search_endpoint_resolves_and_filters_real_adapter_results(
    client, register_user, auth_headers, monkeypatch,
):
    token, workspace, *_ = register_user("sa-resolve")
    headers = auth_headers(token, workspace)
    _create(client, headers, api_key=KEY)
    calls = []
    def respond(request):
        calls.append(request)
        if request.method == "GET":
            return httpx.Response(200, json={"organic_results": [
                {"title": "Docs", "link": "https://www.google.com/goto?url=opaque", "link_token": "token-A"}]})
        return httpx.Response(200, json={"results": [{"id": "0", "link": "https://docs.python.org/3/"}]})
    _mock_transport(monkeypatch, respond)

    response = client.post("/api/v1/search", headers=headers,
        json={"query": "python docs", "allowed_domains": ["python.org"]})

    assert response.status_code == 200, response.text
    assert [row["url"] for row in response.json()["results"]] == ["https://docs.python.org/3/"]
    assert len(calls) == 2
