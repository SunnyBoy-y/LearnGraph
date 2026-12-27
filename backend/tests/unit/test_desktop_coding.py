"""Exercise native coding tools with real project installs and command lifecycles."""
from datetime import timedelta
import json
import os
from pathlib import Path
import shutil
import time
from types import SimpleNamespace as NS
from zipfile import ZipFile

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.domain.models import AuthSession, Base, ChatSession, Project, Workspace, utc_now
from app.services import desktop_coding as coding, desktop_commands, desktop_processes, desktop_shell
from app.services.agent_runtime import AgentToolRuntime

pytestmark = pytest.mark.skipif(os.name != 'nt', reason='Windows native coding tools')


@pytest.fixture
def native(tmp_path, monkeypatch):
    monkeypatch.setattr(desktop_shell, '_login', None)
    monkeypatch.setattr(desktop_shell, '_prompted', desktop_shell.deque(maxlen=256))
    desktop_shell.register_login('coding-login', tmp_path)
    monkeypatch.setattr(desktop_shell, '_approve', lambda *_args, **_kwargs: True)
    project_root = tmp_path / 'coding-project'
    project_root.mkdir()
    settings = Settings(_env_file=None, deployment_profile='personal_desktop',
        storage_root=tmp_path / 'storage', sandbox_enabled=False)
    engine = create_engine('sqlite:///:memory:')
    with engine.begin() as schema_connection:
        # Batch fixture DDL; application operations keep their normal durability.
        schema_connection.exec_driver_sql("BEGIN")
        Base.metadata.create_all(schema_connection)
    with Session(engine, expire_on_commit=False) as db:
        db.add_all([
            Workspace(id='admin-workspace', name='Desktop', owner_user_id='bootstrap-admin'),
            AuthSession(id='coding-login', tenant_id='tenant', user_id='bootstrap-admin',
                token_hash='coding-test', expires_at=utc_now() + timedelta(days=1)),
            Project(id='coding-project', workspace_id='admin-workspace', title='Coding', local_path=str(project_root)),
            ChatSession(id='coding-chat', workspace_id='admin-workspace', title='Coding', project_id='coding-project'),
            ChatSession(id='other-chat', workspace_id='admin-workspace', title='Other'),
        ])
        db.commit()
        runtime = AgentToolRuntime(workspace_id='admin-workspace', actor_id='bootstrap-admin',
            extensions=NS(db=db, principal=NS(session_id='coding-login')), settings=settings,
            sandbox=None, search_provider=None, sandbox_authorized=False)
        yield runtime, project_root
        desktop_processes.stop_all()
    engine.dispose()


def execute(runtime, name, args, *, session='coding-chat', turn='coding-turn'):
    payload, meta, sources = coding.execute(runtime, name, args, session, turn)
    assert sources == []
    return json.loads(payload), meta


