"""Native command regression tests use scratch files and stub GUI consent."""
import json
import os
from pathlib import Path
from types import SimpleNamespace as NS

import pytest

from app.core.config import Settings
from app.services import desktop_commands as commands, desktop_shell as shell
from app.services.agent_runtime import AgentToolRuntime


@pytest.fixture
def desktop(monkeypatch, tmp_path):
    monkeypatch.setattr(shell, "_login", None)
    monkeypatch.setattr(shell, "_prompted", shell.deque(maxlen=256))
    shell.register_login("native-test-login", tmp_path)
    return AgentToolRuntime(
        workspace_id="admin-workspace", actor_id="bootstrap-admin",
        extensions=NS(db=None, principal=NS(session_id="native-test-login")),
        sandbox=None, search_provider=None, sandbox_authorized=False,
        settings=Settings(_env_file=None, deployment_profile="personal_desktop", sandbox_enabled=False),
    )


def dispatch(runtime, args, turn="interactive-test-turn"):
    data, _, _ = runtime.execute(
        {"id": "native-command", "function": {"name": commands.TOOL, "arguments": json.dumps(args)}},
        allowed_domains=[], chat_session_id="native-test-chat", source_message_id=turn,
        disclosed_tool_names={commands.TOOL},
    )
    return json.loads(data)


def test_unregistered_sessions_cannot_execute(desktop, monkeypatch):
    monkeypatch.setattr(shell, "_approve", lambda *_: pytest.fail("No prompt outside native session"))
    monkeypatch.setattr(shell, "_login", None)
    assert dispatch(desktop, {"command": "echo no"})["error"] == "desktop_shell_unavailable"


