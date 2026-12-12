def test_tts_engine_preferences_persist_per_user_and_workspace(client, register_user, auth_headers):
    token, workspace, *_ = register_user("voice_tts_prefs")
    headers = auth_headers(token, workspace)
    path = "/api/v1/voice/tts-preferences"
    initial = client.get(path, headers=headers)
    assert initial.status_code == 200, initial.text
    assert initial.json()["value"]["engine"] == "browser-native"
    payload = {"engine": "browser-kokoro", "systemVoice": "local-zh", "kokoroVoice": "zf_002", "rate": 1.25}
    saved = client.put(path, headers=headers, json=payload)
    assert saved.status_code == 200, saved.text
    assert client.get(path, headers=headers).json() == {"value": payload, "revision": 1}
    male_payload = {**payload, "kokoroVoice": "zm_009"}
    saved_male = client.put(path, headers=headers, json=male_payload)
    assert saved_male.status_code == 200, saved_male.text
    assert client.get(path, headers=headers).json() == {"value": male_payload, "revision": 2}
    for invalid in ({"engine": "custom"}, {"rate": 2}, {"kokoroVoice": "unknown"}):
        assert client.put(path, headers=headers, json={**payload, **invalid}).status_code == 422
    other_token, other_workspace, *_ = register_user("voice_tts_prefs_other")
    assert client.get(path, headers=auth_headers(other_token, other_workspace)).json() == initial.json()


def create_voice(client, headers, *, enabled=None):
    chat = client.post("/api/v1/sessions", headers=headers, json={"title": "voice preferences"})
    assert chat.status_code in (200, 201), chat.text
    payload = {"chat_session_id": chat.json()["id"]}
    if enabled is not None:
        payload["low_latency_mode"] = enabled
    response = client.post("/api/v1/voice/sessions", headers=headers, json=payload)
    assert response.status_code == 200, response.text
    return response.json()


def test_voice_preferences_default_off_and_can_be_enabled_on_creation(client, register_user, auth_headers):
    token, workspace, *_ = register_user("voice_low_latency_create")
    headers = auth_headers(token, workspace)
    assert create_voice(client, headers)["low_latency_mode"] is False
    voice = create_voice(client, headers, enabled=True)
    assert voice["low_latency_mode"] is True
    fetched = client.get(f"/api/v1/voice/sessions/{voice['id']}", headers=headers)
    assert fetched.json()["context_snapshot"]["low_latency_mode"] is True


def test_voice_preference_survives_refresh_and_emits_a_live_update(client, register_user, auth_headers):
    token, workspace, *_ = register_user("voice_low_latency_persist")
    headers = auth_headers(token, workspace)
    voice = create_voice(client, headers)
    path = f"/api/v1/voice/sessions/{voice['id']}/preferences"
    updated = client.patch(path, headers=headers, json={"low_latency_mode": True})
    assert updated.status_code == 200, updated.text
    assert updated.json()["low_latency_mode"] is True
    assert updated.json()["session_epoch"] == voice["session_epoch"]
    assert client.patch(path, headers=headers, json={"low_latency_mode": True}).status_code == 200
    refreshed = client.post("/api/v1/voice/sessions", headers=headers,
                            json={"chat_session_id": voice["chat_session_id"]})
    assert refreshed.status_code == 200, refreshed.text
    assert refreshed.json()["id"] == voice["id"]
    assert refreshed.json()["low_latency_mode"] is True
    events = client.get(f"/api/v1/voice/sessions/{voice['id']}/events", headers=headers).json()["events"]
    changes = [event for event in events if event["type"] == "context.updated"
               and event["payload"].get("reason") == "voice_preferences"]
    assert len(changes) == 1
    assert changes[0]["payload"]["low_latency_mode"] is True
    disabled = client.patch(path, headers=headers, json={"low_latency_mode": False})
    assert disabled.status_code == 200
    assert disabled.json()["low_latency_mode"] is False


def test_voice_preference_is_owned_and_accepts_only_booleans(client, register_user, auth_headers):
    token, workspace, *_ = register_user("voice_low_latency_owner")
    headers = auth_headers(token, workspace)
    voice = create_voice(client, headers)
    path = f"/api/v1/voice/sessions/{voice['id']}/preferences"
    for invalid in ("false", 1, None):
        assert client.patch(path, headers=headers, json={"low_latency_mode": invalid}).status_code == 422
    other_token, other_workspace, *_ = register_user("voice_low_latency_other")
    assert client.patch(path, headers=auth_headers(other_token, other_workspace),
                        json={"low_latency_mode": True}).status_code in (403, 404)
    assert client.get(f"/api/v1/voice/sessions/{voice['id']}", headers=headers).json()["low_latency_mode"] is False


def test_voice_web_search_preference_defaults_on_and_toggles_cleanly(client, register_user, auth_headers):
    token, workspace, *_ = register_user("voice_web_search_pref")
    headers = auth_headers(token, workspace)
    voice = create_voice(client, headers)
    assert voice["web_search_enabled"] is True
    path = f"/api/v1/voice/sessions/{voice['id']}/preferences"
    disabled = client.patch(path, headers=headers, json={"web_search_enabled": False})
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["web_search_enabled"] is False
    assert disabled.json()["low_latency_mode"] is False
    fetched = client.get(f"/api/v1/voice/sessions/{voice['id']}", headers=headers)
    assert fetched.json()["context_snapshot"]["web_search_enabled"] is False
    enabled = client.patch(path, headers=headers, json={"web_search_enabled": True})
    assert enabled.status_code == 200
    assert enabled.json()["web_search_enabled"] is True


def test_voice_response_locale_persists_and_emits_a_live_context_update(client, register_user, auth_headers):
    token, workspace, *_ = register_user("voice_response_locale")
    headers = auth_headers(token, workspace)
    chat = client.post("/api/v1/sessions", headers=headers, json={"title": "locale"}).json()
    created = client.post("/api/v1/voice/sessions", headers=headers,
                          json={"chat_session_id": chat["id"], "response_locale": "en-US"})
    assert created.status_code == 200, created.text
    voice = created.json()
    assert voice["context_snapshot"]["response_locale"] == "en-US"
    path = f"/api/v1/voice/sessions/{voice['id']}/preferences"
    changed = client.patch(path, headers=headers, json={"response_locale": "zh-CN"})
    assert changed.status_code == 200, changed.text
    assert changed.json()["context_snapshot"]["response_locale"] == "zh-CN"
    resumed = client.post("/api/v1/voice/sessions", headers=headers,
                          json={"chat_session_id": chat["id"]})
    assert resumed.json()["context_snapshot"]["response_locale"] == "zh-CN"
    events = client.get(f"/api/v1/voice/sessions/{voice['id']}/events", headers=headers).json()["events"]
    assert any(event["type"] == "context.updated" and event["payload"].get("response_locale") == "zh-CN" for event in events)
    for locale in ("system", "arbitrary prompt", None):
        assert client.patch(path, headers=headers, json={"response_locale": locale}).status_code == 422
