from datetime import timedelta
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.api.deps import get_db, get_settings, workspace_context
from app.api.routers import im
from app.core.config import Settings
from app.core.database import Base
from app.core.errors import AppError
from app.domain.im_models import FeishuUserOAuthToken
from app.domain.models import utc_now
from app.services import feishu_oauth as oauth


CALLBACK_PATH = "/api/v1/im/feishu/oauth/callback"
PUBLIC_CALLBACK = f"https://learn.example.test{CALLBACK_PATH}"


@pytest.fixture
def settings(monkeypatch):
    monkeypatch.setenv("LEARNGRAPH_FEISHU_APP_ID", "cli_test")
    monkeypatch.setenv("LEARNGRAPH_FEISHU_APP_SECRET", "mock-secret")
    return Settings(feishu_oauth_redirect_uri="", feishu_oauth_scopes="")


@pytest.fixture
def db():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine, tables=[FeishuUserOAuthToken.__table__])
    with Session(engine) as session:
        yield session
    engine.dispose()


def test_setup_and_start_agree_on_public_redirect_and_configured_scopes(monkeypatch, settings):
    app = FastAPI()
    app.include_router(im.router, prefix="/api/v1")
    app.dependency_overrides[get_db] = lambda: None
    app.dependency_overrides[workspace_context] = lambda: SimpleNamespace(
        workspace_id="ws", principal=SimpleNamespace(user_id="user"),
        workspace=SimpleNamespace(workspace_kind="personal", owner_user_id="user"),
    )
    app.dependency_overrides[get_settings] = lambda: settings
    monkeypatch.setattr(oauth, "feishu_config_for_user", lambda *a, **k: None)
    with TestClient(app, base_url="http://learngraph:8000") as client:
        settings.feishu_oauth_redirect_uri = PUBLIC_CALLBACK
        settings.feishu_oauth_scopes = " offline_access   docx:document:readonly offline_access "
        setup = client.get("/api/v1/im/feishu/oauth/setup").json()
        started = client.post("/api/v1/im/feishu/oauth/start", json={}).json()
        params = parse_qs(urlsplit(started["authorize_url"]).query)
        assert setup["redirect_uri"] == started["redirect_uri"] == params["redirect_uri"][0] == PUBLIC_CALLBACK
        assert setup["developer_url"] == "https://open.feishu.cn/app/cli_test/safe"
        assert params["scope"] == ["offline_access docx:document:readonly"]
        denied = client.get(CALLBACK_PATH, params={"error": "access_denied", "state": params["state"][0]})
        assert denied.status_code == 400 and "授权未完成" in denied.text
        replay = client.get(CALLBACK_PATH, params={"code": "mock-code", "state": params["state"][0]})
        assert replay.status_code == 400 and "过期或无效" in replay.text

    settings.feishu_oauth_redirect_uri = ""
    settings.feishu_oauth_scopes = ""
    with TestClient(app, base_url="http://localhost:5188") as client:
        started = client.post("/api/v1/im/feishu/oauth/start", json={}).json()
        assert started["redirect_uri"] == f"http://localhost:5188{CALLBACK_PATH}"
        assert "scope" not in parse_qs(urlsplit(started["authorize_url"]).query)


def test_oauth_v3_exchange_rotates_credentials_and_preserves_account(db, settings, monkeypatch):
    monkeypatch.setattr(oauth, "feishu_config_for_user", lambda *a, **k: None)
    real_client = httpx.Client
    calls = []

    def respond(request):
        if request.url.path.endswith("/user_info"):
            return httpx.Response(200, json={"data": {"name": "测试用户", "open_id": "ou_mock"}})
        assert str(request.url) == "https://accounts.feishu.cn/oauth/v3/token"
        form = parse_qs(request.content.decode())
        calls.append(form["grant_type"][0])
        assert form["client_id"] == ["cli_test"] and form["client_secret"] == ["mock-secret"]
        if form["grant_type"] == ["authorization_code"]:
            assert form["redirect_uri"] == [PUBLIC_CALLBACK]
            return httpx.Response(200, json={"code": 0, "access_token": "first-access", "refresh_token": "first-refresh",
                                             "expires_in": 60, "refresh_token_expires_in": 86400, "scope": "offline_access"})
        assert form["refresh_token"] == ["first-refresh"]
        return httpx.Response(200, json={"code": 0, "access_token": "second-access", "refresh_token": "second-refresh",
                                         "expires_in": 7200, "refresh_token_expires_in": 86400})

    monkeypatch.setattr(oauth.httpx, "Client", lambda **kwargs: real_client(transport=httpx.MockTransport(respond), **kwargs))
    scope = {"workspace_id": "ws", "user_id": "user"}
    start = oauth.build_authorize_url(db, settings, redirect_uri=PUBLIC_CALLBACK, **scope)
    row = oauth.exchange_code_for_token(db, settings, code="mock-code", state=start["state"])
    first_refresh = row.refresh_token_ciphertext
    assert oauth.get_valid_user_access_token(db, settings, **scope) == ("second-access", "feishu")
    assert calls == ["authorization_code", "refresh_token"]
    assert row.refresh_token_ciphertext != first_refresh
    assert row.name == "测试用户" and row.open_id == "ou_mock"
    row.expires_at = row.refresh_expires_at = utc_now() - timedelta(seconds=1)
    assert oauth.get_feishu_oauth_status(db, **scope)["expired"]
    with pytest.raises(AppError, match="已过期"):
        oauth.get_valid_user_access_token(db, settings, **scope)
    assert calls == ["authorization_code", "refresh_token"]
