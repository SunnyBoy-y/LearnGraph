"""Real native Skill runs use disposable data and stub only GUI consent."""
from datetime import timedelta
import json
import os
import sys
import shutil
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.database import Base
from app.core.security import Principal
from app.domain.models import AuthSession, ChatSession, Project, Workspace, utc_now
from app.domain.schemas.extensions import PermissionDecisionRequest, SkillPackageCreateRequest, SkillSandboxRunRequest
from app.services import desktop_platform, desktop_preparation, desktop_shell as shell, skill_sandbox_run
from app.core.errors import AppError
from app.services.agent_runtime import AgentToolRuntime
from app.services.desktop_identity import ensure_desktop_owner
from app.services.mcp_skills import MCPAndSkillService
from app.services.skill_package import SkillPackageService

pytestmark = pytest.mark.skipif(os.name != 'nt' and sys.platform != 'darwin', reason='Native desktop host (Windows or macOS)')



@pytest.fixture
def native(tmp_path, monkeypatch):
    settings = Settings(_env_file=None, deployment_profile='personal_desktop',
                        storage_root=tmp_path/'storage', memory_root=tmp_path/'memory', sandbox_enabled=False)
    engine = create_engine(f"sqlite:///{(tmp_path/'native.db').as_posix()}")
    with engine.begin() as schema_connection:
        # Batch fixture DDL; application operations keep their normal durability.
        schema_connection.exec_driver_sql("BEGIN")
        Base.metadata.create_all(schema_connection)
    monkeypatch.setattr(shell, '_login', None)
    monkeypatch.setattr(shell, '_prompted', shell.deque(maxlen=256))
    monkeypatch.setattr(skill_sandbox_run, 'SandboxAgentWorkspaceService',
                        lambda *a, **kw: pytest.fail('Native Skill runs must never construct Docker'))
    with Session(engine) as db:
        user = ensure_desktop_owner(db, settings)
        auth = AuthSession(id='native-skill-login', user_id=user.id, tenant_id=user.tenant_id,
                           token_hash='synthetic-only', expires_at=utc_now()+timedelta(hours=1))
        db.add_all([auth, ChatSession(id='native-skill-chat', workspace_id='admin-workspace', title='Native proof')])
        db.commit()
        profile = tmp_path/'profile'
        profile.mkdir()
        shell.register_login(auth.id, profile)
        principal = Principal(user_id=user.id, username=user.username, tenant_id=user.tenant_id, session_id=auth.id)
        workspace = db.get(Workspace, 'admin-workspace')
        packages = SkillPackageService(db, workspace.id, user.id, settings)
        skill = packages.create_package(SkillPackageCreateRequest(skill_key='native-proof', name='Native proof', source='test'))
        code = (b"from pathlib import Path\nimport os\nfrom helper import label\n"
                b"raw=Path('assets/raw.bin').read_bytes()\n"
                b"out=Path(os.environ['LEARNGRAPH_OUTPUT_DIR']);out.mkdir(exist_ok=True)\n"
                b"(out/'proof.txt').write_text(label+':'+raw.hex())\n"
                b"print('ORIGINAL:'+label+':'+raw.hex())\n")
        for path, data in [('scripts/run.py', code), ('helper.py', b"label='native-helper'\n"), ('assets/raw.bin', b'\x00\xff\x80')]:
            packages._write_file_bytes(skill, path, data, invalidate=False)
        packages._recompute_package_state(skill)
        db.commit()
        manager = MCPAndSkillService(db, workspace.id, user.id, settings, workspace=workspace, principal=principal)
        manager.authorize_skill(skill.id, PermissionDecisionRequest(decision='always', permissions=list(skill.required_permissions), reason='test'))
        yield db, settings, workspace, principal, skill, manager, code, profile
    engine.dispose()


def service(native):
    db, settings, workspace, principal, *_ = native
    return skill_sandbox_run.SkillSandboxRunService(db, workspace.id, principal.user_id, settings,
                                                   workspace=workspace, principal=principal)


