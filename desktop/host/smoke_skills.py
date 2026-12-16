"""Packaged native Skill acceptance; disposable data, GUI consent stubbed only here."""
from datetime import timedelta
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def test_skills(bundle: Path):
    previous_cwd = Path.cwd()
    with tempfile.TemporaryDirectory(prefix='LearnGraphNativeSkill-') as scratch:
        root = Path(scratch).resolve()
        native_mode = 'macos_native' if sys.platform == 'darwin' else 'windows_native'
        try:
            os.chdir(root)
            for name in list(os.environ):
                if name.upper().startswith('LEARNGRAPH_'):
                    del os.environ[name]
            os.environ['LEARNGRAPH_DEPLOYMENT_PROFILE'] = 'personal_desktop'
            from pypdf import PdfReader, PdfWriter
            writer = PdfWriter()
            writer.add_blank_page(width=100, height=100)
            writer.write('input.pdf')
            merge = bundle / 'app/skills/pdf_processing/scripts/pdf_merge.py'
            subprocess.run([sys.executable, '-I', '-B', str(merge), '--inputs', 'input.pdf', 'input.pdf',
                            '--output', 'merged.pdf'], check=True, timeout=30)
            assert len(PdfReader('merged.pdf').pages) == 2
            sys.path.insert(0, str(bundle))
            from sqlalchemy import create_engine
            from sqlalchemy.orm import Session
            from app.core.config import Settings
            from app.core.database import Base
            from app.core.security import Principal
            from app.domain.models import AuthSession, ChatSession, Project, Workspace, utc_now
            from app.domain.schemas.extensions import SkillPackageCreateRequest, PermissionDecisionRequest
            from app.services import desktop_shell, skill_sandbox_run
            from app.services.agent_runtime import AgentToolRuntime
            from app.services.desktop_identity import ensure_desktop_owner
            from app.services.mcp_skills import MCPAndSkillService
            from app.services.skill_package import (
                OFFICIAL_SKILLS, SkillPackageService, ensure_official_skill_packages, official_skill_package_files,
            )

            settings = Settings(_env_file=None, deployment_profile='personal_desktop', sandbox_enabled=False,
                storage_root=root/'storage', memory_root=root/'memory')
            engine = create_engine(f"sqlite:///{(root/'proof.db').as_posix()}")
            Base.metadata.create_all(engine)
            consent = desktop_shell._approve
            container_service = skill_sandbox_run.SandboxAgentWorkspaceService
            try:
                with Session(engine) as db:
                    user = ensure_desktop_owner(db, settings)
                    auth = AuthSession(id='packaged-native-login', user_id=user.id, tenant_id=user.tenant_id,
                        token_hash='synthetic-test-token', expires_at=utc_now()+timedelta(hours=1))
                    project = root/'project'
                    project.mkdir()
                    db.add_all([auth, Project(id='proof-project', workspace_id='admin-workspace', title='Proof', local_path=str(project)),
                        ChatSession(id='proof-chat', workspace_id='admin-workspace', project_id='proof-project', title='Proof')])
                    db.commit()
                    principal = Principal(user_id=user.id, username=user.username, tenant_id=user.tenant_id, session_id=auth.id)
                    workspace = db.get(Workspace, 'admin-workspace')
                    desktop_shell.register_login(auth.id, root)
                    packages = SkillPackageService(db, workspace.id, user.id, settings)
                    installed = ensure_official_skill_packages(db, workspace.id, settings=settings)
                    for official in installed:
                        official.origin_hash = 'previous-release'
                    db.commit()
                    updated = ensure_official_skill_packages(db, workspace.id, settings=settings)
                    reader = skill_sandbox_run.SkillSandboxRunService(db, workspace.id, user.id, settings)
                    for spec, official in zip(OFFICIAL_SKILLS, updated, strict=True):
                        assert dict(reader.package_files(official)) == official_skill_package_files(spec), spec.key
                    print(f'PASS: refreshed and checked all {len(updated)} packaged Skill trees.')
                    skill = packages.create_package(SkillPackageCreateRequest(skill_key='packaged-proof', name='Packaged proof', source='test'))
                    original = (b"from pathlib import Path\nimport os\nfrom helper import label\n"
                        b"data=Path('assets/raw.bin').read_bytes()\n"
                        b"out=Path(os.environ['LEARNGRAPH_OUTPUT_DIR']);out.mkdir(exist_ok=True)\n"
                        b"(out/'proof.txt').write_text(label+':'+data.hex())\n"
                        b"print(label+':'+data.hex()+':'+os.environ.get('LEARNGRAPH_MASTER_KEY','clean'))\n")
                    for path, body in [('scripts/run.py', original), ('helper.py', b"label='packaged-native'\n"), ('assets/raw.bin', b'\x00\xff\x80')]:
                        packages._write_file_bytes(skill, path, body, invalidate=False)
                    packages._recompute_package_state(skill)
                    db.commit()
                    manager = MCPAndSkillService(db, workspace.id, user.id, settings, workspace=workspace, principal=principal)
                    manager.authorize_skill(skill.id, PermissionDecisionRequest(decision='always', permissions=list(skill.required_permissions), reason='test'))
                    def no_container(*args, **kwargs):
                        raise AssertionError('Native Skill execution attempted to construct a container')
                    skill_sandbox_run.SandboxAgentWorkspaceService = no_container
                    desktop_shell._approve = lambda *args: True
                    os.environ['LEARNGRAPH_MASTER_KEY'] = 'synthetic-must-not-be-inherited'
                    runtime = AgentToolRuntime(workspace_id=workspace.id, actor_id=user.id, settings=settings,
                        extensions=manager, sandbox=None, sandbox_authorized=False, search_provider=None)
                    definitions = runtime.definitions(agent_mode_enabled=True, web_search_enabled=False)
                    assert any(item['function']['name']=='lg_skill_run_script' for item in definitions)
                    call = {'id':'packaged-skill', 'function':{'name':'lg_skill_run_script', 'arguments':json.dumps({
                        'skill_key':skill.skill_key, 'script_path':'scripts/run.py'})}}
                    text, meta, _ = runtime.execute(call, allowed_domains=[], chat_session_id='proof-chat',
                        source_message_id='packaged-interactive-turn', disclosed_tool_names={'lg_skill_run_script'})
                    result = json.loads(text)
                    assert meta['status']=='completed' and result['status']=='succeeded', result
                    assert result['runtime_mode']==native_mode and result['job_id'] is None
                    assert result['stdout_summary']=='packaged-native:00ff80:clean', result
                    assert (project/'outputs/proof.txt').read_text()=='packaged-native:00ff80'
                    assert (project/result['package_root']/'scripts/run.py').read_bytes()==original
                    publish={'id':'packaged-file','function':{'name':'desktop_publish_file','arguments':json.dumps({
                        'path':'outputs/proof.txt','title':'Original Skill report'})}}
                    text,meta,_=runtime.execute(publish,allowed_domains=[],chat_session_id='proof-chat',
                        source_message_id='packaged-interactive-turn',disclosed_tool_names={'desktop_publish_file'})
                    published=json.loads(text)
                    assert meta['status']=='completed' and published['runtime_mode']==native_mode,published
                    assert meta['artifact']['data']['immutable_snapshot'] is True
                    (project/'outputs/proof.txt').write_text('changed after publication')
                    from app.domain.models import FileRecord
                    record=db.get(FileRecord,published['file_id'])
                    assert runtime._read_stored_file_bytes(record,limit_bytes=1024)==b'packaged-native:00ff80'
                    desktop_shell._approve = lambda *args: False
                    text, _, _ = runtime.execute(call, allowed_domains=[], chat_session_id='proof-chat',
                        source_message_id='packaged-declined-turn', disclosed_tool_names={'lg_skill_run_script'})
                    assert json.loads(text)['error']=='desktop_skill_declined', text
            finally:
                desktop_shell._approve = consent
                skill_sandbox_run.SandboxAgentWorkspaceService = container_service
                engine.dispose()
        finally:
            os.chdir(previous_cwd)
    print('PASS: packaged Python/Agent execute original Skill/helpers/binary assets in the native project, '
          'preserve output, publish an immutable file snapshot, filter app secrets and block declined runs; no Docker is constructed (GUI consent stubbed).')


if __name__ == '__main__':
    test_skills(Path(sys.argv[1]).resolve())
