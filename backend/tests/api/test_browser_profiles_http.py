from __future__ import annotations

import json


def test_browser_profile_crud_encrypts_and_never_leaks_cookies(client, register_user):
    token, ws, _, _ = register_user()
    headers = {"Authorization": f"Bearer {token}", "X-Workspace-ID": ws}
    create_resp = client.post(
        "/api/v1/browser-profiles",
        headers=headers,
        json={
            "name": "Linux.do",
            "allowed_domains": ["linux.do", "https://meta.discourse.org/"],
            "storage_state": {
                "cookies": [{"name": "_t", "value": "super-secret-cookie", "domain": ".linux.do"}],
                "origins": [],
            },
        },
    )
    assert create_resp.status_code == 201, create_resp.text
    created = create_resp.json()
    assert created["name"] == "Linux.do"
    assert created["allowed_domains"] == ["linux.do", "meta.discourse.org"]
    assert created["has_session"] is True
    assert created["cookie_count"] == 1
    assert "super-secret-cookie" not in json.dumps(created)

    list_resp = client.get("/api/v1/browser-profiles", headers=headers)
    assert list_resp.status_code == 200
    items = list_resp.json()["items"]
    assert len(items) == 1
    assert "super-secret-cookie" not in json.dumps(items)

    revoke_resp = client.post(f"/api/v1/browser-profiles/{created['id']}/revoke", headers=headers)
    assert revoke_resp.status_code == 200
    assert revoke_resp.json()["status"] == "revoked"
    assert revoke_resp.json()["has_session"] is False
    assert revoke_resp.json()["cookie_count"] == 0

    update_resp = client.put(
        f"/api/v1/browser-profiles/{created['id']}/storage-state",
        headers=headers,
        json={
            "storage_state": {
                "cookies": [
                    {"name": "c1", "value": "v1", "domain": ".linux.do"},
                    {"name": "c2", "value": "v2", "domain": ".linux.do"},
                ],
                "origins": [],
            }
        },
    )
    assert update_resp.status_code == 200
    assert update_resp.json()["has_session"] is True
    assert update_resp.json()["cookie_count"] == 2
    assert update_resp.json()["status"] == "active"

    del_resp = client.delete(f"/api/v1/browser-profiles/{created['id']}", headers=headers)
    assert del_resp.status_code == 204
    assert client.get("/api/v1/browser-profiles", headers=headers).json()["items"] == []
