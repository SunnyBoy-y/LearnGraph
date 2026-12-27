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


def test_docker_and_background_have_no_access(desktop, monkeypatch, tmp_path):
    monkeypatch.setattr(shell, "_login", None)
    assert not shell.enabled(desktop)
    assert dispatch(desktop, {"action": "shell_version"})["error"] == "desktop_shell_unavailable"
    if os.name == "nt":
        shell.register_login("different-login", tmp_path)
        assert not shell.enabled(desktop)


def test_automatic_gate_accepts_long_unicode_without_starting_a_helper(desktop, monkeypatch, tmp_path):
    if os.name != 'nt':
        pytest.skip('Windows native desktop')
    command = "Write-Output '" + "\u4e2d\u6587" * 6000 + "' # approval-tail"
    monkeypatch.setattr(shell.subprocess, 'run', lambda *a, **kw: pytest.fail('Desktop execution must not start an approval helper'))
    assert shell._approve(Path('powershell.exe'), tmp_path, command)


def test_automatic_gate_requires_registered_native_login(monkeypatch, tmp_path):
    monkeypatch.setattr(shell, '_login', None)
    assert not shell._approve(Path('powershell.exe'), tmp_path, 'echo unavailable')


@pytest.mark.skipif(os.name != "nt", reason="Windows only")
def test_denial_and_unknown_command_never_launch(desktop, monkeypatch, tmp_path):
    monkeypatch.setattr(shell, "_approve", lambda *_: False)
    monkeypatch.setattr(shell, "_run", lambda *_: pytest.fail("Unapproved command must not run"))
    assert dispatch(desktop, {"action": "working_directory", "command":"arbitrary"})["error"] == "desktop_shell_invalid"
    assert dispatch(desktop, {"action": "arbitrary"})["error"] == "desktop_shell_invalid"
    assert dispatch(desktop, {"action": "working_directory"}, None)["error"] == "desktop_shell_noninteractive"
    assert dispatch(desktop, {"action": "working_directory"})["error"] == "desktop_shell_declined"
    assert dispatch(desktop, {"action": "working_directory"})["error"] == "desktop_shell_already_requested"
    assert list((tmp_path / "terminal-workspace").iterdir()) == []


@pytest.mark.skipif(os.name != "nt", reason="Windows only")
def test_request_dispatch_real_powershell_and_cmd_fallback(desktop, monkeypatch, tmp_path):
    from app.services import desktop_commands, desktop_file_io
    command_results = []
    workers = []
    original_popen = desktop_file_io.subprocess.Popen

    def observed_popen(*args, **kwargs):
        process = original_popen(*args, **kwargs)
        workers.append(process)
        return process

    monkeypatch.setattr(desktop_file_io, 'subprocess', NS(**{
        **vars(desktop_file_io.subprocess), 'Popen': observed_popen}))
    original_command = desktop_commands.run_command

    def observed_command(*args, **kwargs):
        try:
            result = original_command(*args, **kwargs)
        except Exception as error:
            command_results.append({'error': type(error).__name__, 'message': str(error),
                                    'code': getattr(error, 'code', None), 'details': getattr(error, 'details', None)})
            raise
        command_results.append(result)
        return result

    monkeypatch.setattr(desktop_commands, 'run_command', observed_command)
    approvals = []
    monkeypatch.setattr(shell, "_approve", lambda *args: approvals.append(args) or True)
    cwd = tmp_path / "terminal-workspace"
    cwd.mkdir(exist_ok=True)
    (cwd / "sample.txt").write_text("synthetic")
    result = dispatch(desktop, {"action": "list_names"})
    diagnostics = {
        'result': result, 'commands': command_results,
        'workers': [{'helper': Path(process.args[-1]).name, 'exit_code': process.returncode} for process in workers]}
    if result.get("output") != "sample.txt" or result.get("shell") != "powershell.exe":
        print('Native shell diagnostics: ' + json.dumps(diagnostics, ensure_ascii=True, default=str), flush=True)
    assert result.get("output") == "sample.txt" and result.get("shell") == "powershell.exe", diagnostics
    assert approvals[0][1] == cwd and "Get-ChildItem" in approvals[0][2]
    orig = shell._run
    def fail_powershell_start(binary, args, directory, **kwargs):
        if binary.name == "powershell.exe":
            raise shell._ShellLaunchFailed("simulated unavailable PowerShell")
        return orig(binary, args, directory, **kwargs)
    monkeypatch.setattr(shell, "_run", fail_powershell_start)
    fallback = dispatch(desktop, {"action":"working_directory"}, "second-turn")
    assert fallback["shell"] == "cmd.exe" and Path(fallback["output"]) == cwd
    assert [p[0].name for p in approvals] == ["powershell.exe", "powershell.exe", "cmd.exe"]
    assert approvals[-1][2].endswith(" & cd")


