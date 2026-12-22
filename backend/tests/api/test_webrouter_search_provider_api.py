"""A WebRouter search provider is created without a key or URL and is used once added."""

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.providers.factory import search_provider_for_workspace
from app.providers.remote.search import WebRouterSearchProvider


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
