"""The desktop boundary must report the real platform instead of emulating Windows."""
import os
import sys
from pathlib import Path
from types import SimpleNamespace
import pytest

from app.services import desktop_commands
from app.services import desktop_platform


@pytest.mark.parametrize('native_state', ['absent', 'folder_only', 'powershell'])
def test_windows_system_directory_preserves_32_bit_fallback(monkeypatch, tmp_path, native_state):
    system = tmp_path / 'System32'
    system.mkdir()
    native = tmp_path / 'Sysnative'
    if native_state != 'absent':
        native.mkdir()
    if native_state == 'powershell':
        executable = native / 'WindowsPowerShell/v1.0/powershell.exe'
        executable.parent.mkdir(parents=True)
        executable.touch()
    monkeypatch.setattr(desktop_platform, 'runtime', lambda: desktop_platform.WINDOWS)
    monkeypatch.setattr(desktop_platform, '_windows_system_directory', lambda: system)
    assert desktop_platform.system_directory() == (native if native_state == 'powershell' else system)


@pytest.mark.skipif(os.name != 'nt' or sys.maxsize > 2**32, reason='WOW64 shell integration')
def test_wow64_executes_the_os_native_powershell(tmp_path):
    native = desktop_platform._windows_system_directory().parent / 'Sysnative'
    if not (native / 'WindowsPowerShell/v1.0/powershell.exe').is_file():
        pytest.skip('No native 64-bit PowerShell on this Windows host')
    assert desktop_platform.system_directory() == native
    binary, arguments = desktop_commands.shell_command(
        '[Environment]::Is64BitProcess', 'powershell', desktop_platform.system_directory())
    result = desktop_commands.run_command(binary, arguments, Path(tmp_path), 30)
    assert not result['timed_out'] and result['exit_code'] == 0 and result['output'].strip() == 'True', result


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


def test_desktop_search_aliases_cover_windows_and_macos_hosts():
    from app.services.capability_search import TOOL_SEARCH_ALIASES

    list_text = " ".join(TOOL_SEARCH_ALIASES["desktop_list_files"])
    read_text = " ".join(TOOL_SEARCH_ALIASES["desktop_read_file"])
    shell_text = " ".join(TOOL_SEARCH_ALIASES["desktop_shell_exec"])
    assert "Windows" in list_text and "macOS" in list_text and "Finder" in list_text
    assert "Windows" in read_text and "macOS" in read_text
    for term in ("Windows", "macOS", "PowerShell", "zsh"):
        assert term in shell_text


def test_github_login_opens_the_platform_default_browser(monkeypatch):
    from app.services import desktop_github, desktop_platform

    monkeypatch.setattr(desktop_platform, "runtime", lambda: desktop_platform.MACOS)
    calls = []
    monkeypatch.setattr(desktop_github.subprocess, "run", lambda argv, **kwargs: calls.append(argv))
    desktop_github._open_default_browser("https://github.com/login/device")
    assert calls == [["/usr/bin/open", "https://github.com/login/device"]]

    monkeypatch.setattr(desktop_platform, "runtime", lambda: desktop_platform.WINDOWS)
    opened = []
    monkeypatch.setattr(desktop_github.os, "startfile", lambda url: opened.append(url), raising=False)
    desktop_github._open_default_browser("https://github.com/login/device")
    assert opened == ["https://github.com/login/device"]
