"""No production profile or real user approval is used by this test."""
from pathlib import Path
import json
import os
from types import SimpleNamespace as NS

import pytest

from app.services import desktop_shell as shell
from app.services.agent_runtime import AgentToolRuntime
from app.core.config import Settings


@pytest.fixture
def desktop(monkeypatch, tmp_path):
    monkeypatch.setattr(shell, "_login", None)
    shell._prompted.clear()
    runtime = AgentToolRuntime(workspace_id="admin-workspace", actor_id="bootstrap-admin",
        extensions=NS(db=None, principal=NS(session_id="unit-login")), sandbox=None, search_provider=None,
        sandbox_authorized=False, settings=Settings(_env_file=None, deployment_profile="personal_desktop"))
    if os.name == "nt":
        shell.register_login("unit-login", tmp_path)
    return runtime


def dispatch(runtime, args, turn="unit-user-turn"):
    data, _, _ = runtime.execute({"id":"unit-action", "function":{"name":shell.TOOL, "arguments":json.dumps(args)}},
        allowed_domains=[], chat_session_id="unit-chat", source_message_id=turn, disclosed_tool_names={shell.TOOL})
    return json.loads(data)


def test_docker_and_background_have_no_access(desktop, monkeypatch):
    monkeypatch.setattr(shell, "_login", None)
    assert not shell.enabled(desktop)
    assert dispatch(desktop, {"action": "shell_version"})["error"] == "desktop_shell_unavailable"
    if os.name == "nt":
        shell.register_login("different-login", Path.cwd())
        assert not shell.enabled(desktop)


@pytest.mark.skipif(os.name != "nt", reason="Windows only")
def test_denial_and_unknown_command_never_launch(desktop, monkeypatch, tmp_path):
    monkeypatch.setattr(shell, "_approve", lambda *_: False)
    monkeypatch.setattr(shell, "_run", lambda *_: pytest.fail("Unapproved command must not run"))
    assert dispatch(desktop, {"action": "working_directory", "command":"arbitrary"})["error"] == "desktop_shell_invalid"
    assert dispatch(desktop, {"action": "arbitrary"})["error"] == "desktop_shell_invalid"
    assert dispatch(desktop, {"action": "working_directory"}, None)["error"] == "desktop_shell_noninteractive"
    assert dispatch(desktop, {"action": "working_directory"})["error"] == "desktop_shell_declined"
    assert dispatch(desktop, {"action": "working_directory"})["error"] == "desktop_shell_already_requested"
    assert not (tmp_path / "terminal-workspace").exists()


@pytest.mark.skipif(os.name != "nt", reason="Windows only")
def test_request_dispatch_real_powershell_and_cmd_fallback(desktop, monkeypatch, tmp_path):
    approvals = []
    monkeypatch.setattr(shell, "_approve", lambda *args: approvals.append(args) or True)
    cwd = tmp_path / "terminal-workspace"
    cwd.mkdir()
    (cwd / "sample.txt").write_text("synthetic")
    result = dispatch(desktop, {"action": "list_names"})
    assert result["output"] == "sample.txt" and result["shell"] == "powershell.exe"
    assert approvals[0][1] == cwd and "Get-ChildItem" in approvals[0][2]
    orig = shell._run
    def fail_powershell_start(binary, args, directory):
        if binary.name == "powershell.exe":
            raise shell._ShellLaunchFailed("simulated unavailable PowerShell")
        return orig(binary, args, directory)
    monkeypatch.setattr(shell, "_run", fail_powershell_start)
    fallback = dispatch(desktop, {"action":"working_directory"}, "second-turn")
    assert fallback["shell"] == "cmd.exe" and Path(fallback["output"]) == cwd
    assert [p[0].name for p in approvals] == ["powershell.exe", "powershell.exe", "cmd.exe"]
    assert approvals[-1][2] == "cd"


@pytest.mark.skipif(os.name != "nt", reason="Windows only")
def test_approval_helper_hard_timeout_does_not_execute(monkeypatch, tmp_path):
    import subprocess
    import time

    # Stand in for a non-input Windows desktop whose native dialog timer froze.
    # A real, unprivileged process is killed on the same path; no user sees a window.
    probe = tmp_path / "nonresponsive-prompt.py"
    probe.write_text("import time; time.sleep(60)", encoding="utf-8")
    monkeypatch.setattr(shell, "__file__", str(probe))
    start = time.monotonic()
    assert not shell._approve(Path("powershell.exe"), tmp_path, "Get-Date", timeout_ms=80)
    assert time.monotonic() - start < 4
