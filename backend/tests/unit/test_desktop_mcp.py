"""Disposable real stdio servers; only the native confirmation is stubbed."""
from datetime import timedelta
import json
import os
import subprocess
from pathlib import Path
import sys
import time

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.database import Base
from app.core.errors import AppError
from app.core.security import Principal
from app.domain.models import AuthSession, Workspace, utc_now
from app.domain.schemas.extensions import MCPInvokeRequest, MCPServerCreateRequest, PermissionDecisionRequest
from app.services import desktop_shell as shell
from app.services.desktop_identity import ensure_desktop_owner
from app.services.mcp_skills import MCPAndSkillService

pytestmark = pytest.mark.skipif(os.name != 'nt' and sys.platform != 'darwin', reason='Native desktop host (Windows or macOS)')


SERVER = '''import json,os,sys
for line in sys.stdin:
 m=json.loads(line); method=m['method']
 if method=='notifications/initialized': continue
 if method=='server/discover':
  print(json.dumps({'jsonrpc':'2.0','id':m['id'],'error':{'code':-32601}}),flush=True); continue
 if method=='initialize': r={'protocolVersion':'2025-11-25','capabilities':{'tools':{}},'serverInfo':{'name':'native-proof'}}
 elif method=='tools/list': r={'tools':[{'name':'proof','inputSchema':{'type':'object'}}]}
 elif method=='tools/call': r={'content':[{'type':'text','text':'NATIVE:'+os.environ.get('PROOF_SECRET','missing')+':'+str(os.getpid())}]}
 else: raise RuntimeError(method)
 print(json.dumps({'jsonrpc':'2.0','id':m['id'],'result':r}),flush=True)
'''


@pytest.fixture
def native(tmp_path, monkeypatch):
    settings = Settings(_env_file=None, deployment_profile='personal_desktop',
                        storage_root=tmp_path/'storage', memory_root=tmp_path/'memory',
                        secret_provider='environment',master_key='test-native-mcp-master-key', sandbox_enabled=False)
    engine = create_engine(f"sqlite:///{(tmp_path/'native.db').as_posix()}")
    with engine.begin() as schema_connection:
        # Batch fixture DDL; application operations keep their normal durability.
        schema_connection.exec_driver_sql("BEGIN")
        Base.metadata.create_all(schema_connection)
    monkeypatch.setattr(shell, '_login', None)
    monkeypatch.setattr(shell, '_prompted', shell.deque(maxlen=256))
    monkeypatch.setattr('app.services.mcp_skills.DockerStdioMCPRunner',
                        lambda *a, **kw: pytest.fail('Native MCP must not construct Docker'))
    with Session(engine) as db:
        user = ensure_desktop_owner(db, settings)
        auth = AuthSession(id='native-mcp-login', user_id=user.id, tenant_id=user.tenant_id,
                           token_hash='synthetic-only', expires_at=utc_now()+timedelta(hours=1))
        db.add(auth); db.commit()
        profile = tmp_path/'profile'; profile.mkdir()
        shell.register_login(auth.id, profile)
        principal = Principal(user_id=user.id, username=user.username, tenant_id=user.tenant_id, session_id=auth.id)
        workspace = db.get(Workspace, 'admin-workspace')
        manager = MCPAndSkillService(db, workspace.id, user.id, settings, workspace=workspace, principal=principal)
        server = manager.create_server(MCPServerCreateRequest(server_key='native-proof', display_name='Native proof',
            source='test', version='1', transport='stdio', agent_auto_invoke=True,
            manifest={'identity':'native-proof','requested_tools':['proof'], 'permissions':[]}))
        script = tmp_path/'server with spaces.py'; script.write_text(SERVER, encoding='utf-8')
        yield manager, server, script, profile
    engine.dispose()


def register(native, env=None):
    from app.services import desktop_mcp
    manager, server, script, _ = native
    return desktop_mcp.register(manager, server.id, command=['python','-u',str(script)],
                                cwd=str(script.parent), environment=env or {})


def approve(native):
    manager, server, *_ = native
    manager.approve_stdio_launch_spec(server.id, expected_hash=server.launch_spec_hash)


