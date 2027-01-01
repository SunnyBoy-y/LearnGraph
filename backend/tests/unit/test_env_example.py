"""Keep source installs from freezing obsolete settings in the first-run copy."""

import os
from pathlib import Path

from dotenv import dotenv_values

from app.core.config import Settings


def test_source_template_inherits_backend_defaults(monkeypatch):
    for key in list(os.environ):
        if key.upper().startswith("LEARNGRAPH_"):
            monkeypatch.delenv(key)

    template = Path(__file__).resolve().parents[2] / ".env.example"
    keys = dotenv_values(template, interpolate=False)
    fields = {f"LEARNGRAPH_{name.upper()}": name for name in Settings.model_fields}
    # Settings ignores unknown keys at runtime for compatibility with old installs.
    assert not keys.keys() - fields.keys()

    defaults = Settings(_env_file=None)
    configured = Settings(_env_file=template)
    # scripts/dev.mjs starts these local services, unlike a bare API process.
    dev = {
        "sandboxd_url": "http://127.0.0.1:8090",
        "sandboxd_token_file": "./data/.sandboxd/sandboxd-token",
        "sandboxd_admin_token_file": "./data/.sandboxd/sandboxd-admin-token",
        "sandboxd_deployment_id": "dev-local",
        "subapp_preview_port": 8001,
    }
    for name, value in dev.items():
        assert getattr(configured, name) == value
    assert not configured.subapp_preview_origin
    assert not configured.demo_login_enabled
    assert not configured.memory_eval_enabled
    assert defaults.sandbox_web_fetch_enabled
    assert configured.sandbox_web_fetch_enabled
    mismatches = [
        key for key in keys
        if (name := fields[key]) not in dev and name != "subapp_preview_origin"
        and getattr(configured, name) != getattr(defaults, name)
    ]
    assert not mismatches, f"Template overrides code defaults: {mismatches}"


def test_sandbox_web_fetch_can_be_disabled(monkeypatch):
    monkeypatch.setenv("LEARNGRAPH_SANDBOX_WEB_FETCH_ENABLED", "false")
    assert not Settings(_env_file=None).sandbox_web_fetch_enabled
