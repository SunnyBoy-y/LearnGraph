"""Verify offline Runtime Library Registry manifest, static ES module serving, and security headers."""

from __future__ import annotations

from fastapi.testclient import TestClient

from app.core.config import get_settings
from app.preview import preview_app
from app.services.runtime_libs import magic_card_runtime_capabilities_prompt


def test_runtime_libs_manifest_and_threejs_assets(client):
    resp = client.get("/api/v1/runtime-libs/manifest.json")
    assert resp.status_code == 200
    assert resp.headers.get("access-control-allow-origin") == "*"
    assert resp.headers.get("cross-origin-resource-policy") == "cross-origin"

    manifest = resp.json()
    assert manifest["runtime"] == "magic-card"
    assert manifest["network_access"] is False
    assert manifest["capabilities"]["webgl"] is True
    assert manifest["capabilities"]["pointer_lock"] is True
    assert manifest["capabilities"]["fullscreen"] is True

    for lib_name in ("three", "echarts", "d3", "matter-js", "p5"):
        assert lib_name in manifest["libraries"]
        assert manifest["libraries"][lib_name]["available"] is True

    three_entry = manifest["imports"]["three"]
    mod_resp = client.get(f"/api/v1/runtime-libs/{three_entry}")
    assert mod_resp.status_code == 200
    assert "text/javascript" in mod_resp.headers.get("content-type", "")
    assert mod_resp.headers.get("access-control-allow-origin") == "*"
    assert mod_resp.headers.get("cross-origin-resource-policy") == "cross-origin"
    assert "immutable" in mod_resp.headers.get("cache-control", "")
    assert mod_resp.headers.get("x-content-type-options") == "nosniff"

    addons_prefix = manifest["imports"]["three/addons/"]
    plc_resp = client.get(f"/api/v1/runtime-libs/{addons_prefix}controls/PointerLockControls.js")
    assert plc_resp.status_code == 200
    assert "PointerLockControls" in plc_resp.text
    assert "text/javascript" in plc_resp.headers.get("content-type", "")

    license_resp = client.get(f"/api/v1/runtime-libs/{manifest['libraries']['three']['license']}")
    assert license_resp.status_code == 200
    assert "MIT" in license_resp.text


def test_runtime_libs_rejects_traversal_and_internal_files(client):
    for bad_path in (
        "package.json",
        "package-lock.json",
        "node_modules/three/package.json",
        "../README.md",
        "three/0.186.1/../../package.json",
    ):
        resp = client.get(f"/api/v1/runtime-libs/{bad_path}")
        assert resp.status_code == 404, f"Expected 404 for {bad_path}, got {resp.status_code}"


def test_runtime_libs_served_by_preview_origin_and_agent_prompt():
    with TestClient(preview_app) as preview_client:
        resp = preview_client.get("/api/v1/runtime-libs/manifest.json")
        assert resp.status_code == 200
        data = resp.json()
        assert data["libraries"]["three"]["available"] is True

    prompt = magic_card_runtime_capabilities_prompt(get_settings())
    assert "three@" in prompt
    assert "three/addons/" in prompt
    assert "PointerLockControls.js" in prompt
    assert "learngraph:preview-dispose" in prompt