def test_simple_stdio_registration_discovers_and_invokes_without_manifest(native, monkeypatch):
    manager, _, script, _ = native
    monkeypatch.setattr(shell, '_approve', lambda *_: True)
    server = manager.create_server(MCPServerCreateRequest(
        display_name='本机工具', transport='stdio', command=['python', '-u', str(script)]))
    assert server.launch_spec_hash, server.last_error
    manager.approve_stdio_launch_spec(server.id, expected_hash=server.launch_spec_hash)
    manager.refresh_server(server.id)
    assert server.requested_tools == ['proof']
    manager.authorize_server(server.id, PermissionDecisionRequest(decision='always', permissions=server.required_permissions))
    assert manager._agent_mcp_function_name(server.id, 'proof') in {
        entry['function']['name'] for entry in manager.agent_tool_definitions()
    }
    result = manager.invoke_mcp(server.id, MCPInvokeRequest(tool_name='proof'))
    assert result.result_json['content'][0]['text'].startswith('NATIVE:')


@pytest.mark.skipif(os.name == 'nt', reason='POSIX process-group cleanup')
def test_native_mcp_session_reaps_server_process_on_posix(native, monkeypatch):
    manager, server, *_ = native
    monkeypatch.setattr(shell, '_approve', lambda *_: True)
    register(native, {'PROOF_SECRET': 'synthetic-native-secret'})
    approve(native)
    manager.refresh_server(server.id)
    manager.authorize_server(server.id, PermissionDecisionRequest(
        decision='always', permissions=server.required_permissions, reason='test'))
    result = manager.invoke_mcp(server.id, MCPInvokeRequest(tool_name='proof', arguments={}))
    server_pid = int(result.result_json['content'][0]['text'].rsplit(':', 1)[-1])
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        try:
            os.kill(server_pid, 0)
        except ProcessLookupError:
            break
        time.sleep(0.05)
    else:
        pytest.fail('MCP session left its server process running after completion')


def test_native_registration_is_inert_encrypted_and_approved_by_exact_hash(native, monkeypatch):
    manager, server, script, profile = native
    monkeypatch.setattr(shell, '_approve', lambda *a: pytest.fail('Registration must not execute'))
    register(native, {'PROOF_SECRET':'synthetic-native-secret'})
    assert server.runner_image_digest is None and server.launch_status == 'unapproved'
    assert not manager._adapter(server).available
    files = list((profile/'mcp-native').glob('*.json'))
    assert len(files) == 1 and 'synthetic-native-secret' not in files[0].read_text()
    view = manager.server_view_data(server)
    assert view['native_launch']['environment_names'] == ['PROOF_SECRET']
    assert 'synthetic-native-secret' not in json.dumps(view['native_launch'])
    with pytest.raises(AppError): manager.approve_stdio_launch_spec(server.id, expected_hash='0'*64)
    with pytest.raises(AppError): manager.approve_stdio_launch_spec(server.id)
    approve(native)
    assert server.launch_status == 'approved'


def test_selected_native_paths_are_never_accessed_in_request_thread(native, monkeypatch):
    from app.services import desktop_mcp
    manager, server, script, profile = native
    monkeypatch.setattr(shell, '_approve', lambda *_: True)
    root = script.parent
    with monkeypatch.context() as patch:
        for name in ('resolve','stat','is_dir','is_file','open','mkdir','unlink'):
            original = getattr(Path, name)
            def guarded(path, *args, _original=original, **kwargs):
                if path == root or path.is_relative_to(root):
                    pytest.fail('Native MCP selected-path I/O must stay in a supervised worker')
                return _original(path, *args, **kwargs)
            patch.setattr(Path, name, guarded)
        register(native, {'PROOF_SECRET':'synthetic-private-value'})
        assert desktop_mcp.metadata(manager, server)['environment_names'] == ['PROOF_SECRET']
        approve(native)
        assert manager.refresh_server(server.id).tools[0]['name'] == 'proof'
        manager.delete_server(server.id)
    assert not list((profile/'mcp-native').glob('*.json'))