def test_original_package_bytes_run_without_docker(native, monkeypatch):
    *_, skill, manager, code, profile = native
    approvals = []
    monkeypatch.setattr(shell, '_approve', lambda *args: approvals.append(args) or True)
    runner = service(native)
    result = runner.run(skill.id, SkillSandboxRunRequest(script_path='scripts/run.py', chat_session_id='native-skill-chat'), require_authorization=True)
    assert result.runtime_mode == desktop_platform.runtime_mode() and result.status == 'succeeded', result
    root = profile/'terminal-workspace'
    assert (root/result.package_root/'scripts/run.py').read_bytes() == code
    assert (root/'outputs/proof.txt').read_text() == 'native-helper:00ff80'
    assert 'ORIGINAL:native-helper:00ff80' in result.stdout_summary
    assert len(approvals) == 1 and approvals[0][1] == root/result.package_root
    invocation=runner.refresh_invocation(result.invocation_id)
    assert invocation.status == 'succeeded'
    invocation.status='running'
    invocation.finished_at=None
    invocation.result_json={'chat_session_id':'native-skill-chat','runtime_mode':desktop_platform.runtime_mode()}
    runner.db.commit()
    interrupted=runner.refresh_invocation(result.invocation_id)
    assert interrupted.status=='failed' and interrupted.error_code=='desktop_skill_interrupted'
    assert interrupted.result_json['status']=='failed'


def test_native_run_never_reads_package_or_selected_disk_in_parent(native, monkeypatch):
    *_, skill, manager, code, profile = native
    monkeypatch.setattr(shell, '_approve', lambda *_: True)
    runner = service(native)
    monkeypatch.setattr(runner, '_script_bytes', lambda *a: pytest.fail('No parent script reads'))
    monkeypatch.setattr(runner, 'package_files', lambda *a: pytest.fail('No parent package reads'))
    monkeypatch.setattr(runner.blobs, 'read_bytes', lambda *a, **kw: pytest.fail('No parent blob reads'))
    with monkeypatch.context() as patch:
        for name in ('resolve','is_dir','is_file','mkdir','stat'):
            original = getattr(Path, name)
            def guarded(path, *args, _original=original, **kwargs):
                if path == profile or path.is_relative_to(profile):
                    pytest.fail('Selected disk I/O must stay in a supervised worker')
                return _original(path, *args, **kwargs)
            patch.setattr(Path, name, guarded)
        result = runner.run(skill.id, SkillSandboxRunRequest(script_path='scripts/run.py', chat_session_id='native-skill-chat'), require_authorization=True)
    assert result.status == 'succeeded' and 'native-helper:00ff80' in result.stdout_summary


@pytest.mark.parametrize('change', ['host','grant','version'])
def test_changes_during_real_package_staging_prevent_launch(native, monkeypatch, change):
    from app.services import desktop_file_io
    db, settings, workspace, principal, skill, manager, code, profile = native
    original = desktop_file_io.request
    def stage(payload, **kwargs):
        result = original(payload, **kwargs)
        if payload['action'] == 'stage_skill':
            if change == 'host': monkeypatch.setattr(shell, '_login', None)
            elif change == 'grant': manager.revoke_skill(skill.id, 'changed-during-staging')
            else: skill.content_hash = 'changed-during-staging'
            db.commit()
        return result
    monkeypatch.setattr(desktop_file_io, 'request', stage)
    monkeypatch.setattr(shell, '_approve', lambda *_: True)
    monkeypatch.setattr('app.services.desktop_commands.run_command', lambda *a, **kw: pytest.fail('Changed authorization must not launch'))
    runner = service(native)
    result = runner.run(skill.id, SkillSandboxRunRequest(script_path='scripts/run.py', chat_session_id='native-skill-chat'), require_authorization=True)
    assert result.status == ('unavailable' if change == 'host' else 'failed')
    assert result.error_code == {'host':'desktop_skill_unavailable','grant':'agent_tool_not_authorized','version':'skill_package_version_changed'}[change]
    assert not (profile/'terminal-workspace/outputs/proof.txt').exists()
    assert runner.refresh_invocation(result.invocation_id).status == 'failed'


