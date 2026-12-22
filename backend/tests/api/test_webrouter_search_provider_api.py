"""Keyless search lifecycle and compatibility with existing search routes."""

import pytest

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.domain.models import utc_now
from app.domain.schemas.search import SearchResult
from app.providers.factory import search_provider_for_workspace
from app.providers.remote.search import (
    SearchProviderTimeout,
    SearXNGSearchProvider,
    UnavailableSearchProvider,
    WebRouterSearchProvider,
)


def test_webrouter_provider_is_created_keyless_and_selected(client, register_user, auth_headers):
    token, workspace, *_ = register_user("webrouter")
    with SessionLocal() as db:
        before = search_provider_for_workspace(db, workspace, get_settings(), route="auto")
    assert not isinstance(before, WebRouterSearchProvider)

    response = client.post(
        "/api/v1/providers",
        headers=auth_headers(token, workspace),
        json={"display_name": "WebRouter", "provider_type": "webrouter"},
    )
    assert response.status_code == 201, response.text
    created = response.json()
    assert created["enabled"] is True and created["remote_capability"] is True

    with SessionLocal() as db:
        provider = search_provider_for_workspace(db, workspace, get_settings(), route="auto")
    assert isinstance(provider, WebRouterSearchProvider)
    assert provider.provider_id == created["id"]


def test_search_endpoint_uses_webrouter_with_existing_billing_path(
    client, register_user, auth_headers, monkeypatch,
):
    token, workspace, *_ = register_user("wr-search")
    headers = auth_headers(token, workspace)
    created = client.post(
        "/api/v1/providers", headers=headers,
        json={"display_name": "WebRouter", "provider_type": "webrouter"},
    ).json()
    calls = []

    def search(adapter, query, max_results, *, allowed_domains):
        calls.append((adapter.provider_id, query, max_results, allowed_domains))
        return [SearchResult(
            title="Python documentation", url="https://docs.python.org/3/",
            snippet="Official documentation", source_type="webrouter_web_search",
            fetched_at=utc_now(),
        )]

    monkeypatch.setattr(WebRouterSearchProvider, "search", search)
    response = client.post(
        "/api/v1/search", headers=headers,
        json={"query": "Python documentation", "max_results": 3},
    )
    assert response.status_code == 200, response.text
    assert response.json()["provider_id"] == created["id"]
    assert response.json()["results"][0]["source_type"] == "webrouter_web_search"
    assert calls == [(created["id"], "Python documentation", 3, None)]


def test_webrouter_can_be_disabled_and_enabled_without_credentials(client, register_user, auth_headers):
    token, workspace, *_ = register_user("wr-toggle")
    headers = auth_headers(token, workspace)
    created = client.post(
        "/api/v1/providers", headers=headers,
        json={"display_name": "WebRouter", "provider_type": "webrouter"},
    ).json()
    path = f"/api/v1/providers/{created['id']}"

    disabled = client.patch(path, headers=headers, json={"enabled": False})
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["enabled"] is False

    enabled = client.patch(path, headers=headers, json={"enabled": True})
    assert enabled.status_code == 200, enabled.text
    assert enabled.json()["enabled"] is True
    assert enabled.json()["remote_capability"] is True
    with SessionLocal() as db:
        provider = search_provider_for_workspace(db, workspace, get_settings(), route="auto")
    assert isinstance(provider, WebRouterSearchProvider)


@pytest.mark.parametrize("endpoint", ["probe", "connectivity"])
def test_webrouter_probe_uses_keyless_adapter(
    client, register_user, auth_headers, monkeypatch, endpoint,
):
    token, workspace, *_ = register_user("wr-probe")
    headers = auth_headers(token, workspace)
    created = client.post(
        "/api/v1/providers", headers=headers,
        json={"display_name": "WebRouter", "provider_type": "webrouter"},
    ).json()
    calls = []

    def probe(adapter):
        calls.append(adapter.provider_id)
        return {"capability": "search", "provider_type": "webrouter", "result_count": 1}

    monkeypatch.setattr(WebRouterSearchProvider, "probe", probe)
    response = client.post(
        f"/api/v1/providers/{created['id']}/{endpoint}", headers=headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "healthy"
    assert calls == [created["id"]]


def test_webrouter_probe_timeout_returns_gateway_timeout(
    client, register_user, auth_headers, monkeypatch,
):
    token, workspace, *_ = register_user("wr-timeout")
    headers = auth_headers(token, workspace)
    created = client.post(
        "/api/v1/providers", headers=headers,
        json={"display_name": "WebRouter", "provider_type": "webrouter"},
    ).json()

    def probe(adapter):
        raise SearchProviderTimeout("Search provider timed out")

    monkeypatch.setattr(WebRouterSearchProvider, "probe", probe)
    response = client.post(
        f"/api/v1/providers/{created['id']}/probe", headers=headers,
    )
    assert response.status_code == 504, response.text


def test_adding_webrouter_preserves_existing_local_auto_search(client, register_user, auth_headers):
    token, workspace, *_ = register_user("wr-local")
    headers = auth_headers(token, workspace)
    local = client.post(
        "/api/v1/providers", headers=headers,
        json={
            "display_name": "Existing SearXNG", "provider_type": "searxng",
            "base_url": "https://search.example.com",
        },
    ).json()
    response = client.patch(
        f"/api/v1/providers/{local['id']}", headers=headers, json={"enabled": True},
    )
    assert response.status_code == 200, response.text
    with SessionLocal() as db:
        before = search_provider_for_workspace(db, workspace, get_settings(), route="auto")
    assert isinstance(before, SearXNGSearchProvider)

    webrouter = client.post(
        "/api/v1/providers", headers=headers,
        json={"display_name": "WebRouter", "provider_type": "webrouter"},
    ).json()
    with SessionLocal() as db:
        after = search_provider_for_workspace(db, workspace, get_settings(), route="auto")
    assert isinstance(after, SearXNGSearchProvider)
    assert after.provider_id == local["id"]

    response = client.put(
        "/api/v1/settings/models.functional_defaults", headers=headers,
        json={"value": {"search": {"provider_id": webrouter["id"], "model_id": "web_search"}}},
    )
    assert response.status_code == 200, response.text
    with SessionLocal() as db:
        selected = search_provider_for_workspace(db, workspace, get_settings(), route="auto")
    assert isinstance(selected, WebRouterSearchProvider)
    assert selected.provider_id == webrouter["id"]


def test_webrouter_does_not_bypass_existing_mixed_boundary_guard(client, register_user, auth_headers):
    token, workspace, *_ = register_user("wr-boundary")
    headers = auth_headers(token, workspace)
    for provider_type in ("searxng", "tavily"):
        created = client.post(
            "/api/v1/providers", headers=headers,
            json={
                "display_name": provider_type, "provider_type": provider_type,
                "base_url": "https://search.example.com",
                **({"api_key": "test-search-key"} if provider_type == "tavily" else {}),
            },
        ).json()
        response = client.patch(
            f"/api/v1/providers/{created['id']}", headers=headers, json={"enabled": True},
        )
        assert response.status_code == 200, response.text
    client.post(
        "/api/v1/providers", headers=headers,
        json={"display_name": "WebRouter", "provider_type": "webrouter"},
    )

    with SessionLocal() as db:
        provider = search_provider_for_workspace(db, workspace, get_settings(), route="auto")
    assert isinstance(provider, UnavailableSearchProvider)
    assert provider.provider_id == "route_unconfigured"