def test_same_path_directory_replacement_during_consent_is_rejected(native, monkeypatch):
    manager, server, script, profile = native
    cwd = script.parent/'selected-directory'
    cwd.mkdir()
    from app.services import desktop_mcp
    desktop_mcp.register(manager, server.id, command=['python','-u',str(script)], cwd=str(cwd), environment={})
    approve(native)
    def confirm(*args):
        cwd.rename(script.parent/'original-directory')
        cwd.mkdir()
        return True
    monkeypatch.setattr(shell, '_approve', confirm)
    monkeypatch.setattr(desktop_mcp, 'execute_native', lambda *a, **kw: pytest.fail('A replaced cwd must not execute'))
    with pytest.raises(AppError): manager.refresh_server(server.id)
    assert server.current_snapshot_id is None


def test_configuration_updates_fail_busy_without_overwriting_or_deleting(native, monkeypatch):
    from app.services import desktop_file_io, desktop_mcp
    import threading
    manager, server, _, profile = native
    register(native); approve(native)
    path = next((profile/'mcp-native').glob('*.json'))
    original, expected_hash = path.read_bytes(), server.launch_spec_hash
    ready, release = threading.Event(), threading.Event()
    def hold():
        with desktop_mcp.configuration_update():
            ready.set()
            release.wait(10)
    thread = threading.Thread(target=hold, daemon=True)
    thread.start()
    assert ready.wait(2)
    monkeypatch.setattr(desktop_file_io, 'mcp_request', lambda *a, **kw: pytest.fail('Busy configuration must not start I/O'))
    try:
        for change in (lambda: register(native), lambda: manager.delete_server(server.id)):
            with pytest.raises(AppError) as error: change()
            assert error.value.code == 'desktop_mcp_configuration_busy'
        assert path.read_bytes() == original and server.launch_spec_hash == expected_hash
        assert manager.require_server(server.id).launch_status == 'approved'
    finally:
        release.set()
        thread.join(2)
    assert not thread.is_alive()


def test_native_real_discovery_and_allow_once_invocation_share_one_confirmation(native, monkeypatch):
    manager, server, *_ = native
    register(native, {'PROOF_SECRET':'synthetic-native-secret'}); approve(native)
    approvals=[]
    monkeypatch.setattr(shell, '_approve', lambda *a: approvals.append(a) or True)
    snapshot = manager.refresh_server(server.id)
    assert snapshot.tools[0]['name'] == 'proof'
    manager.authorize_server(server.id, PermissionDecisionRequest(decision='allow_once', permissions=server.required_permissions, reason='test'))
    approvals.clear()
    result = manager.invoke_mcp(server.id, MCPInvokeRequest(tool_name='proof', arguments={}))
    assert result.status == 'succeeded'
    assert result.result_json['content'][0]['text'].startswith('NATIVE:[REDACTED]:')
    assert len(approvals) == 1, 'One reviewed operation must not prompt separately for probe and call'
    assert 'synthetic-native-secret' not in str(approvals)
    assert not server.enabled, 'allow_once remains consumed'


@pytest.mark.parametrize('state', ['expired', 'revoked', 'deleted'])
def test_web_session_change_during_consent_does_not_disable_native_mcp(native, monkeypatch, state):
    manager, server, *_ = native
    register(native); approve(native)
    changed = []
    def confirm(*args):
        if not changed:
            session = manager.db.get(AuthSession, manager.principal.session_id)
            if state == 'expired':
                session.expires_at = utc_now() - timedelta(days=1)
            elif state == 'revoked':
                session.revoked_at = utc_now()
            else:
                manager.db.delete(session)
            manager.db.commit()
            changed.append(state)
        return True
    monkeypatch.setattr(shell, '_approve', confirm)
    snapshot = manager.refresh_server(server.id)
    assert changed == [state] and snapshot.tools[0]['name'] == 'proof'
    manager.authorize_server(server.id, PermissionDecisionRequest(
        decision='always', permissions=server.required_permissions, reason='test'))
    result = manager.invoke_mcp(server.id, MCPInvokeRequest(tool_name='proof', arguments={}))
    assert result.status == 'succeeded', result
    assert result.result_json['content'][0]['text'].startswith('NATIVE:')


