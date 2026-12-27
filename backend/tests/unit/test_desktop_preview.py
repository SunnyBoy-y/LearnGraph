"""Real Windows commands, loopback previews and durable subapp publication."""
from datetime import timedelta
import json
import os
from pathlib import Path
import time
from types import SimpleNamespace as NS

import httpx
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.models import AuthSession, Base, ChatSession, Project, SubAppSession, Workspace, utc_now
from app.domain.schemas.subapps import SubAppSessionCreateRequest
from app.services import desktop_commands as commands, desktop_preparation as preparation
from app.services import desktop_preview as preview, desktop_shell as shell
from app.services.agent_runtime import AgentToolRuntime
from app.services.subapps import SubAppService

pytestmark = pytest.mark.skipif(os.name != 'nt', reason='Windows native desktop')


@pytest.fixture
def native(tmp_path, monkeypatch):
    monkeypatch.setattr(shell, '_login', None)
    monkeypatch.setattr(shell, '_prompted', shell.deque(maxlen=256))
    shell.register_login('preview-login', tmp_path)
    monkeypatch.setattr(shell, '_approve', lambda *_args, **_kwargs: True)
    settings = Settings(_env_file=None, deployment_profile='personal_desktop',
        storage_root=tmp_path / 'storage', sandbox_enabled=False)
    engine = create_engine('sqlite:///:memory:')
    with engine.begin() as schema_connection:
        # Batch fixture DDL; application operations keep their normal durability.
        schema_connection.exec_driver_sql("BEGIN")
        Base.metadata.create_all(schema_connection)
    with Session(engine, expire_on_commit=False) as db:
        db.add_all([Workspace(id='admin-workspace', name='Desktop', owner_user_id='bootstrap-admin'),
            AuthSession(id='preview-login', tenant_id='tenant', user_id='bootstrap-admin',
                token_hash='preview-test', expires_at=utc_now() + timedelta(days=1)),
            ChatSession(id='preview-chat', workspace_id='admin-workspace', title='Preview'),
            ChatSession(id='other-chat', workspace_id='admin-workspace', title='Other')])
        db.commit()
        runtime = AgentToolRuntime(workspace_id='admin-workspace', actor_id='bootstrap-admin',
            extensions=NS(db=db, principal=NS(session_id='preview-login')), settings=settings,
            sandbox=None, search_provider=None, sandbox_authorized=False)
        yield runtime, db, tmp_path / 'terminal-workspace'
        preview.stop_all()
    engine.dispose()


def dispatch(runtime, name, args, turn='preview-turn'):
    payload, meta, _ = runtime.execute({'id': name, 'function': {'name': name, 'arguments': json.dumps(args)}},
        allowed_domains=[], chat_session_id='preview-chat', source_message_id=turn, disclosed_tool_names={name})
    return json.loads(payload), meta


def test_prompt_uses_physical_terminal_and_registered_host_gate(native, monkeypatch):
    runtime, _, root = native
    assert root.is_dir()
    prompt = preparation.runtime_prompt(runtime, 'preview-chat')
    assert str(root) in prompt and 'CMD' in prompt and 'PowerShell' in prompt
    assert preview.PUBLISH in prompt and preview.START in prompt and 'network' in prompt
    monkeypatch.setattr(shell, '_login', None)
    assert runtime.settings.deployment_profile == 'personal_desktop'
    assert preparation.runtime_prompt(runtime, 'preview-chat') == ''
    result, _ = preview.execute(runtime, preview.START, {}, 'preview-chat', turn_id='web')[:2]
    assert json.loads(result)['error'] == 'desktop_preview_unavailable'


def test_legacy_project_gets_persisted_root_and_child_uses_it(native):
    runtime, db, terminal = native
    project = Project(id='legacy-project', workspace_id='admin-workspace', title='Legacy')
    db.add(project)
    db.get(ChatSession, 'preview-chat').project_id = project.id
    db.add(ChatSession(id='child-preview', workspace_id='admin-workspace', title='Child', parent_session_id='preview-chat'))
    db.commit()
    first = preparation.workspace_context(runtime, 'child-preview')
    assert first['scope'].startswith('project:')
    assert first['root'] != str(terminal) and Path(first['root']).is_dir()
    assert db.get(Project, project.id).local_path == first['root']
    assert first['root'] in preparation.runtime_prompt(runtime, 'preview-chat')
    assert preparation.workspace_context(runtime, 'preview-chat') == first


