from copy import deepcopy

import pytest

from app.core.database import SessionLocal
from app.core.errors import AppError
from app.domain.models import ProviderConfig
from app.services.management import ProviderService


@pytest.mark.parametrize(
    "provider_type", ["openai_compatible_chat", "codex_chatgpt"]
)
def test_cached_models_never_discovers_or_writes(
    client, register_user, auth_headers, monkeypatch, provider_type,
):
    token, workspace_id, _, _ = register_user()
    headers = auth_headers(token, workspace_id)
    response = client.post(
        "/api/v1/providers", headers=headers, json={
            "display_name": "Saved directory",
            "provider_type": provider_type,
            "base_url": "https://offline.invalid/v1",
        },
    )
    assert response.status_code == 201, response.text
    provider_id = response.json()["id"]
    with SessionLocal() as db:
        provider = db.get(ProviderConfig, provider_id)
        provider.capabilities = {
            "discovered_model_ids": ["enabled", "disabled", "hidden", "retired"],
            "model_states": {"enabled": True, "disabled": False, "manual": True},
            "models": {"manual": {"context_window_tokens": 8192}},
            "manual_model_ids": ["manual"],
            "new_model_ids": ["manual"],
            "hidden_model_ids": ["hidden"],
            "retired_model_ids": ["retired"],
            "default_model": "enabled",
        }
        db.commit()
        db.refresh(provider)
        before = deepcopy(provider.capabilities), provider.updated_at

    def forbidden(*_args, **_kwargs):
        raise AssertionError("Saved directories must not contact upstream or read secrets")

    monkeypatch.setattr(ProviderService, "_discover", forbidden)
    monkeypatch.setattr(ProviderService, "_decrypt_secret", forbidden)
    for _ in range(2):
        result = client.get(
            f"/api/v1/providers/{provider_id}/models?cached_only=true", headers=headers,
        )
        assert result.status_code == 200, result.text
        body = result.json()
        assert body["status"] == "cached"
        models = {model["id"]: model for model in body["models"]}
        assert set(models) == {"enabled", "disabled", "manual"}
        assert models["enabled"]["enabled"] is True
        assert models["disabled"]["enabled"] is False
        assert models["manual"]["is_new"] is True
        assert models["manual"]["capabilities"]["context_window_tokens"] == 8192
    with SessionLocal() as db:
        provider = db.get(ProviderConfig, provider_id)
        assert (provider.capabilities, provider.updated_at) == before
    assert client.get(
        f"/api/v1/providers/{provider_id}/models?cached_only=true",
    ).status_code == 401
    other_token, other_workspace, _, _ = register_user()
    assert client.get(
        f"/api/v1/providers/{provider_id}/models?cached_only=true",
        headers=auth_headers(other_token, other_workspace),
    ).status_code == 404


def test_empty_snapshot_does_not_probe_but_explicit_discovery_reports_failure(
    client, register_user, auth_headers, monkeypatch,
):
    token, workspace_id, _, _ = register_user()
    headers = auth_headers(token, workspace_id)
    response = client.post(
        "/api/v1/providers", headers=headers, json={
            "display_name": "Empty directory",
            "provider_type": "openai_compatible_chat",
        },
    )
    assert response.status_code == 201, response.text
    provider_id = response.json()["id"]
    calls = []

    def unavailable(_self, provider):
        calls.append(provider.id)
        raise AppError(502, "provider_http_error", "Provider returned HTTP 502")

    monkeypatch.setattr(ProviderService, "_discover", unavailable)
    result = client.get(
        f"/api/v1/providers/{provider_id}/models?cached_only=true", headers=headers,
    )
    assert result.status_code == 200
    assert result.json()["models"] == []
    assert calls == []
    live = client.get(f"/api/v1/providers/{provider_id}/models", headers=headers)
    assert live.status_code == 502
    assert live.json()["error"]["code"] == "provider_http_error"
    assert calls == [provider_id]


def test_codex_directory_timeout_is_reported_as_gateway_timeout(monkeypatch):
    from types import SimpleNamespace
    from app.providers.remote.codex import CodexCredentials, CodexDiscoveryTimeout
    from app.services import management

    def timeout(*_args):
        raise CodexDiscoveryTimeout("Codex directory timed out")

    service = object.__new__(ProviderService)
    monkeypatch.setattr(service, "_decrypt_secret", lambda _id: "unused")
    monkeypatch.setattr(management, "parse_codex_credentials", lambda _s: None)
    monkeypatch.setattr(management, "ensure_fresh_codex_credentials",
                        lambda _c: (CodexCredentials("test", "test"), False))
    monkeypatch.setattr(management, "discover_codex_models", timeout)
    with pytest.raises(AppError) as error:
        service._discover(SimpleNamespace(id="codex", provider_type="codex_chatgpt"))
    assert error.value.status_code == 504
    assert error.value.code == "provider_timeout"


@pytest.mark.parametrize("provider_type,default_field", [
    ("openai_images", "default_image_generation_model_id"),
    ("openai_compatible_embedding", "default_embedding_model_id"),
    ("openai_compatible_chat", "default_model"),
])
def test_snapshot_keeps_role_defaults_and_manual_ids(provider_type, default_field):
    from types import SimpleNamespace

    provider = SimpleNamespace(
        id="saved", provider_type=provider_type, base_url="https://offline.invalid/v1",
        capabilities={default_field: "configured",
                      "discovered_model_ids": [False, " ", " reported "],
                      "manual_model_ids": ["manual"]},
    )
    service = object.__new__(ProviderService)
    service.providers = SimpleNamespace(require=lambda *_args: provider)
    result = service.cached_models("saved")
    assert {model["id"] for model in result["models"]} == {"configured", "reported", "manual"}
    assert all(model["enabled"] for model in result["models"])