def finished(runtime, process_id, *, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result, meta = execute(runtime, coding.GET, {'process_id': process_id}, turn=None)
        assert 'error' not in result, result
        if not result['running']:
            # The existing supervisor completes its bounded log drain after exit.
            time.sleep(.1)
            return execute(runtime, coding.GET, {'process_id': process_id}, turn='later-poll')
        time.sleep(.1)
    pytest.fail('Native coding command did not finish before the test deadline')


def test_tool_disclosure_requires_registered_host_and_execution_requires_live_owner(native, monkeypatch):
    runtime, _ = native
    server = NS(deployment_profile='server')
    monkeypatch.setattr(coding, 'get_settings', lambda: server)
    assert coding.definitions() == []
    assert coding.definitions(server) == []
    tools = coding.definitions(runtime.settings)
    assert {item['function']['name'] for item in tools} == coding.TOOL_NAMES
    description = next(item['function']['description'] for item in tools
        if item['function']['name'] == coding.RUN)
    for allowed in ('npm.cmd install', 'python -m venv .venv', '.venv/Scripts/python -m pip install', 'Git'):
        assert allowed in description
    monkeypatch.setattr(desktop_processes, 'start', lambda *_args, **_kwargs: pytest.fail('Unauthorized launch'))
    runtime.extensions.principal.session_id = 'expired-login'
    denied, _ = execute(runtime, coding.RUN, {'command': 'echo denied'})
    assert denied['error'] == 'desktop_coding_unavailable'
    monkeypatch.setattr(desktop_shell, '_login', None)
    assert coding.definitions(runtime.settings) == []
    assert runtime.settings.deployment_profile == 'personal_desktop'
    denied, _ = execute(runtime, coding.GET, {'process_id': 'missing'}, turn=None)
    assert denied['error'] == 'desktop_coding_unavailable'


@pytest.mark.parametrize('args', [None, [], {}, {'command': 1}, {'command': 'echo x', 'shell': 'bash'},
    {'command': 'echo x', 'background': True}, {'command': 'echo x', 'cwd': '../outside'}])
def test_invalid_commands_do_not_prompt(native, monkeypatch, args):
    runtime, _ = native
    monkeypatch.setattr(desktop_shell, '_approve', lambda *_args: pytest.fail('Invalid command prompted'))
    result, _ = execute(runtime, coding.RUN, args)
    assert result['error'] in {'desktop_coding_invalid', 'session_file_not_found', 'native_path_invalid'}


def test_run_requires_turn_and_preserves_confirmation_denial(native, monkeypatch):
    runtime, _ = native
    result, _ = execute(runtime, coding.RUN, {'command': 'echo denied'}, turn=None)
    assert result['error'] == 'desktop_shell_noninteractive'
    approvals = []
    monkeypatch.setattr(desktop_shell, '_approve', lambda *args: approvals.append(args) or False)
    result, _ = execute(runtime, coding.RUN, {'command': 'echo denied'})
    assert result['error'] == 'desktop_shell_declined' and len(approvals) == 1


@pytest.mark.parametrize('shell', ['powershell', 'cmd'])
def test_command_output_polling_and_stop_across_turns(native, shell):
    runtime, root = native
    (root / 'work').mkdir()
    (root / 'work/task.py').write_text('import time\nprint("coding-process-ready", flush=True)\ntime.sleep(30)\n')
    result, _ = execute(runtime, coding.RUN, {'command': 'python -u task.py', 'cwd': 'work', 'shell': shell})
    assert result['running'] and result['exit_code'] is None and result['cwd'] == str(root / 'work')
    process_id = result['process_id']
    deadline = time.monotonic() + 5
    while 'coding-process-ready' not in result['output'] and time.monotonic() < deadline:
        time.sleep(.1)
        result, _ = execute(runtime, coding.GET, {'process_id': process_id}, turn='second-turn')
    assert result['running'] and 'coding-process-ready' in result['output']
    other, _ = execute(runtime, coding.GET, {'process_id': process_id}, session='other-chat', turn='third-turn')
    assert other['error'] == 'desktop_process_not_found'
    stopped, meta = execute(runtime, coding.STOP, {'process_id': process_id}, turn=None)
    assert not stopped['running'] and stopped['status'] == 'stopped'
    assert meta['status'] == 'completed'
    repeated, _ = execute(runtime, coding.STOP, {'process_id': process_id}, turn='fourth-turn')
    assert not repeated['running']
    state, _ = execute(runtime, coding.GET, {'process_id': process_id}, turn='fifth-turn')
    assert not state['running'] and state['exit_code'] == stopped['exit_code']


def test_native_wait_owner_cursors_modes_and_cancellation(native):
    runtime, root = native
    (root / 'pending.py').write_text('import time\ntime.sleep(45)')
    slow = execute(runtime, coding.RUN, {'command': 'python pending.py', 'shell': 'cmd'})[0]['process_id']
    fast = execute(runtime, coding.RUN, {'command': 'echo check-output & exit /b 7', 'shell': 'cmd'})[0]['process_id']
    args = {'process_ids': [fast, slow], 'mode': 'any', 'timeout_seconds': 10, 'output_chars': 4}
    result, meta = execute(runtime, coding.WAIT, args)
    assert result['completed_ids'] == result['failed_ids'] == [fast]
    assert result['running_ids'] == [slow] and not result['timed_out'] and meta['status'] == 'failed'
    first = result['processes'][0]
    assert first['summary_clipped'] and len(first['output']) <= 4
    assert first['read_from_offset'] == 0 and first['exit_code'] == 7
    args.update(mode='all', timeout_seconds=0, offsets={fast: first['next_offset']})
    again = execute(runtime, coding.WAIT, args)[0]
    assert again['timed_out'] and not again['processes'][0]['output']
    assert execute(runtime, coding.WAIT, args, session='other-chat')[0]['error'] == 'desktop_process_not_found'
    text, meta, _ = coding.execute(runtime, coding.WAIT, args, 'coding-chat', cancel_check=lambda: True)
    assert json.loads(text)['error'] == 'desktop_turn_cancelled' and meta['status'] == 'cancelled'
    assert execute(runtime, coding.GET, {'process_id': slow})[0]['running']
    execute(runtime, coding.STOP, {'process_id': slow})
    done = execute(runtime, coding.WAIT, args)[0]
    assert done['failed_ids'] == [fast, slow] and not done['timed_out']


@pytest.mark.parametrize('args', [dict(process_ids=[]), dict(process_ids=['x', 'x']),
    dict(process_ids=['x'], offsets={'foreign': 1}), dict(process_ids=['x'], timeout_seconds=121),
    dict(process_ids=['x'], output_chars=1.0)])
def test_invalid_wait_arguments(native, args):
    assert execute(native[0], coding.WAIT, args)[0]['error'] == 'desktop_coding_invalid'


def test_completed_failure_reports_exit_code_and_output(native):
    runtime, _ = native
    result, _ = execute(runtime, coding.RUN, {'command': 'echo build-failed & exit /b 7', 'shell': 'cmd'})
    result, meta = finished(runtime, result['process_id'])
    assert result['exit_code'] == 7 and 'build-failed' in result['output']
    assert meta['status'] == 'failed' and meta['reason'] == 'desktop_command_failed'


@pytest.mark.parametrize('persistent', [False, True])
def test_cmd_quoted_python_arguments_and_spaced_cwd(native, monkeypatch, persistent):
    runtime, root = native
    work = root / 'work with spaces'
    work.mkdir()
    (work / 'quoted data.txt').write_text('quoted-file-ok')
    command = ('python -c "import pathlib,sys; print(\'quoted-code-ok\'); '
        'print(pathlib.Path(sys.argv[1]).read_text()); print(pathlib.Path.cwd())" "quoted data.txt"')
    approvals = []
    monkeypatch.setattr(desktop_shell, '_approve', lambda *args: approvals.append(args) or True)
    args = {'command': command, 'shell': 'cmd', 'cwd': 'work with spaces'}
    if persistent:
        started, _ = execute(runtime, coding.RUN, args)
        assert 'process_id' in started, started
        result, _ = finished(runtime, started['process_id'])
    else:
        runtime._result_session_id = 'coding-chat'
        payload, _, _ = desktop_commands.execute(runtime, args, turn_id='quoted-native-shell')
        result = json.loads(payload)
    assert result['exit_code'] == 0, result['output']
    assert 'quoted-code-ok' in result['output'] and 'quoted-file-ok' in result['output'], result['output']
    assert str(work) in result['output'] and result['cwd'] == str(work)
    assert len(approvals) == 1 and approvals[0][1] == work and command in approvals[0][2]


def test_get_waits_for_quick_command_and_preserves_default_nonblocking(native):
    runtime, root = native
    (root / 'quick.py').write_text('import time\ntime.sleep(.7)\nprint("waited-for-command", flush=True)\n')
    started, _ = execute(runtime, coding.RUN, {'command': 'python -u quick.py', 'shell': 'cmd'})
    before = time.monotonic()
    state, _ = execute(runtime, coding.GET, {'process_id': started['process_id']}, turn=None)
    assert state['running'] and time.monotonic() - before < .5
    before = time.monotonic()
    state, _ = execute(runtime, coding.GET, {'process_id': started['process_id'], 'wait_seconds': 3}, turn=None)
    assert not state['running'] and state['exit_code'] == 0, state
    assert time.monotonic() - before < 3.5
    assert 'waited-for-command' in state['output']


def test_get_wait_timeout_returns_running_state_and_stop_schema_stays_strict(native):
    runtime, root = native
    (root / 'slow.py').write_text('import time\nprint("still-running", flush=True)\ntime.sleep(30)\n')
    started, _ = execute(runtime, coding.RUN, {'command': 'python -u slow.py', 'shell': 'cmd'})
    before = time.monotonic()
    state, _ = execute(runtime, coding.GET, {'process_id': started['process_id'], 'wait_seconds': 1}, turn=None)
    assert .9 <= time.monotonic() - before < 2.5
    assert state['running'] and state['exit_code'] is None and 'still-running' in state['output']
    for value in (-1, 31, True, 1.0, '1'):
        invalid, _ = execute(runtime, coding.GET, {'process_id': started['process_id'], 'wait_seconds': value})
        assert invalid['error'] == 'desktop_coding_invalid'
    invalid, _ = execute(runtime, coding.STOP, {'process_id': started['process_id'], 'wait_seconds': 0})
    assert invalid['error'] == 'desktop_coding_invalid'
    stopped, _ = execute(runtime, coding.STOP, {'process_id': started['process_id']}, turn=None)
    assert not stopped['running']


def test_actual_npm_local_dependency_install(native):
    if shutil.which('npm.cmd') is None or shutil.which('node.exe') is None:
        pytest.skip('Node.js and npm are unavailable')
    runtime, root = native
    dependency = root / 'dependency'
    dependency.mkdir()
    (dependency / 'package.json').write_text(json.dumps({'name': 'coding-local-fixture', 'version': '1.0.0', 'main': 'index.js'}))
    (dependency / 'index.js').write_text('module.exports = "npm-installed";')
    project = root / 'web'
    project.mkdir()
    (project / 'package.json').write_text(json.dumps({'name': 'coding-install-test', 'private': True,
        'dependencies': {'coding-local-fixture': 'file:../dependency'}}))
    (project / 'verify.js').write_text('console.log(require("coding-local-fixture"));')
    (project / 'install.cmd').write_text('@echo off\n'
        'call npm.cmd install --offline --ignore-scripts --no-audit --no-fund --package-lock=false --cache .npm-cache\n'
        'if errorlevel 1 exit /b %errorlevel%\nnode verify.js\nexit /b %errorlevel%\n')
    started, _ = execute(runtime, coding.RUN, {'command': 'install.cmd', 'shell': 'cmd', 'cwd': 'web'})
    assert 'process_id' in started, started
    result, meta = finished(runtime, started['process_id'])
    assert result['exit_code'] == 0 and 'npm-installed' in result['output'], result['output']
    assert (project / 'node_modules/coding-local-fixture/package.json').is_file()
    assert meta['status'] == 'completed'


def test_actual_python_venv_and_local_wheel_pip_install(native):
    runtime, root = native
    wheel_name = 'coding_pip_fixture-1.0.0-py3-none-any.whl'
    with ZipFile(root / wheel_name, 'w') as wheel:
        wheel.writestr('coding_pip_fixture.py', 'VALUE = "pip-installed"\n')
        info = 'coding_pip_fixture-1.0.0.dist-info/'
        wheel.writestr(info + 'METADATA', 'Metadata-Version: 2.1\nName: coding-pip-fixture\nVersion: 1.0.0\n')
        wheel.writestr(info + 'WHEEL', 'Wheel-Version: 1.0\nGenerator: coding-test\nRoot-Is-Purelib: true\nTag: py3-none-any\n')
        wheel.writestr(info + 'RECORD', '')
    venv_python = str(Path('.venv') / 'Scripts' / 'python.exe')
    (root / 'verify.py').write_text('import coding_pip_fixture\nprint(coding_pip_fixture.VALUE)\n')
    (root / 'install-python.cmd').write_text('@echo off\npython -m venv .venv\n'
        'if errorlevel 1 exit /b %errorlevel%\n'
        f'{venv_python} -m pip install --no-index --no-deps --disable-pip-version-check {wheel_name}\n'
        'if errorlevel 1 exit /b %errorlevel%\n'
        f'{venv_python} verify.py\nexit /b %errorlevel%\n')
    started, _ = execute(runtime, coding.RUN, {'command': 'install-python.cmd', 'shell': 'cmd'})
    assert 'process_id' in started, started
    result, meta = finished(runtime, started['process_id'], timeout=45)
    assert result['exit_code'] == 0 and 'pip-installed' in result['output'], result['output']
    assert (root / '.venv/Scripts/python.exe').is_file()
    assert (root / '.venv/Lib/site-packages/coding_pip_fixture.py').is_file()
    assert meta['status'] == 'completed'