def test_static_preview_status_waits_for_supervised_file_reads(native, monkeypatch):
    from app.services import desktop_file_io, desktop_preview_server
    runtime, _, root = native
    (root / 'index.html').write_text('<p>Slow supervised preview</p>')
    request = desktop_file_io.request

    def delayed_request(payload, **kwargs):
        time.sleep(.3)
        return request(payload, **kwargs)

    monkeypatch.setattr(desktop_preview_server, 'desktop_file_io',
        NS(normalize=desktop_file_io.normalize, request=delayed_request))
    result, _ = dispatch(runtime, preview.START, {})
    assert result['ready'], result
    state, _ = dispatch(runtime, preview.STATUS, {'preview_id': result['preview_id']})
    assert state['ready'], state


def test_static_preview_full_dispatch_live_edits_assets_sdk_and_stop(native):
    runtime, _, root = native
    output = root / 'site'
    output.mkdir()
    (output / 'index.html').write_text('<html><head></head><body><canvas></canvas><script src="app.js"></script></body></html>')
    (output / 'app.js').write_text('window.previewOK = true;')
    result, meta = dispatch(runtime, preview.START, {'cwd': 'site', 'subapp_mode': True})
    assert result['ready'] and result['cwd'] == str(output), result
    assert meta['artifact']['type'] == 'magic_card'
    assert result['part']['data']['artifact_url'] == result['url']
    with httpx.Client(trust_env=False) as client:
        response = client.get(result['url'])
        assert response.status_code == 200 and '<canvas>' in response.text
        assert 'runtime-shim.js' in response.text and 'subapp-client.js' in response.text
        assert 'preview-control-shim.js' in response.text
        assert client.get(result['url'].replace('index.html', 'app.js')).text == 'window.previewOK = true;'
        (output / 'index.html').write_text('<head></head><p>edited live</p>')
        assert 'edited live' in client.get(result['url']).text
        state, _ = dispatch(runtime, preview.STATUS, {'preview_id': result['preview_id']})
        assert state['ready']
        stopped, _ = dispatch(runtime, preview.STOP, {'preview_id': result['preview_id']})
        assert stopped['status'] == 'stopped' and not stopped['running']
        with pytest.raises(httpx.HTTPError):
            client.get(result['url'])


def test_static_preview_denies_hidden_unknown_types_traversal_wrong_host_and_session(native):
    runtime, _, root = native
    (root / 'index.html').write_text('<head></head><p>safe</p>')
    (root / '.env').write_text('secret')
    (root / 'secrets.ini').write_text('secret')
    (root / '.hidden').mkdir()
    (root / '.hidden/config.json').write_text('{"secret":true}')
    result = preview.start(runtime, 'preview-chat', turn_id='secret-test')
    base = result['url'].rsplit('/', 1)[0]
    with httpx.Client(trust_env=False) as client:
        for path in ['.env', 'secrets.ini', '.hidden/config.json', '%2e%2e/secrets.ini']:
            assert client.get(base + '/' + path).status_code in {404, 422}
        assert client.get(result['url'], headers={'Host': 'attacker.example'}).status_code == 403
        origin = result['url'].split('/native/')[0]
        assert client.get(origin + '/index.html').status_code == 404
    with pytest.raises(AppError, match='not found'):
        preview.status(runtime, 'other-chat', result['preview_id'])


