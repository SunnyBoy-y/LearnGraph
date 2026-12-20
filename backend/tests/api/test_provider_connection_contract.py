"""Model selection through the management endpoints and a fresh runtime factory."""
from app.core.config import get_settings
from app.core.database import SessionLocal
from app.providers.factory import model_provider_for_workspace
from app.providers.remote.copilot import GitHubCopilotChatProvider, GitHubCopilotResponsesProvider
from app.providers.remote.openai import OpenAICompatibleChatProvider, OpenAIResponsesProvider
from app.services.management import ProviderService


def test_connection_and_discovery_contract(client, register_user, auth_headers, monkeypatch):
    directory = ["vendor/A"]
    monkeypatch.setattr(ProviderService, "_discover", lambda self, provider: directory.copy())
    token, workspace, *_ = register_user()
    headers = auth_headers(token, workspace)
    root = "/api/v1/providers"
    response = client.post(root, headers=headers, json={
        "display_name": "connection-contract", "provider_type": "openai_compatible_chat",
        "base_url": "https://example.invalid/v1", "api_key": "local-only-fixture",
    })
    assert response.status_code == 201
    pid = response.json()["id"]
    path = f"{root}/{pid}"

    def saved():
        return next(p for p in client.get(root, headers=headers).json() if p["id"] == pid)

    def runtime(model):
        with SessionLocal() as db:
            return model_provider_for_workspace(db, workspace, get_settings(), provider_id=pid, model_id=model)

    assert response.json()["status"] != "healthy"
    assert client.patch(path + "/models/vendor%2FA", headers=headers, json={"enabled": True}).is_success
    assert isinstance(runtime("vendor/A"), OpenAICompatibleChatProvider)
    changed = client.patch(path, headers=headers, json={
        "provider_type": "openai_responses", "extra_headers": {}, "base_url": "https://example.invalid/v1",
        "api_key": "fixture-replacement", "model_states": {"vendor/A": True},
    })
    assert changed.is_success and changed.json()["remote_capability"]
    assert isinstance(runtime("vendor/A"), OpenAIResponsesProvider)
    before = saved()
    assert before["secret_version"] == 2
    failed = client.patch(path, headers=headers, json={
        "api_key": "fixture-no-commit", "model_states": {"unknown": True},
        "base_url": "https://unused.invalid/v1",
    })
    assert failed.status_code == 404
    assert saved() == before
    directory.clear()
    assert client.post(path + "/connectivity", headers=headers).json()["status"] == "empty"
    assert saved() == before
    assert client.post(path + "/probe", headers=headers).status_code == 409
    assert saved() == before
    directory.append("vendor/B")
    assert client.post(path + "/models/sync-catalog-defaults", headers=headers,
                       json={"model_ids": ["manual"]}).is_success
    assert client.patch(path + "/models/manual", headers=headers, json={"enabled": True}).is_success
    assert client.get(path + "/models", headers=headers).is_success
    assert not runtime("vendor/A").available
    assert runtime("manual").available
    assert saved()["capabilities"]["default_model"] == "manual"
    assert client.patch(path, headers=headers, json={"enabled": False}).is_success
    assert client.post(path + "/connectivity", headers=headers).is_success
    assert not saved()["enabled"]


def test_copilot_discovery_routes_follow_saved_catalog(client, register_user, auth_headers, monkeypatch):
    directory = {"claude-sonnet-4-5": "chat", "only": "responses"}
    monkeypatch.setattr("app.services.management.discover_copilot_catalog", lambda **kwargs: directory.copy())
    token, workspace, *_ = register_user()
    headers = auth_headers(token, workspace)
    root = "/api/v1/providers"
    response = client.post(root, headers=headers, json={
        "display_name": "copilot-contract", "provider_type": "github_copilot",
        "api_key": "local-only-fixture", "base_url": "https://api.githubcopilot.com",
    })
    assert response.status_code == 201, response.text
    pid = response.json()["id"]
    path = f"{root}/{pid}"
    assert client.patch(path, headers=headers, json={"model_states": dict.fromkeys(directory, True)}).is_success

    def runtime(model):
        with SessionLocal() as db:
            return model_provider_for_workspace(db, workspace, get_settings(), provider_id=pid, model_id=model)

    chat = runtime("claude-sonnet-4-5")
    assert isinstance(chat, GitHubCopilotChatProvider) and chat.model_id == "claude-sonnet-4-5"
    assert "models" not in chat.capabilities
    assert isinstance(runtime("only"), GitHubCopilotResponsesProvider)
    directory["only"] = "chat"
    assert client.post(path + "/connectivity", headers=headers).is_success
    assert isinstance(runtime("only"), GitHubCopilotResponsesProvider)
    assert client.get(path + "/models", headers=headers).is_success
    assert isinstance(runtime("only"), GitHubCopilotChatProvider)