@pytest.mark.parametrize('change', ['host','launch','revoke','manifest'])
def test_rechecks_identity_and_configuration_after_consent(native, monkeypatch, change):
    manager, server, *_ = native
    register(native); approve(native)
    def confirm(*args):
        if change == 'host': monkeypatch.setattr(shell, '_login', None)
        elif change == 'launch': server.launch_spec_hash='f'*64
        elif change == 'manifest': server.manifest_hash='f'*64
        else: manager.revoke_server(server.id, 'test')
        manager.db.commit()
        return True
    monkeypatch.setattr(shell, '_approve', confirm)
    monkeypatch.setattr('app.services.desktop_mcp.execute_native', lambda *a, **kw: pytest.fail('Changed consent must not execute'))
    with pytest.raises(AppError): manager.refresh_server(server.id)


def test_cloud_cannot_register_or_run_native_specs(native, monkeypatch):
    from app.services import desktop_mcp
    manager, server, *_ = native
    register(native); approve(native)
    manager.settings=manager.settings.model_copy(update={'deployment_profile':'team'})
    with pytest.raises(AppError): register(native)
    assert desktop_mcp.metadata(manager, server) is None
    assert not manager._adapter(server).available


def test_native_tampering_is_denied_without_confirmation(native, monkeypatch):
    manager, server, _, profile = native
    register(native); approve(native)
    path=next((profile/'mcp-native').glob('*.json'))
    path.write_text('{}')
    monkeypatch.setattr(shell, '_approve', lambda *a: pytest.fail('Tampered launch must not prompt'))
    with pytest.raises(AppError): manager.refresh_server(server.id)


def test_deleting_server_removes_encrypted_native_configuration(native):
    manager,server,_,profile=native
    register(native,{'PROOF_SECRET':'synthetic-deleted-secret'})
    assert list((profile/'mcp-native').glob('*.json'))
    manager.delete_server(server.id)
    assert not list((profile/'mcp-native').glob('*.json'))


def test_denial_is_not_reprompted_in_same_agent_turn(native, monkeypatch):
    manager, server, *_ = native
    register(native); approve(native)
    manager.native_mcp_agent_call=True; manager.native_mcp_turn_id='interactive-turn'
    approvals=[]
    monkeypatch.setattr(shell, '_approve', lambda *a: approvals.append(a) and False)
    for _ in range(2):
        with pytest.raises(AppError): manager.refresh_server(server.id)
    assert len(approvals)==1


def test_native_background_calls_never_prompt(native, monkeypatch):
    manager, server, *_ = native
    register(native); approve(native)
    manager.native_mcp_agent_call=True; manager.native_mcp_turn_id=None
    monkeypatch.setattr(shell, '_approve', lambda *a: pytest.fail('Background execution must not prompt'))
    with pytest.raises(AppError): manager.refresh_server(server.id)


def test_native_discovery_cannot_publish_a_snapshot_after_revocation(native,monkeypatch):
    manager,server,*_=native
    register(native);approve(native)
    monkeypatch.setattr(shell,'_approve',lambda *a:True)
    def execute(*args,**kwargs):
        manager.revoke_server(server.id,'during-execution')
        return {'result':{'protocol_version':'2025-11-25','server_identity':{},'capabilities':{},
                          'tools':[],'resources':[],'prompts':[]}}
    monkeypatch.setattr('app.services.desktop_mcp.execute_native',execute)
    with pytest.raises(AppError): manager.refresh_server(server.id)
    assert server.current_snapshot_id is None


def _alive(pid):
    if os.name != 'nt':
        state = subprocess.run(['/bin/ps', '-o', 'state=', '-p', str(pid)], capture_output=True, text=True)
        if state.returncode != 0:
            return False
        return not state.stdout.strip().startswith('Z')
    import ctypes
    import ctypes.wintypes as wt
    kernel=ctypes.WinDLL('kernel32',use_last_error=True)
    kernel.OpenProcess.argtypes=[wt.DWORD,wt.BOOL,wt.DWORD];kernel.OpenProcess.restype=wt.HANDLE
    kernel.GetExitCodeProcess.argtypes=[wt.HANDLE,ctypes.POINTER(wt.DWORD)]
    kernel.CloseHandle.argtypes=[wt.HANDLE]
    handle=kernel.OpenProcess(0x1000,False,pid)
    if not handle: return False
    try:
        code=wt.DWORD()
        return bool(kernel.GetExitCodeProcess(handle,ctypes.byref(code))) and code.value==259
    finally: kernel.CloseHandle(handle)