@pytest.mark.parametrize('choice', ['powershell', 'cmd'])
def test_persistent_preview_runs_real_shell_survives_turn_and_shutdown_kills_tree(native, choice):
    runtime, _, root = native
    (root / 'server.py').write_text('import http.server,socketserver,sys,time\ntime.sleep(.6)\n'
        'with socketserver.TCPServer(("127.0.0.1", int(sys.argv[1])), http.server.SimpleHTTPRequestHandler) as s:\n'
        ' print("native-server-ready", flush=True)\n s.serve_forever()\n')
    (root / 'index.html').write_text('<canvas id="persistent"></canvas>')
    result, _ = dispatch(runtime, preview.START, {'command': 'python -u server.py {port}', 'shell': choice}, turn='server-' + choice)
    assert result.get('ready'), result
    deadline = time.monotonic() + 10
    while not result.get('ready') and 'preview_id' in result and time.monotonic() < deadline:
        time.sleep(.1)
        result = preview.status(runtime, 'preview-chat', result['preview_id'])
    assert result.get('ready') and result['running'], result
    while 'native-server-ready' not in result['output'] and time.monotonic() < deadline:
        time.sleep(.05)
        result = preview.status(runtime, 'preview-chat', result['preview_id'])
    assert 'native-server-ready' in result['output']
    assert commands.process_status(runtime, result['process_id'], session_id='preview-chat')['shell'].lower().startswith(
        'powershell' if choice == 'powershell' else 'cmd')
    assert httpx.get(result['url'], trust_env=False).status_code == 200
    state, meta = dispatch(runtime, preview.STATUS, {'preview_id': result['preview_id']}, turn='following-turn')
    assert state['ready'] and meta['artifact']['data']['native_preview_id'] == result['preview_id']
    shell.shutdown()
    assert shell._login is None
    with pytest.raises(httpx.HTTPError):
        httpx.get(result['url'], trust_env=False, timeout=1)


def test_native_command_environment_preserves_proxy_and_comspec_filters_secrets(native, monkeypatch):
    runtime, _, root = native
    monkeypatch.setenv('HTTP_PROXY', 'http://127.0.0.1:12345')
    monkeypatch.setenv('HTTPS_PROXY', 'http://127.0.0.1:12346')
    monkeypatch.setenv('ALL_PROXY', 'socks5://127.0.0.1:12347')
    monkeypatch.setenv('NO_PROXY', 'localhost,127.0.0.1')
    monkeypatch.setenv('LEARNGRAPH_MASTER_KEY', 'private-value')
    env = commands.command_environment()
    for key in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'COMSPEC'):
        assert env[key] == os.environ[key]
    assert 'LEARNGRAPH_MASTER_KEY' not in env
    (root / 'environment.py').write_text('import os;print(os.environ["HTTP_PROXY"]);print(os.environ["COMSPEC"])')
    result, _ = dispatch(runtime, commands.TOOL, {'command': 'python environment.py'})
    assert result['exit_code'] == 0 and 'http://127.0.0.1:12345' in result['output']


def test_native_durable_publication_contract_and_bidirectional_session(native):
    runtime, db, root = native
    output = root / 'dist'
    output.mkdir()
    (output / 'index.html').write_text('<html><head></head><body><script src="app.js"></script></body></html>')
    (output / 'app.js').write_text('window.nativeApp = true;')
    schema = {'type': 'object', 'additionalProperties': False, 'properties': {'answer': {'type': 'string'}}}
    (output / 'learngraph.subapp.json').write_text(json.dumps({'event_schema': schema, 'state_schema': schema}))
    checked, _ = dispatch(runtime, preview.CONTRACT, {'path': 'dist/learngraph.subapp.json'})
    assert checked['status'] == 'passed', checked
    validated, _ = dispatch(runtime, preview.VALIDATE, {'output_root': 'dist', 'entry_path': 'dist/index.html'})
    assert validated['status'] == 'passed', validated
    published, meta = dispatch(runtime, preview.PUBLISH, {'validation_id': validated['validation_id'],
        'title': 'Native app', 'contract_path': 'dist/learngraph.subapp.json'})
    assert published['subapp_mode'] and published['artifact_version_id'], published
    assert meta['artifact']['type'] == 'subapp_artifact'
    session = SubAppService(db, runtime.workspace_id, runtime.actor_id).create_session(
        SubAppSessionCreateRequest(artifact_version_id=published['artifact_version_id'], chat_session_id='preview-chat'))
    persisted = db.get(SubAppSession, session.session_id)
    assert persisted.event_schema == schema and persisted.state_schema == schema


def test_invalid_arguments_and_declined_persistent_command_never_launch(native, monkeypatch):
    runtime, _, _ = native
    invalid, _ = dispatch(runtime, preview.START, {'entry_path': '../escape.html'})
    assert invalid['error'] in {'native_path_invalid', 'session_file_not_found'}
    monkeypatch.setattr(shell, '_approve', lambda *_args, **_kwargs: False)
    declined, _ = dispatch(runtime, preview.START, {'command': 'echo denied'})
    assert declined['error'] == 'desktop_shell_declined'
    result, _ = dispatch(runtime, preview.START, {'entry_path': 'index.html'}, turn=None)
    assert result['error'] == 'desktop_preview_noninteractive'