@pytest.mark.skipif(os.name != "nt", reason="Windows native execution")
class TestWindowsCommands:
    def test_readiness_never_probes_docker(self, desktop, monkeypatch):
        from app.api.routers import sandbox
        monkeypatch.setattr(sandbox, "agent_sandbox_readiness", lambda *a, **k: pytest.fail("No Docker probe"))
        context = NS(workspace_id="admin-workspace", principal=NS(
            user_id="bootstrap-admin", session_id="native-test-login"), permissions={"workspace.write"})
        result = sandbox.agent_readiness(context, desktop.settings)
        assert result.available and result.backend_id == "desktop"
        assert result.platform == "windows_native" and not result.sandbox_enabled
        assert "native_shell" in result.capabilities
        context.principal.session_id = "stale-login"
        assert not sandbox.agent_readiness(context, desktop.settings).available
        context.principal.session_id = "native-test-login"
        context.permissions = set()
        assert not sandbox.agent_readiness(context, desktop.settings).available

    def test_web_readiness_keeps_container_backend(self, monkeypatch):
        from app.api.routers import sandbox
        called = []
        monkeypatch.setattr(sandbox, "agent_sandbox_readiness", lambda settings, **kw: called.append(kw) or {
            "available": False, "message": "container disabled", "authorized": True,
            "sandbox_enabled": False, "agent_enabled": True, "backend_id": "sandboxd", "platform": "sandboxd_control_plane"})
        result = sandbox.agent_readiness(NS(permissions={"workspace.write"}), Settings(_env_file=None, deployment_profile="self_hosted_team"))
        assert result.backend_id == "sandboxd" and called == [{"authorized": True}]

    @pytest.mark.parametrize("args", [
        {}, {"command": ""}, {"command": "a\0b"}, {"command": "a" * 16001},
        {"command": "echo no", "shell": "bash"}, {"command": "echo no", "shell": []},
        {"command": "echo no", "timeout_seconds": True}, {"command": "echo no", "timeout_seconds": 61},
        {"command": "echo no", "cwd": "../escape"}, {"command": "echo no", "cwd": "C:escape"},
        {"command": "echo no", "cwd": "C:/Windows"}, {"command": "echo no", "env": {"X": "Y"}},
    ])
    def test_invalid_commands_never_prompt(self, desktop, monkeypatch, args):
        monkeypatch.setattr(shell, "_approve", lambda *_: pytest.fail("Invalid commands must not prompt"))
        assert dispatch(desktop, args)["error"] == "desktop_shell_invalid"

    def test_denial_background_and_duplicates_never_run(self, desktop, monkeypatch, tmp_path):
        monkeypatch.setattr(shell, "_approve", lambda *_: False)
        monkeypatch.setattr(commands, "run_command", lambda *_: pytest.fail("Unapproved command"))
        args = {"command": "Write-Output 'not-run'"}
        assert dispatch(desktop, args, None)["error"] == "desktop_shell_noninteractive"
        assert dispatch(desktop, args)["error"] == "desktop_shell_declined"
        assert dispatch(desktop, args)["error"] == "desktop_shell_already_requested"
        assert list((tmp_path / "terminal-workspace").iterdir()) == []

    def test_native_host_loss_while_confirming_prevents_execution(self, desktop, monkeypatch):
        def approve(*args):
            monkeypatch.setattr(shell, '_login', None)
            return True
        monkeypatch.setattr(shell, "_approve", approve)
        monkeypatch.setattr(commands, "run_command", lambda *a, **kw: pytest.fail("Lost native host must not execute"))
        assert dispatch(desktop, {"command": "Write-Output no"})["error"] == "desktop_shell_declined"

    @pytest.mark.parametrize('state', ['expired', 'revoked', 'deleted'])
    def test_web_session_change_during_confirmation_does_not_disable_command(self, desktop, monkeypatch, tmp_path, state):
        from datetime import timedelta
        from sqlalchemy import create_engine
        from sqlalchemy.orm import Session
        from app.domain.models import AuthSession, utc_now
        from app.services import desktop_projects

        engine = create_engine(f"sqlite:///{(tmp_path / 'legacy-auth.db').as_posix()}")
        AuthSession.__table__.create(engine)
        with Session(engine) as db:
            session = AuthSession(
                id=desktop.extensions.principal.session_id, user_id=desktop.actor_id,
                tenant_id='local-tenant', token_hash='legacy-only',
                expires_at=utc_now() + timedelta(hours=1),
            )
            db.add(session)
            db.commit()
            desktop.extensions.db = db
            monkeypatch.setattr(desktop_projects, 'session_project_root', lambda *a, **kw: None)
            changed = []
            def approve(*args):
                if state == 'expired':
                    session.expires_at = utc_now() - timedelta(days=1)
                elif state == 'revoked':
                    session.revoked_at = utc_now()
                else:
                    db.delete(session)
                db.commit()
                changed.append(state)
                return True
            monkeypatch.setattr(shell, '_approve', approve)
            result = dispatch(desktop, {'command': 'echo native-after-web-session-change', 'shell': 'cmd'})
            assert changed == [state]
            assert result['exit_code'] == 0 and result['output'] == 'native-after-web-session-change', result
            assert not result['timed_out'] and not result['truncated']
        engine.dispose()

    @pytest.mark.parametrize(("choice", "command", "expected"), [
        ("auto", "Write-Output 'native-powershell'", "native-powershell"),
        ("powershell", "Write-Output ([char]0x4e2d)", "\u4e2d"),
        ("cmd", "echo native-cmd", "native-cmd"),
        ("cmd", "echo \u4e2d\u6587", "\u4e2d\u6587"),
    ])
    def test_real_shells_and_exact_consent(self, desktop, monkeypatch, choice, command, expected):
        approvals = []
        monkeypatch.setattr(shell, "_approve", lambda *args: approvals.append(args) or True)
        result = dispatch(desktop, {"command": command, "shell": choice})
        assert result["output"] == expected and result["exit_code"] == 0
        assert not result["timed_out"] and not result["truncated"]
        assert command in approvals[0][2] and approvals[0][1] == Path(result["cwd"])

    def test_nullable_shell_options_use_defaults(self, desktop, monkeypatch):
        monkeypatch.setattr(shell, '_approve', lambda *_: True)
        args = dict(command='echo defaults', shell=None, cwd=None, timeout_seconds=None, then=None)
        result = dispatch(desktop, args)
        assert result['exit_code'] == 0 and result['output'] == 'defaults'
        assert args['then'] is None

    def test_optional_steps_do_not_hide_invalid_commands(self):
        from app.core.errors import AppError
        assert commands.command_steps({'command': 'echo ok', 'then': None}) == {'command': 'echo ok'}
        for args in ({'then': ['echo next']}, {'command': 'echo ok', 'then': []}):
            with pytest.raises(AppError) as exc:
                commands.command_steps(args)
            assert exc.value.code == 'desktop_shell_invalid'

    def test_auto_fallback_when_powershell_missing(self, tmp_path):
        (tmp_path / "cmd.exe").touch()
        binary, argv = commands.shell_command("echo fallback", "auto", tmp_path)
        assert binary.name == "cmd.exe" and "echo fallback" in argv[-1]
        with pytest.raises(OSError):
            commands.shell_command("Write-Output 'no'", "powershell", tmp_path)

    def test_failed_command_never_replays(self, desktop, monkeypatch):
        approvals = []
        monkeypatch.setattr(shell, "_approve", lambda *args: approvals.append(args) or True)
        result = dispatch(desktop, {"command": "Write-Output 'failure-evidence'; exit 7"})
        assert result["exit_code"] == 7 and result["output"] == "failure-evidence"
        assert len(approvals) == 1

    def test_failure_metadata_is_not_reported_as_success(self, desktop, monkeypatch):
        monkeypatch.setattr(shell, '_approve', lambda *_: True)
        text, meta, _ = commands.execute(desktop, {'command':"Write-Output 'evidence'; exit 7"}, turn_id='failed-command')
        assert json.loads(text)['exit_code'] == 7
        assert meta['status'] == 'failed' and meta['reason'] == 'desktop_command_failed'

    def test_selected_path_operations_never_run_in_parent(self, desktop, monkeypatch, tmp_path):
        monkeypatch.setattr(shell, '_approve', lambda *_: True)
        with monkeypatch.context() as patch:
            for name in ('resolve','is_dir','is_file','mkdir','stat'):
                original = getattr(Path, name)
                def guarded(path, *args, _original=original, **kwargs):
                    if path == tmp_path or path.is_relative_to(tmp_path):
                        pytest.fail('Selected workspace I/O must stay inside the supervised worker')
                    return _original(path, *args, **kwargs)
                patch.setattr(Path, name, guarded)
            result = dispatch(desktop, {'command':"Write-Output 'bounded-native'"})
        assert result['output'] == 'bounded-native' and result['exit_code'] == 0

    def test_directory_replaced_at_same_path_during_consent_is_rejected(self, desktop, monkeypatch, tmp_path):
        root = tmp_path/'terminal-workspace'
        root.mkdir(exist_ok=True)
        (root/'keep.txt').write_text('original')
        def approve(*args):
            root.rename(tmp_path/'original-workspace')
            root.mkdir()
            return True
        monkeypatch.setattr(shell, '_approve', approve)
        monkeypatch.setattr(commands, 'run_command', lambda *a, **kw: pytest.fail('Replaced directory must not execute'))
        assert dispatch(desktop, {'command':'echo no'})['error'] == 'desktop_shell_redirected'
        assert (tmp_path/'original-workspace/keep.txt').read_text() == 'original'

    def test_logout_at_fast_command_exit_does_not_publish_output(self, desktop, monkeypatch):
        monkeypatch.setattr(shell, '_approve', lambda *_: True)
        def run(*args, **kwargs):
            monkeypatch.setattr(shell, '_login', None)
            return {'exit_code':0,'output':'must-not-be-published','timed_out':False,'truncated':False}
        monkeypatch.setattr(commands, 'run_command', run)
        result = dispatch(desktop, {'command':'echo no'})
        assert result['error'] == 'desktop_command_canceled' and 'must-not-be-published' not in json.dumps(result)

    def test_project_moved_during_confirmation_is_not_recreated(self,desktop,monkeypatch,tmp_path):
        from app.services import desktop_projects
        project=tmp_path/'project'
        project.mkdir()
        (project/'keep.txt').write_text('unchanged')
        desktop.extensions.db=NS(commit=lambda:None)
        monkeypatch.setattr(shell,'enabled',lambda _:True)
        monkeypatch.setattr(desktop_projects,'session_project_root',lambda *args,**kw:project)
        def approve(*args):
            project.rename(tmp_path/'moved-project')
            return True
        monkeypatch.setattr(shell,'_approve',approve)
        monkeypatch.setattr(commands,'run_command',lambda *_:pytest.fail('Do not execute in a recreated project'))
        result=dispatch(desktop,{'command':'Write-Output no'})
        assert result['error']=='desktop_shell_redirected'
        assert not project.exists()
        assert (tmp_path/'moved-project'/'keep.txt').read_text()=='unchanged'

    def test_python_files_cwd_and_secret_filtering(self, desktop, monkeypatch, tmp_path):
        monkeypatch.setattr(shell, "_approve", lambda *_: True)
        monkeypatch.setenv("LEARNGRAPH_MASTER_KEY", "must-not-be-inherited")
        cwd = tmp_path / "terminal-workspace" / "nested"
        cwd.mkdir(parents=True, exist_ok=True)
        (cwd / "probe.py").write_text(
            "import os,pathlib; pathlib.Path('result.txt').write_text('native'); "
            "print(os.environ.get('LEARNGRAPH_MASTER_KEY', 'clean')); print('python-ok')", encoding="utf-8")
        result = dispatch(desktop, {"command": "python probe.py", "cwd": "nested"})
        assert result["exit_code"] == 0 and result["output"] == "clean\npython-ok"
        assert (cwd / "result.txt").read_text() == "native"

    def test_job_attached_before_shell_starts(self, desktop, monkeypatch, tmp_path):
        monkeypatch.setattr(shell, "_approve", lambda *_: True)
        from contextlib import contextmanager

        @contextmanager
        def reject_job():
            def attach(process):
                process.kill()
                process.wait()
                raise OSError("simulated job assignment failure")
            yield attach

        monkeypatch.setattr(commands, "command_job", reject_job)
        result = dispatch(desktop, {"command": "Set-Content -LiteralPath escaped.txt -Value no"})
        assert result["error"] == "native_file_worker_unavailable"
        assert not (tmp_path / "terminal-workspace" / "escaped.txt").exists()

    def test_timeout_kills_descendants(self, desktop, monkeypatch, tmp_path):
        import ctypes
        import ctypes.wintypes as wt
        monkeypatch.setattr(shell, "_approve", lambda *_: True)
        cwd = tmp_path / "terminal-workspace"
        cwd.mkdir(exist_ok=True)
        (cwd / "tree.py").write_text(
            "import subprocess,sys,time; p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)']); "
            "print(p.pid,flush=True); time.sleep(60)", encoding="utf-8")
        result = dispatch(desktop, {"command": "python tree.py", "timeout_seconds": 3})
        assert result["timed_out"] and result["latency_ms"] < 9000, result
        pid = int(result["output"])
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
        kernel.OpenProcess.restype = wt.HANDLE
        kernel.GetExitCodeProcess.argtypes = [wt.HANDLE, ctypes.POINTER(wt.DWORD)]
        kernel.CloseHandle.argtypes = [wt.HANDLE]
        handle = kernel.OpenProcess(0x1000, False, pid)
        if handle:
            try:
                code = wt.DWORD()
                assert kernel.GetExitCodeProcess(handle, ctypes.byref(code)) and code.value != 259
            finally:
                kernel.CloseHandle(handle)

    def test_output_limit_stops_flood(self, desktop, monkeypatch, tmp_path):
        monkeypatch.setattr(shell, "_approve", lambda *_: True)
        cwd = tmp_path / "terminal-workspace"
        cwd.mkdir(exist_ok=True)
        (cwd / "flood.py").write_text("while True: print('x'*8192, flush=True)", encoding="utf-8")
        result = dispatch(desktop, {"command": "python flood.py", "timeout_seconds": 5})
        assert result["truncated"] and len(result["output"].encode()) <= 65536, result
        assert not result["timed_out"]


