"""Native macOS desktop execution, authorization and process cleanup."""
import json
import os
from pathlib import Path
import sys
import time
from types import SimpleNamespace as NS

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from datetime import timedelta

from app.core.config import Settings
from app.domain.models import AuthSession, Base, ChatSession, Workspace, utc_now
from app.services import desktop_commands as commands
from app.services import desktop_preview, desktop_projects, desktop_shell as shell
from app.services.agent_runtime import AgentToolRuntime

pytestmark = pytest.mark.skipif(sys.platform != 'darwin', reason='macOS native desktop')


@pytest.fixture
def desktop(monkeypatch, tmp_path):
    monkeypatch.setattr(shell, '_login', None)
    monkeypatch.setattr(shell, '_prompted', shell.deque(maxlen=256))
    shell.register_login('macos-test-login', tmp_path)
    monkeypatch.setattr(shell, '_approve', lambda *_: True)
    settings = Settings(_env_file=None, deployment_profile='personal_desktop',
        storage_root=tmp_path / 'storage', sandbox_enabled=False)
    engine = create_engine('sqlite:///:memory:')
    with engine.begin() as schema_connection:
        # Batch fixture DDL; application operations keep their normal durability.
        schema_connection.exec_driver_sql("BEGIN")
        Base.metadata.create_all(schema_connection)
    with Session(engine, expire_on_commit=False) as db:
        db.add_all([Workspace(id='admin-workspace', name='Desktop', owner_user_id='bootstrap-admin'),
            AuthSession(id='macos-test-login', tenant_id='tenant', user_id='bootstrap-admin',
                token_hash='macos-test', expires_at=utc_now() + timedelta(days=1)),
            ChatSession(id='macos-test-chat', workspace_id='admin-workspace', title='macOS')])
        db.commit()
        runtime = AgentToolRuntime(workspace_id='admin-workspace', actor_id='bootstrap-admin',
            extensions=NS(db=db, principal=NS(session_id='macos-test-login')), settings=settings,
            sandbox=None, search_provider=None, sandbox_authorized=False)
        yield runtime
        desktop_preview.stop_all()
    engine.dispose()


def dispatch(runtime, name, args, turn='macos-test-turn'):
    data, meta, _ = runtime.execute(
        {'id': name, 'function': {'name': name, 'arguments': json.dumps(args)}},
        allowed_domains=[], chat_session_id='macos-test-chat', source_message_id=turn,
        disclosed_tool_names={name},
    )
    return json.loads(data), meta


def test_shell_exec_runs_zsh_and_reports_exit_code(desktop):
    result, meta = dispatch(desktop, commands.TOOL, {'command': "printf 'native-macos'"})
    assert result['exit_code'] == 0 and result['output'] == 'native-macos'
    assert result['shell'] == 'zsh' and meta['status'] == 'completed'


def test_shell_exec_multiline_and_nonzero_exit(desktop):
    result, meta = dispatch(desktop, commands.TOOL, {
        'command': "printf 'one\\n'; printf 'two\\n'; exit 7", 'shell': 'zsh'})
    assert result['exit_code'] == 7 and result['output'] == 'one\ntwo'
    assert meta['status'] == 'failed'


def test_shell_action_uses_zsh_working_directory(desktop, tmp_path):
    result, meta = dispatch(desktop, shell.TOOL, {'action': 'working_directory'})
    assert result['shell'] == 'zsh'
    assert Path(result['cwd']) == tmp_path / 'terminal-workspace'
    assert result['output'] == str(tmp_path / 'terminal-workspace')
    assert meta['status'] == 'completed'


def test_timeout_kills_the_whole_process_tree(desktop, tmp_path):
    workspace = tmp_path / 'terminal-workspace'
    script = workspace / 'spawn_child.py'
    script.write_text(
        'import subprocess, time\n'
        'child = subprocess.Popen(["sleep", "30"])\n'
        'open("child.pid", "w").write(str(child.pid))\n'
        'time.sleep(30)\n'
    )
    result, meta = dispatch(desktop, commands.TOOL, {
        'command': 'python spawn_child.py', 'timeout_seconds': 1})
    assert result['timed_out'] is True and result['exit_code'] is None
    assert meta['status'] == 'failed'
    child = int((workspace / 'child.pid').read_text())
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        try:
            os.kill(child, 0)
        except ProcessLookupError:
            break
        time.sleep(0.05)
    else:
        pytest.fail('Timed-out native command left a descendant running')


def test_folder_picker_uses_osascript_and_handles_cancel(monkeypatch, tmp_path):
    monkeypatch.setattr(shell, '_login', None)
    shell.register_login('macos-test-login', tmp_path)
    settings = NS(deployment_profile='personal_desktop')
    principal = NS(user_id='bootstrap-admin', session_id='macos-test-login')
    calls = []

    def selected(argv, **kwargs):
        calls.append(argv)
        return NS(returncode=0, stdout=b'/private/tmp/\n', stderr=b'')

    monkeypatch.setattr(desktop_projects.subprocess, 'run', selected)
    assert desktop_projects.choose_directory(settings, 'admin-workspace', principal) == {'path': '/private/tmp'}
    assert calls[0][0] == '/usr/bin/osascript' and 'choose folder' in calls[0][2]

    def canceled(argv, **kwargs):
        return NS(returncode=1, stdout=b'', stderr=b'execution error: User canceled. (-128)')

    monkeypatch.setattr(desktop_projects.subprocess, 'run', canceled)
    assert desktop_projects.choose_directory(settings, 'admin-workspace', principal) == {'path': None}


def test_persistent_command_runs_under_zsh(desktop):
    started, _ = dispatch(desktop, 'desktop_run_command', {'command': "printf persistent"})
    process_id = started['process_id']
    result = None
    for _ in range(20):
        result, _ = dispatch(desktop, 'desktop_get_command', {'process_id': process_id, 'wait_seconds': 1})
        if not result['running']:
            break
    assert result['exit_code'] == 0 and result['output'] == 'persistent'
    assert result['shell'] == 'zsh'


def test_static_preview_starts_and_stops(desktop, tmp_path):
    workspace = tmp_path / 'terminal-workspace'
    (workspace / 'index.html').write_text('<!doctype html><title>macOS preview</title>')
    result, meta = dispatch(desktop, 'desktop_preview_start', {'entry_path': 'index.html'})
    assert result['ready'] is True and result['running'] is True
    assert result['url'].startswith('http://127.0.0.1:')
    assert result['part']['data']['runtime'] == 'macos-native-preview-v1'
    assert meta['status'] == 'completed'
    stopped, _ = dispatch(desktop, 'desktop_preview_stop', {'preview_id': result['preview_id']})
    assert stopped['running'] is False and stopped['status'] == 'stopped'