def test_native_coding_writes_reads_edits_and_runs_source(native):
    from app.services import desktop_code_files as code, desktop_files
    runtime, _, root = native
    created, _ = dispatch(runtime, code.WRITE, {'path': 'src/example.py', 'content': 'print(1)\n'})
    assert created['created'] and (root / 'src/example.py').read_text() == 'print(1)\n'
    read, _ = dispatch(runtime, desktop_files.READ_TOOL, {'path': 'src/example.py'})
    assert read['sha256'] == created['sha256']
    edited, _ = dispatch(runtime, code.EDIT, {'path': 'src/example.py', 'old_text': 'print(1)',
        'new_text': 'print(2)', 'expected_sha256': read['sha256']})
    assert edited['sha256'] != read['sha256']
    result, meta = dispatch(runtime, commands.TOOL, {'command': 'python src/example.py', 'shell': 'cmd'})
    assert result['exit_code'] == 0 and result['output'] == '2', (result, meta)
    stale, _ = dispatch(runtime, code.WRITE, {'path': 'src/example.py', 'content': 'stale', 'expected_sha256': read['sha256']})
    assert stale['error'] == 'native_code_changed'
    assert (root / 'src/example.py').read_text() == 'print(2)\n'


def test_native_code_edits_preserve_bom_crlf_and_reject_ambiguous_targets(native):
    from app.services import desktop_code_files as code, desktop_files
    runtime, _, root = native
    source = root / 'windows.py'
    source.write_bytes(b'\xef\xbb\xbfalpha\r\nbeta\r\n')
    read, _ = dispatch(runtime, desktop_files.READ_TOOL, {'path': source.name})
    result, _ = dispatch(runtime, code.EDIT, {'path': source.name, 'old_text': 'alpha\nbeta',
        'new_text': 'gamma\ndelta', 'expected_sha256': read['sha256']})
    assert 'sha256' in result, result
    assert source.read_bytes() == b'\xef\xbb\xbfgamma\r\ndelta\r\n'
    source.write_text('same same', encoding='utf-8')
    read, _ = dispatch(runtime, desktop_files.READ_TOOL, {'path': source.name})
    result, _ = dispatch(runtime, code.EDIT, {'path': source.name, 'old_text': 'same', 'new_text': 'x',
        'expected_sha256': read['sha256']})
    assert result['error'] == 'native_code_target_ambiguous'
    assert source.read_text() == 'same same'
    result, _ = dispatch(runtime, code.WRITE, {'path': '../outside.py', 'content': 'escape'})
    assert result['error'] in {'session_file_not_found', 'native_path_invalid'}


def test_native_code_worker_serializes_competing_edits(native):
    from concurrent.futures import ThreadPoolExecutor
    import hashlib
    from app.services import desktop_file_io
    _, _, root = native
    target = root / 'concurrent.py'
    target.write_bytes(b'original')
    original = hashlib.sha256(b'original').hexdigest()

    def write(text):
        try:
            desktop_file_io.code_request({'root': str(root), 'path': target.name, 'action': 'write',
                'content': text, 'expected_sha256': original})
            return 'saved'
        except AppError as error:
            return error.code

    with ThreadPoolExecutor(max_workers=2) as pool:
        outcomes = list(pool.map(write, ['first', 'second']))
    assert sorted(outcomes) == ['native_code_changed', 'saved']
    assert target.read_text() in {'first', 'second'}


def test_web_context_cannot_use_native_code_writes(native, monkeypatch):
    from app.services import desktop_code_files as code
    runtime, _, root = native
    monkeypatch.setattr(shell, '_login', None)
    result, _ = dispatch(runtime, code.WRITE, {'path': 'not-created.py', 'content': 'blocked'})
    assert result['error'] == 'native_code_unavailable'
    assert not (root / 'not-created.py').exists()


def test_cmd_multiline_never_silently_executes_only_the_first_command(native):
    runtime, _, root = native
    result, _ = dispatch(runtime, commands.TOOL, {'command': 'echo first > first.txt\necho second > second.txt', 'shell': 'cmd'})
    assert result['error'] == 'desktop_cmd_multiline'
    assert not (root / 'first.txt').exists() and not (root / 'second.txt').exists()
