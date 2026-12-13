"""The desktop boundary must report the real platform instead of emulating Windows."""
from types import SimpleNamespace

import pytest

from app.services import desktop_commands


def runtime_settings():
    return SimpleNamespace(deployment_profile="personal_desktop")


def test_readiness_reports_real_platform_without_emulating_windows_shell():
    result = desktop_commands.readiness(
        runtime_settings(), "admin-workspace", "bootstrap-admin", "session", authorized=False)

    assert result["available"] is False
    assert result["backend_id"] == "desktop"
    if __import__("os").name == "nt":
        assert result["platform"] == "windows_native"
        assert result["code"] == "desktop_shell_unavailable"
    else:
        expected = "macos" if __import__("sys").platform == "darwin" else "unsupported"
        assert result["platform"] == expected
        assert result["code"] == "desktop_shell_unsupported_platform"
        assert "Docker" in result["remediation_steps"][0]
