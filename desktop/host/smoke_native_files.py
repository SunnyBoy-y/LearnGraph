"""Packaged original uploads -> native inputs -> actual PowerShell; disposable only."""
from datetime import timedelta
import json
import os
from pathlib import Path
import sys
import tempfile


def smoke(bundle):
    previous=Path.cwd()
    with tempfile.TemporaryDirectory(prefix='LearnGraphNativeInputs-') as scratch:
        root=Path(scratch)
        try:
            os.chdir(root)
            for key in list(os.environ):
                if key.upper().startswith('LEARNGRAPH_') or key.upper().endswith('_API_KEY'):
                    del os.environ[key]
            home=root/'synthetic-home';home.mkdir()
            os.environ.update(USERPROFILE=str(home),HOME=str(home),CODEX_HOME=str(home/'.codex'))
            sys.path.insert(0,str(bundle))
            from sqlalchemy import create_engine
            from sqlalchemy.orm import Session
            from app.core.config import Settings
            from app.core.database import Base
            from app.core.errors import AppError
            from app.core.security import Principal
            from app.domain.models import AuthSession,ChatSession,Project,Workspace,utc_now
            from app.services import desktop_file_io,desktop_shell
            from app.services.agent_runtime import AgentToolRuntime
            from app.services.desktop_identity import ensure_desktop_owner
            from app.services.mcp_skills import MCPAndSkillService
            from app.services.session_workspace import BlobStore
            from app.services.sandbox import SandboxAgentWorkspaceService
            settings=Settings(_env_file=None,deployment_profile='personal_desktop',sandbox_enabled=False,
                storage_root=root/'storage',memory_root=root/'memory')
            engine=create_engine(f"sqlite:///{(root/'proof.db').as_posix()}")
            Base.metadata.create_all(engine)
            consent=desktop_shell._approve
            container_init=SandboxAgentWorkspaceService.__init__
            def no_container(*a,**kw): raise AssertionError('Native file workflow constructed a container service')
            SandboxAgentWorkspaceService.__init__=no_container
            try:
                with Session(engine) as db:
                    user=ensure_desktop_owner(db,settings)
                    auth=AuthSession(id='packaged-input-login',user_id=user.id,tenant_id=user.tenant_id,
                        token_hash='synthetic-input-login',expires_at=utc_now()+timedelta(hours=1))
                    project=root/'project';project.mkdir()
                    db.add_all([auth,Project(id='input-project',workspace_id='admin-workspace',title='Input proof',local_path=str(project)),
                        ChatSession(id='project-input-chat',workspace_id='admin-workspace',title='Project input',project_id='input-project'),
                        ChatSession(id='terminal-input-chat',workspace_id='admin-workspace',title='Terminal input')])
                    db.commit()
                    desktop_shell.register_login(auth.id,root)
                    principal=Principal(user_id=user.id,username=user.username,tenant_id=user.tenant_id,session_id=auth.id)
                    manager=MCPAndSkillService(db,'admin-workspace',user.id,settings,
                        workspace=db.get(Workspace,'admin-workspace'),principal=principal)
                    runtime=AgentToolRuntime(workspace_id='admin-workspace',actor_id=user.id,settings=settings,
                        extensions=manager,sandbox=None,sandbox_authorized=False,search_provider=None)
                    raw=b'\0\xffPACKAGED-NATIVE-ORIGINAL\x80'
                    blobs=BlobStore(db,'admin-workspace',settings)
                    blob=blobs.put_bytes(raw,mime_type='application/octet-stream')
                    file=blobs.ensure_file_record(blob=blob,original_name='original input.bin',actor_id=user.id,source='chat_attachment')
                    db.commit()
                    desktop_shell._approve=lambda *a:True
                    for chat,folder in [('project-input-chat',project),('terminal-input-chat',root/'terminal-workspace')]:
                        request={'id':'original-input','function':{'name':'read_session_file','arguments':json.dumps({
                            'file_id':file.id,'target':'workspace'})}}
                        text,meta,_=runtime.execute(request,allowed_domains=[],chat_session_id=chat,
                            source_message_id='interactive-'+chat,disclosed_tool_names={'read_session_file'})
                        result=json.loads(text)
                        assert meta['status']=='completed' and result['runtime_mode']=='windows_native',result
                        physical=folder/result['workspace_path']
                        assert physical.read_bytes()==raw
                        assert 'desktop_shell_exec' in result['note'] and 'sandbox_exec' not in result['note']
                        escaped=result['workspace_path'].replace("'","''")
                        command=f"$b=[IO.File]::ReadAllBytes('{escaped}'); [BitConverter]::ToString($b).Replace('-','')"
                        text,meta,_=runtime.execute({'id':'process-original','function':{'name':'desktop_shell_exec',
                            'arguments':json.dumps({'shell':'powershell','command':command,'timeout_seconds':15})}},
                            allowed_domains=[],chat_session_id=chat,source_message_id='process-'+chat,
                            disclosed_tool_names={'desktop_shell_exec'})
                        output=json.loads(text)
                        assert meta['status']=='completed' and output['exit_code']==0,output
                        assert output['output']==raw.hex().upper(),output
                        physical.write_bytes(b'user edited input')
                        again,meta,_=runtime.execute(request,allowed_domains=[],chat_session_id=chat,
                            source_message_id='recopy-'+chat,disclosed_tool_names={'read_session_file'})
                        replacement=json.loads(again)
                        assert meta['status']=='completed' and replacement['workspace_path']!=result['workspace_path'],replacement
                        assert physical.read_bytes()==b'user edited input'
                        assert (folder/replacement['workspace_path']).read_bytes()==raw
                    helper=root/'stalled-reader.py'
                    helper.write_text("import sys,time\nsys.stdin.buffer.readline()\ntime.sleep(90)\n")
                    original=desktop_file_io._helper_path
                    desktop_file_io._helper_path=lambda:helper
                    try:
                        try: desktop_file_io.request({'action':'list','root':str(project)},timeout=.5)
                        except AppError as error: assert error.code=='native_file_timeout',error.code
                        else: raise AssertionError('A stalled packaged reader did not time out')
                    finally: desktop_file_io._helper_path=original
            finally:
                desktop_shell._approve=consent
                SandboxAgentWorkspaceService.__init__=container_init
                engine.dispose()
        finally: os.chdir(previous)
    print('PASS: packaged Agent materializes original non-indexed binary bytes into project and terminal inputs, '
          'PowerShell reads the exact bytes, user edits survive re-copy, and stalled readers stop at a hard deadline; '
          'no Docker (only synthetic GUI consent is stubbed).')


if __name__=='__main__': smoke(Path(sys.argv[1]).resolve())