def test_stalled_package_source_has_a_hard_deadline_and_never_executes(native, monkeypatch, tmp_path):
    from app.services import desktop_file_io
    import time
    *_, skill, manager, code, profile = native
    worker = desktop_file_io._helper_path()
    stalled = tmp_path/'stalled-skill-source.py'
    stalled.write_text('import runpy,sys,json,time\nfrom contextlib import contextmanager\n'
        f'worker=runpy.run_path({str(worker)!r})\n'
        '@contextmanager\ndef source(*args):\n time.sleep(90)\n yield iter(())\n'
        "worker['stage_skill'].__globals__['stored_source']=source\n"
        "worker['dispatch'](json.loads(sys.stdin.buffer.readline()))\n", encoding='utf-8')
    original = desktop_file_io.request
    def request(payload, **kwargs):
        if payload['action'] != 'stage_skill': return original(payload, **kwargs)
        with monkeypatch.context() as patch:
            patch.setattr(desktop_file_io, '_helper_path', lambda: stalled)
            return original(payload, **{**kwargs,'timeout':.5})
    monkeypatch.setattr(desktop_file_io, 'request', request)
    monkeypatch.setattr(shell, '_approve', lambda *_: True)
    monkeypatch.setattr('app.services.desktop_commands.run_command', lambda *a, **kw: pytest.fail('Incomplete package must never run'))
    runner = service(native)
    started = time.monotonic()
    result = runner.run(skill.id, SkillSandboxRunRequest(script_path='scripts/run.py', chat_session_id='native-skill-chat'), require_authorization=True)
    assert result.status == 'failed' and result.error_code == 'native_file_timeout', result
    assert time.monotonic() - started < 12
    assert not (profile/'terminal-workspace'/result.package_root).exists()
    assert runner.refresh_invocation(result.invocation_id).status == 'failed'


def test_grant_change_at_fast_skill_exit_does_not_publish_output(native, monkeypatch):
    *_, skill, manager, code, profile = native
    monkeypatch.setattr(shell, '_approve', lambda *_: True)
    def run(*args, **kwargs):
        manager.revoke_skill(skill.id, 'fast-exit-revocation')
        manager.db.commit()
        return {'exit_code':0,'output':'must-not-be-published','timed_out':False,'truncated':False}
    monkeypatch.setattr('app.services.desktop_commands.run_command', run)
    runner = service(native)
    result = runner.run(skill.id, SkillSandboxRunRequest(script_path='scripts/run.py', chat_session_id='native-skill-chat'), require_authorization=True)
    assert result.error_code == 'agent_tool_not_authorized' and not result.stdout_summary
    assert 'must-not-be-published' not in json.dumps(runner.refresh_invocation(result.invocation_id).result_json)


@pytest.mark.parametrize('change', ['host','grant','version'])
def test_authorization_changes_during_execution_stop_the_owned_job(native, monkeypatch, change):
    from app.services import desktop_commands
    from app.domain.extension_models import ExtensionPermissionGrant, SkillRecord
    db, settings, workspace, principal, skill, manager, code, profile = native
    add_script(native, 'scripts/revoked.py', b'import os,time\nfrom pathlib import Path\n'
        b"root=Path(os.environ['LEARNGRAPH_WORKSPACE_ROOT']);(root/'started').write_text('ready')\n"
        b"time.sleep(6);(root/'must-not-finish').write_text('unsafe')\n")
    original = desktop_commands.run_command
    changed = []
    def run(*args, **kwargs):
        check = kwargs['cancel_check']
        def revoke():
            if not changed and (profile/'terminal-workspace/started').exists():
                with Session(db.get_bind()) as other:
                    if change == 'host': monkeypatch.setattr(shell, '_login', None)
                    elif change == 'version': other.get(SkillRecord, skill.id).content_hash = 'changed-during-run'
                    else:
                        grant = other.get(ExtensionPermissionGrant, manager._usable_grant('skill', skill.id, manager._skill_authorization_hash(skill)).id)
                        grant.status = 'revoked'
                        grant.revoked_at = utc_now()
                    other.commit()
                changed.append(True)
            return check()
        return original(*args, **{**kwargs,'cancel_check':revoke})
    monkeypatch.setattr(desktop_commands, 'run_command', run)
    monkeypatch.setattr(shell, '_approve', lambda *_: True)
    runner = service(native)
    result = runner.run(skill.id, SkillSandboxRunRequest(script_path='scripts/revoked.py', chat_session_id='native-skill-chat'), require_authorization=True)
    assert changed and result.status == 'failed', result
    assert result.error_code == ('agent_tool_not_authorized' if change == 'grant' else 'desktop_command_canceled')
    assert not (profile/'terminal-workspace/must-not-finish').exists()
    assert runner.refresh_invocation(result.invocation_id).status == 'failed'