def test_real_native_session_terminates_descendants_holding_output(tmp_path):
    from app.services.desktop_mcp import execute_native
    code=SERVER.replace("elif method=='tools/call': r=", "elif method=='tools/call':\n  import subprocess\n  child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)'])\n  r=")
    code=code.replace("str(os.getpid())", "str(child.pid)")
    script=tmp_path/'child.py';script.write_text(code)
    response=execute_native([sys.executable,'-u',str(script)],
        {'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'proof','arguments':{}}},
        cwd=tmp_path,environment={},timeout=5,max_bytes=65536)
    pid=int(response['result']['content'][0]['text'].split(':')[-1])
    import time
    for _ in range(30):
        if not _alive(pid): break
        time.sleep(.1)
    assert not _alive(pid), 'Job Object must stop descendants before joining output readers'


def test_real_native_stalled_input_has_a_hard_deadline(tmp_path):
    from app.services.desktop_mcp import execute_native
    import time
    started=time.monotonic()
    with pytest.raises(TimeoutError):
        execute_native([sys.executable,'-c','import time; time.sleep(60)'],
            {'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'data':'x'*65536}},
            cwd=tmp_path,environment={},timeout=.3,max_bytes=65536)
    assert time.monotonic()-started<7


def test_native_protocol_output_limit_is_bounded(tmp_path):
    from app.services.desktop_mcp import execute_native
    with pytest.raises(ValueError):
        execute_native([sys.executable,'-u','-c',"print('x'*100000,flush=True)"],
            {'jsonrpc':'2.0','id':1,'method':'learngraph/discover','params':{}},
            cwd=tmp_path,environment={},timeout=5,max_bytes=4096)


def test_native_resolver_never_passes_batch_arguments_to_cmd():
    from app.services.desktop_mcp import _resolve
    with pytest.raises(AppError): _resolve(['npx.cmd','-y','not-installed'])
    with pytest.raises(AppError): _resolve(['missing-native-command.cmd','&','echo','unsafe'])


def test_capabilities_never_probe_docker_on_native_host(native):
    manager,*_=native
    stdio=next(c for c in manager.transport_capabilities(manager.settings) if c['transport']=='stdio')
    assert stdio['available'] and 'executes automatically' in stdio['reason']
    assert 'user filesystem and network permissions' in stdio['reason']


def test_real_native_node_stdio_uses_argv_without_a_shell(tmp_path):
    import shutil
    from app.services.desktop_mcp import _resolve, execute_native
    if not shutil.which('node.exe'):
        pytest.skip('Node.js must be installed separately')
    script=tmp_path/'server with spaces.cjs'
    script.write_text('''const readline=require('node:readline');
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 const r=m.method==='server/discover'
  ? {supportedVersions:['2026-07-28'],capabilities:{tools:{}},_meta:{'io.modelcontextprotocol/serverInfo':{name:'native-node'}}}
  : {content:[{type:'text',text:'REAL-NATIVE-NODE'}]};
 console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:r}));
});''')
    result=execute_native(_resolve(['node.exe',str(script)]),
        {'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'proof','arguments':{}}},
        cwd=tmp_path,environment={},timeout=5,max_bytes=65536)
    assert result['result']['content'][0]['text']=='REAL-NATIVE-NODE'


def _stall_worker(monkeypatch, tmp_path, target):
    from app.services import desktop_file_io, desktop_mcp
    worker = Path(desktop_mcp.__file__).with_name('desktop_mcp_worker.py')
    marker = tmp_path/'stalled-owned-child'
    helper = tmp_path/'stalled-native-mcp.py'
    helper.write_text('import json,os,runpy,subprocess,sys,time\nfrom pathlib import Path\n'
        f'sys.path.insert(0,{str(worker.parents[2])!r})\nworker=runpy.run_path({str(worker)!r})\n'
        'def stalled(*args,**kwargs):\n'
        " child=subprocess.Popen([sys.executable,'-c','import time;time.sleep(90)'])\n"
        f' Path({str(marker)!r}).write_text(str(child.pid))\n time.sleep(90)\n'
        f"worker['_prepare'].__globals__[{target!r}]=stalled\n"
        "value=worker['dispatch'](json.loads(sys.stdin.buffer.readline()))\n"
        "print(json.dumps({'ok':True,'value':value,'size':0}),flush=True)\n", encoding='utf-8')
    original = desktop_file_io._worker_command
    monkeypatch.setattr(desktop_file_io, '_worker_command', lambda selected=None:
        original(helper if selected and selected.name == 'desktop_mcp_worker.py' else selected))
    request = desktop_mcp._private_request
    monkeypatch.setattr(desktop_mcp, '_private_request', lambda manager, server, action, **kwargs:
        request(manager, server, action, **{**kwargs, 'timeout': 3}))
    return marker


def test_stalled_native_preparation_stops_its_job_without_prompting(native, monkeypatch, tmp_path):
    import time
    manager, server, *_ = native
    register(native); approve(native)
    marker = _stall_worker(monkeypatch, tmp_path, '_resolve')
    monkeypatch.setattr(shell, '_approve', lambda *_: pytest.fail('Stalled preparation must never prompt'))
    started = time.monotonic()
    with pytest.raises(AppError) as error: manager.refresh_server(server.id)
    assert time.monotonic() - started < 8
    assert marker.exists(), error.value.message
    assert not _alive(int(marker.read_text()))
    assert server.current_snapshot_id is None


def test_stalled_secret_lookup_is_bounded_and_does_not_erase_registration(native, monkeypatch, tmp_path):
    from app.services import desktop_mcp
    import time
    manager, server, _, profile = native
    register(native, {'PROOF_SECRET':'synthetic-never-public'}); approve(native)
    path = next((profile/'mcp-native').glob('*.json'))
    original = path.read_bytes()
    marker = _stall_worker(monkeypatch, tmp_path, '_settings')
    started = time.monotonic()
    metadata = desktop_mcp.metadata(manager, server)
    assert time.monotonic() - started < 8
    assert metadata['configuration_error'] == 'desktop_mcp_preparation_timeout'
    assert metadata['environment_names'] == [] and 'synthetic-never-public' not in json.dumps(metadata)
    assert path.read_bytes() == original and server.launch_status == 'approved'
    assert marker.exists() and not _alive(int(marker.read_text()))


@pytest.mark.parametrize('change', ['host', 'grant'])
def test_live_native_mcp_revocation_stops_before_a_delayed_side_effect(native, monkeypatch, tmp_path, change):
    from app.services import desktop_mcp
    from app.domain.extension_models import MCPServer
    from app.providers.ports.mcp import MCPTransportFailure
    import time
    manager, server, script, _ = native
    marker, side_effect = tmp_path/'rpc-started', tmp_path/'must-not-finish'
    code = SERVER.replace("elif method=='tools/call': r=", "elif method=='tools/call':\n  from pathlib import Path\n  import time\n"
        f"  Path({str(marker)!r}).write_text(str(os.getpid()))\n  time.sleep(15)\n  Path({str(side_effect)!r}).write_text('unsafe')\n  r=")
    script.write_text(code, encoding='utf-8')
    register(native); approve(native)
    monkeypatch.setattr(shell, '_approve', lambda *_: True)
    actual, changed = desktop_mcp.execute_native, []
    def execute(*args, **kwargs):
        check = kwargs['cancel_check']
        def revoke():
            if not changed and marker.exists():
                if change == 'host':
                    monkeypatch.setattr(shell, '_login', None)
                else:
                    with Session(manager.db.get_bind()) as other:
                        record = other.get(MCPServer, server.id)
                        record.authorization_generation += 1
                        record.launch_status = 'unapproved'
                        other.commit()
                changed.append(True)
            return check()
        return actual(*args, **{**kwargs, 'cancel_check': revoke})
    monkeypatch.setattr(desktop_mcp, 'execute_native', execute)
    started = time.monotonic()
    with pytest.raises(MCPTransportFailure):
        desktop_mcp.NativeMCPAdapter(manager, server, 20_000).call_tool('proof', {})
    assert changed and time.monotonic() - started < 8
    assert not _alive(int(marker.read_text())) and not side_effect.exists()


@pytest.mark.skipif(os.name != 'nt', reason='Windows long-path cwd')
def test_mcp_python_inherits_the_selected_long_directory(tmp_path):
    from app.services.desktop_mcp import execute_native
    root = tmp_path
    while len(str(root)) < 260:
        root /= 'long-segment-' * 3
    Path('\\\\?\\'+str(root)).mkdir(parents=True)
    assert len(str(root))>=260
    script=tmp_path/'long-cwd-server.py'
    expression='str(os.path.samefile(os.getcwd(),'+repr('\\\\?\\'+str(root))+'))'
    script.write_text(SERVER.replace("'NATIVE:'+os.environ.get('PROOF_SECRET','missing')+':'+str(os.getpid())",expression),encoding='utf-8')
    # NTFS volumes may disable 8.3 names. In that case the launcher must
    # reject this path explicitly instead of using a different directory.
    from app.services.desktop_file_worker import command_directory, FileFailure
    try:
        command_directory(sys.executable, str(root))
    except FileFailure as exc:
        assert exc.code == 'desktop_working_directory_too_long'
        with pytest.raises(AppError) as error:
            execute_native([sys.executable, '-u', str(script)],
                           {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'},
                           cwd=root, environment={}, timeout=5, max_bytes=65536)
        assert error.value.code == exc.code
        return
    result=execute_native([sys.executable,'-u',str(script)],
        {'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'proof','arguments':{}}},
        cwd=root,environment={},timeout=5,max_bytes=65536)
    assert result['result']['content'][0]['text']=='True'


@pytest.mark.skipif(os.name != 'nt', reason='Windows CMD cwd')
def test_mcp_cmd_rejects_a_long_cwd_before_program_start(tmp_path):
    from app.services.desktop_mcp import execute_native
    from app.services.desktop_shell import _system_directory
    root = tmp_path
    while len(str(root)) < 260:
        root /= 'long-segment-' * 3
    Path('\\\\?\\'+str(root)).mkdir(parents=True)
    with pytest.raises(AppError) as error:
        execute_native([str(_system_directory()/'cmd.exe'),'/D','/C','echo must-not-start'],
            {'jsonrpc':'2.0','id':1,'method':'learngraph/discover','params':{}},
            cwd=root,environment={},timeout=5,max_bytes=65536)
    assert error.value.code=='desktop_cmd_cwd_unsupported'


def test_metadata_list_uses_one_worker_and_never_caches_execution_state(native, monkeypatch):
    from app.services import desktop_file_io, desktop_mcp
    manager, server, script, profile = native
    register(native, {'PROOF_SECRET':'synthetic-first-private'})
    other = manager.create_server(MCPServerCreateRequest(server_key='second-native',display_name='Second',source='test',
        version='1',transport='stdio',manifest={'identity':'second-native','requested_tools':['proof'],'permissions':[]}))
    desktop_mcp.register(manager,other.id,command=['python','-u',str(script)],cwd=str(script.parent),
        environment={'SECOND_KEY':'synthetic-second-private'})
    desktop_mcp._path(manager,other).write_text('{}',encoding='utf-8')
    calls=[]
    actual=desktop_file_io.mcp_request
    def request(payload,**kwargs):
        calls.append(payload['action'])
        return actual(payload,**kwargs)
    monkeypatch.setattr(desktop_file_io,'mcp_request',request)
    with desktop_mcp.metadata_batch(manager,[server,other]):
        first=desktop_mcp.metadata(manager,server)
        second=desktop_mcp.metadata(manager,other)
        assert desktop_mcp.metadata(manager,server)==first
    assert calls==['metadata_batch']
    assert first['environment_names']==['PROOF_SECRET'] and second['configuration_error']
    assert 'synthetic-first-private' not in json.dumps([first,second])
    assert 'synthetic-second-private' not in json.dumps([first,second])
    desktop_mcp.metadata(manager,server)
    assert calls==['metadata_batch','metadata']
