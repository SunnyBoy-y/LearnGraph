"""The desktop boundary must report the real platform instead of emulating Windows."""
import os
import sys
from types import SimpleNamespace

from app.services import desktop_commands


def runtime_settings():
    return SimpleNamespace(deployment_profile="personal_desktop")


def test_readiness_reports_real_platform_without_emulating_windows_shell():
    result = desktop_commands.readiness(
        runtime_settings(), "admin-workspace", "bootstrap-admin", "session", authorized=False)

    assert result["available"] is False
    assert result["backend_id"] == "desktop"
    if os.name == "nt":
        assert result["platform"] == "windows_native"
        assert result["code"] == "desktop_shell_unavailable"
    elif sys.platform == "darwin":
        assert result["platform"] == "macos_native"
        assert result["code"] == "desktop_shell_unavailable"
        assert "/bin/zsh" in result["remediation_steps"][0]
    else:
        assert result["platform"] == "unsupported"
        assert result["code"] == "desktop_shell_unsupported_platform"
        assert "Docker" in result["remediation_steps"][0]


def test_definition_only_offers_the_platform_shells():
    definition = desktop_commands.definition()
    shells = definition["function"]["parameters"]["properties"]["shell"]["enum"]
    if sys.platform == "darwin" and os.name != "nt":
        assert shells == ["auto", "zsh", "bash"]
        assert "then" not in definition["function"]["parameters"]["properties"]
    elif os.name == "nt":
        assert shells == ["auto", "powershell", "cmd", "python", "javascript"]
    assert shells == list(desktop_commands.shells())