def test_web_session_revocation_during_execution_does_not_stop_owned_job(native, monkeypatch):
    from app.services import desktop_commands
    db, settings, workspace, principal, skill, manager, code, profile = native
    root = profile / 'terminal-workspace'
    add_script(native, 'scripts/web-session.py', b'import os,time\nfrom pathlib import Path\n'
        b"root=Path(os.environ['LEARNGRAPH_WORKSPACE_ROOT']);(root/'started').write_text('ready')\n"
        b"time.sleep(.5);(root/'finished').write_text('completed');print('completed')\n")
    original, changed = desktop_commands.run_command, []
    def run(*args, **kwargs):
        check = kwargs['cancel_check']
        def revoke_web_session():
            if not changed and (root / 'started').exists():
                with Session(db.get_bind()) as other:
                    other.get(AuthSession, principal.session_id).revoked_at = utc_now()
                    other.commit()
                changed.append(True)
            return check()
        return original(*args, **{**kwargs, 'cancel_check': revoke_web_session})
    monkeypatch.setattr(desktop_commands, 'run_command', run)
    monkeypatch.setattr(shell, '_approve', lambda *_: True)
    runner = service(native)
    result = runner.run(skill.id, SkillSandboxRunRequest(
        script_path='scripts/web-session.py', chat_session_id='native-skill-chat'), require_authorization=True)
    assert changed and result.status == 'succeeded', result
    assert result.stdout_summary == 'completed'
    assert (root / 'finished').read_text() == 'completed'
    assert runner.refresh_invocation(result.invocation_id).status == 'succeeded'


def test_model_gets_native_skill_tool_without_container(native, monkeypatch):
    db, settings, workspace, principal, skill, manager, *_ = native
    monkeypatch.setattr(shell, '_approve', lambda *_: True)
    runtime = AgentToolRuntime(workspace_id=workspace.id, actor_id=principal.user_id, settings=settings,
                               extensions=manager, sandbox=None, sandbox_authorized=False, search_provider=None)
    definition = next(item for item in runtime.definitions(agent_mode_enabled=True, web_search_enabled=False)
                      if item['function']['name'] == 'lg_skill_run_script')
    assert desktop_platform.display_name() in definition['function']['description']
    text, meta, _ = runtime.execute({'id':'native-skill', 'function':{'name':'lg_skill_run_script',
        'arguments':json.dumps({'skill_key':skill.skill_key, 'script_path':'scripts/run.py'})}},
        allowed_domains=[], chat_session_id='native-skill-chat', source_message_id='interactive-turn',
        disclosed_tool_names={'lg_skill_run_script'})
    assert json.loads(text)['status'] == 'succeeded', text
    assert meta['status'] == 'completed'


def test_declined_run_never_stages_or_executes_and_is_not_reprompted(native, monkeypatch):
    *_, skill, manager, code, profile = native
    approvals = []
    monkeypatch.setattr(shell, '_approve', lambda *args: approvals.append(args) and False)
    monkeypatch.setattr('app.services.desktop_commands.run_command', lambda *a, **kw: pytest.fail('No unapproved code'))
    runner = service(native)
    payload = SkillSandboxRunRequest(script_path='scripts/run.py', chat_session_id='native-skill-chat')
    first = runner.run(skill.id, payload, require_authorization=True, native_turn_id='same-turn')
    second = runner.run(skill.id, payload, require_authorization=True, native_turn_id='same-turn')
    assert first.error_code == 'desktop_skill_declined'
    assert second.error_code == 'desktop_shell_already_requested'
    assert len(approvals) == 1
    assert list((profile/'terminal-workspace').iterdir()) == []


@pytest.mark.parametrize('state', ['expired', 'revoked', 'deleted'])
def test_web_session_change_during_confirmation_does_not_disable_native_skill(native, monkeypatch, state):
    db, settings, workspace, principal, skill, manager, code, profile = native
    changed = []
    def approve(*args):
        session = db.get(AuthSession, principal.session_id)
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
    runner = service(native)
    result = runner.run(skill.id, SkillSandboxRunRequest(
        script_path='scripts/run.py', chat_session_id='native-skill-chat'), require_authorization=True)
    assert changed == [state]
    assert result.status == 'succeeded' and result.runtime_mode == desktop_platform.runtime_mode(), result
    assert 'ORIGINAL:native-helper:00ff80' in result.stdout_summary
    assert (profile / 'terminal-workspace/outputs/proof.txt').read_text() == 'native-helper:00ff80'
    assert runner.refresh_invocation(result.invocation_id).status == 'succeeded'