def test_native_queue_cancellation_and_deadline_reclaim_slots():
    from time import monotonic
    from app.core.errors import AppError
    from app.services.desktop_file_io import NativeCommandQueue
    queue = NativeCommandQueue(1)
    slot = queue.acquire_slot('one', monotonic() + 5, None)
    with pytest.raises(AppError) as canceled:
        queue.acquire_slot('two', monotonic() + 1, lambda: True)
    assert canceled.value.code == 'desktop_command_canceled'
    with pytest.raises(AppError) as expired:
        queue.acquire_slot('three', monotonic() + .01, None)
    assert expired.value.code == 'native_file_timeout'
    slot.release()
    assert not queue.active and not queue.waiting


@pytest.mark.skipif(os.name != 'nt', reason='Windows native execution')
def test_parallel_native_commands_reach_workers_together(desktop, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from copy import copy
    barrier = Barrier(2, timeout=15)
    real = commands.run_command

    def synchronized(*args, **kwargs):
        barrier.wait()
        return real(*args, **kwargs)

    monkeypatch.setattr(commands, 'run_command', synchronized)
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda i: dispatch(copy(desktop),
            {'shell': 'cmd', 'command': f'echo parallel-{i}'}, f'turn-{i}'), range(2)))
    assert [row['output'].strip() for row in results] == ['parallel-0', 'parallel-1']