@pytest.mark.parametrize('change', ['host', 'grant', 'version'])
def test_rechecks_consent_bound_identity_and_package(native, monkeypatch, change):
    db, settings, workspace, principal, skill, manager, code, profile = native
    def approve(*args):
        if change == 'host':
            monkeypatch.setattr(shell, '_login', None)
        elif change == 'grant':
            manager.revoke_skill(skill.id, 'test-revocation')
        else:
            skill.content_hash = 'changed-during-confirmation'
        db.commit()
        return True
    monkeypatch.setattr(shell, '_approve', approve)
    monkeypatch.setattr('app.services.desktop_commands.run_command', lambda *a, **kw: pytest.fail('Changed authorization must not execute'))
    result = service(native).run(skill.id, SkillSandboxRunRequest(script_path='scripts/run.py', chat_session_id='native-skill-chat'), require_authorization=True)
    expected = {'host':'desktop_skill_declined', 'grant':'agent_tool_not_authorized', 'version':'skill_package_version_changed'}
    assert result.error_code == expected[change], result
    assert list((profile/'terminal-workspace').iterdir()) == []


def test_background_or_stale_login_cannot_launch(native, monkeypatch):
    db, settings, workspace, principal, skill, manager, *_ = native
    from dataclasses import replace
    monkeypatch.setattr(shell, '_approve', lambda *a: pytest.fail('No background prompt'))
    runner = service(native)
    runner.principal = replace(principal, session_id='background-worker')
    with pytest.raises(AppError) as error:
        runner.run(skill.id, SkillSandboxRunRequest(script_path='scripts/run.py'))
    assert error.value.code == 'desktop_skill_unavailable'


def add_script(native, path, body):
    db, settings, workspace, principal, skill, manager, *_ = native
    packages = SkillPackageService(db, workspace.id, principal.user_id, settings)
    packages._write_file_bytes(skill, path, body, invalidate=False)
    packages._recompute_package_state(skill)
    db.commit()
    manager.authorize_skill(skill.id, PermissionDecisionRequest(decision='always', permissions=list(skill.required_permissions), reason='test'))


def test_workspace_cwd_and_clean_environment(native, monkeypatch):
    *_, skill, manager, code, profile = native
    add_script(native, 'scripts/cwd.py', b"import os\nfrom pathlib import Path\nPath('workspace.txt').write_text('local')\nprint(os.environ.get('LEARNGRAPH_MASTER_KEY','clean'))\nprint(Path.cwd()==Path(os.environ['LEARNGRAPH_WORKSPACE_ROOT']))\n")
    monkeypatch.setenv('LEARNGRAPH_MASTER_KEY', 'must-not-be-inherited')
    monkeypatch.setattr(shell, '_approve', lambda *a: True)
    result = service(native).run(skill.id, SkillSandboxRunRequest(script_path='scripts/cwd.py', cwd_mode='workspace', chat_session_id='native-skill-chat'), require_authorization=True)
    assert result.status == 'succeeded' and result.stdout_summary == 'clean\nTrue', result
    assert (profile/'terminal-workspace/workspace.txt').read_text() == 'local'


def test_python_timeout_returns_a_terminal_invocation(native, monkeypatch):
    *_, skill, manager, code, profile = native
    add_script(native, 'scripts/slow.py', b'import time\nprint("started",flush=True)\ntime.sleep(60)\n')
    monkeypatch.setattr(shell, '_approve', lambda *a: True)
    runner = service(native)
    result = runner.run(skill.id, SkillSandboxRunRequest(script_path='scripts/slow.py', timeout_seconds=1, chat_session_id='native-skill-chat'), require_authorization=True)
    assert result.status == 'failed' and result.timed_out and result.error_code == 'desktop_skill_timeout', result
    assert runner.refresh_invocation(result.invocation_id).status == 'failed'


def test_missing_node_does_not_prompt_or_fall_back_to_docker(native, monkeypatch):
    *_, skill, manager, code, profile = native
    add_script(native, 'scripts/run.mjs', b'console.log("native-node");\n')
    # macOS intentionally adds Homebrew to PATH; point the resolver at an empty
    # directory so this test does not depend on whether the runner has Node.
    empty = profile / 'empty-path'
    empty.mkdir()
    monkeypatch.setattr(desktop_preparation, 'runtime_request',
                        lambda script: {'runtime': 'node', 'search_path': str(empty)})
    monkeypatch.setattr(shell, '_approve', lambda *a: pytest.fail('Missing interpreter must not prompt'))
    result = service(native).run(skill.id, SkillSandboxRunRequest(script_path='scripts/run.mjs', chat_session_id='native-skill-chat'), require_authorization=True)
    assert result.status == 'unavailable' and result.error_code == 'desktop_node_unavailable'
    assert list((profile/'terminal-workspace').iterdir()) == []


def test_native_new_skill_template_matches_its_execution_environment(native):
    db, settings, workspace, principal, skill, manager, *_ = native
    packages = SkillPackageService(db, workspace.id, principal.user_id, settings)
    created = packages.create_package(SkillPackageCreateRequest(skill_key='desktop-sample', name='Desktop sample', with_sample_script=True))
    assert desktop_platform.display_name() in created.instructions_markdown and 'Docker' not in created.instructions_markdown
    assert b'hello from skill desktop' in packages.read_file(created.id, 'scripts/hello.py').content.encode()


def test_installed_node_runs_original_javascript_and_assets(native, monkeypatch):
    if '/mise/shims/' in (shutil.which('node') or ''):
        pytest.skip('Node.js is provided by a mise shim; use a standalone install for this proof')
    from app.services import desktop_file_io, desktop_preparation
    try:
        desktop_file_io.request({'action':'runtime',**desktop_preparation.runtime_request('scripts/run.mjs')})
    except AppError:
        pytest.skip('Node.js is not installed on this test machine')
    *_, skill, manager, code, profile = native
    add_script(native, 'scripts/run.mjs', b"import fs from 'node:fs'; console.log('NODE:'+fs.readFileSync('assets/raw.bin').toString('hex'));\n")
    monkeypatch.setattr(shell, '_approve', lambda *a: True)
    result = service(native).run(skill.id, SkillSandboxRunRequest(script_path='scripts/run.mjs', chat_session_id='native-skill-chat'), require_authorization=True)
    assert result.status == 'succeeded' and result.stdout_summary == 'NODE:00ff80', (result.status, result.error_code, result.error_message, result.stdout_summary, result.stderr_summary)


def test_moved_project_is_not_recreated_after_skill_confirmation(native, monkeypatch):
    db, settings, workspace, principal, skill, manager, code, profile = native
    project_root=profile/'project'
    project_root.mkdir()
    (project_root/'keep.txt').write_text('keep')
    project=Project(id='skill-project',workspace_id=workspace.id,title='Native project',local_path=str(project_root))
    db.add(project)
    db.get(ChatSession,'native-skill-chat').project_id=project.id
    db.commit()
    def approve(*args):
        project_root.rename(profile/'moved-project')
        return True
    monkeypatch.setattr(shell,'_approve',approve)
    result=service(native).run(skill.id,SkillSandboxRunRequest(script_path='scripts/run.py',chat_session_id='native-skill-chat'),require_authorization=True)
    assert result.status=='failed' and result.error_code=='project_directory_missing',result
    assert not project_root.exists() and (profile/'moved-project/keep.txt').read_text()=='keep'


def test_native_model_script_call_requires_interactive_turn(native, monkeypatch):
    db, settings, workspace, principal, skill, manager, *_ = native
    monkeypatch.setattr(shell,'_approve',lambda *args:pytest.fail('No background confirmation'))
    runtime=AgentToolRuntime(workspace_id=workspace.id,actor_id=principal.user_id,settings=settings,
        extensions=manager,sandbox=None,sandbox_authorized=False,search_provider=None)
    text,_,_=runtime.execute({'id':'background-skill','function':{'name':'lg_skill_run_script',
        'arguments':json.dumps({'skill_key':skill.skill_key,'script_path':'scripts/run.py'})}},
        allowed_domains=[],chat_session_id='native-skill-chat',disclosed_tool_names={'lg_skill_run_script'})
    assert json.loads(text)['error']=='desktop_skill_noninteractive'
