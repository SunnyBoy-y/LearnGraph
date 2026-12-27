"""Original binary inputs reach both native project and terminal workspaces."""
from datetime import timedelta
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import create_engine,select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.database import Base
from app.core.security import Principal
from app.domain.models import AuthSession,ChatSession,Project,SessionWorkspaceEntry,Workspace,utc_now
from app.services import desktop_platform, desktop_shell
from app.services.agent_runtime import AgentToolRuntime
from app.services.chat import ChatService
from app.services.desktop_identity import ensure_desktop_owner
from app.services.mcp_skills import MCPAndSkillService
from app.services.session_workspace import BlobStore

pytestmark = pytest.mark.skipif(os.name != 'nt' and sys.platform != 'darwin', reason='Native desktop host (Windows or macOS)')



@pytest.fixture(scope='module')
def store(tmp_path_factory):
    root=tmp_path_factory.mktemp('native-attachment-store')
    settings=Settings(_env_file=None,deployment_profile='personal_desktop',sandbox_enabled=False,
        storage_root=root/'storage',memory_root=root/'memory')
    engine=create_engine(f"sqlite:///{(root/'test.db').as_posix()}")
    with engine.begin() as schema_connection:
        # Batch fixture DDL; application operations keep their normal durability.
        schema_connection.exec_driver_sql("BEGIN")
        Base.metadata.create_all(schema_connection)
    with Session(engine) as db: ensure_desktop_owner(db,settings);db.commit()
    yield engine,settings
    engine.dispose()


@pytest.fixture(params=[False,True],ids=['terminal','project'])
def native(store,tmp_path,monkeypatch,request):
    engine,settings=store
    key=uuid4().hex[:12]
    profile=tmp_path/'profile';profile.mkdir()
    root=tmp_path/'project' if request.param else profile/'terminal-workspace'
    with Session(engine) as db:
        workspace=db.get(Workspace,'admin-workspace')
        auth=AuthSession(id='input-auth-'+key,user_id='bootstrap-admin',tenant_id=workspace.tenant_id,
            token_hash=key,expires_at=utc_now()+timedelta(hours=1))
        db.add(auth)
        project=None
        if request.param:
            root.mkdir()
            project=Project(id='input-project-'+key,workspace_id=workspace.id,title='Native input',local_path=str(root))
            db.add(project)
        chat=ChatSession(id='input-chat-'+key,workspace_id=workspace.id,title='Native input',project_id=project.id if project else None)
        db.add(chat);db.commit()
        principal=Principal(user_id='bootstrap-admin',username='desktop',tenant_id=workspace.tenant_id,session_id=auth.id)
        monkeypatch.setattr(desktop_shell,'_login',(auth.id,profile/'terminal-workspace'))
        manager=MCPAndSkillService(db,workspace.id,principal.user_id,settings,workspace=workspace,principal=principal)
        runtime=AgentToolRuntime(workspace_id=workspace.id,actor_id=principal.user_id,settings=settings,
            extensions=manager,sandbox=None,sandbox_authorized=False,search_provider=None)
        raw=b'\0\xffORIGINAL-INPUT\x80'
        blobs=BlobStore(db,workspace.id,settings)
        blob=blobs.put_bytes(raw,mime_type='application/octet-stream')
        file=blobs.ensure_file_record(blob=blob,original_name='original data.bin',actor_id=principal.user_id,source='upload')
        db.commit()
        yield runtime,root,chat.id,file,raw


def read(native,*,target='workspace'):
    runtime,_,chat,file,_=native
    text,meta,_=runtime.execute({'id':'read-input','function':{'name':'read_session_file','arguments':json.dumps({
        'file_id':file.id,'target':target})}},allowed_domains=[],chat_session_id=chat,source_message_id='interactive-input',
        disclosed_tool_names={'read_session_file'})
    assert meta['status']=='completed',text
    return json.loads(text)


def test_original_binary_bytes_are_present_and_reused_without_docker(native,monkeypatch):
    runtime,root,chat,file,raw=native
    monkeypatch.setattr('app.services.sandbox.SandboxAgentWorkspaceService.__init__',
        lambda *a,**kw:pytest.fail('Native inputs must not construct a container service'))
    result=read(native)
    assert result['runtime_mode']==desktop_platform.runtime_mode()
    assert (root/result['workspace_path']).read_bytes()==raw
    assert 'desktop_shell_exec' in result['note'] and 'sandbox_exec' not in result['note']
    again=read(native)
    assert again['workspace_path']==result['workspace_path']
    entries=list(runtime.extensions.db.scalars(select(SessionWorkspaceEntry).where(
        SessionWorkspaceEntry.chat_session_id==chat,SessionWorkspaceEntry.file_id==file.id)))
    assert len(entries)==1


def test_existing_user_edits_are_not_overwritten(native):
    _,root,_,_,raw=native
    first=read(native);path=root/first['workspace_path']
    edited=b'X'*len(raw);path.write_bytes(edited)
    second=read(native)
    assert second['workspace_path']!=first['workspace_path'] and path.read_bytes()==edited
    assert (root/second['workspace_path']).read_bytes()==raw
    assert read(native)['workspace_path']==second['workspace_path']


def test_binary_context_fallback_uses_the_real_native_path(native):
    _,root,_,_,raw=native
    result=read(native,target='context')
    assert (root/result['workspace_path']).read_bytes()==raw
    assert result['runtime_mode']==desktop_platform.runtime_mode() and ('zsh' if desktop_platform.runtime()==desktop_platform.MACOS else 'PowerShell/CMD') in result['note']


def test_chat_preparation_materializes_bytes_and_does_not_suggest_container_tools(native):
    runtime,root,chat,file,raw=native
    service=ChatService(runtime.extensions.db,runtime.workspace_id,runtime.actor_id,
        SimpleNamespace(provider_id='test',model_id='test',remote_capability=False),settings=runtime.settings)
    service.agent_tool_runtime=runtime
    notes=service._seed_agent_workspace_inputs(chat,[file])
    assert 'desktop_list_files' in notes[0] and 'sandbox_list_files' not in notes[0]
    entry=runtime.extensions.db.scalar(select(SessionWorkspaceEntry).where(
        SessionWorkspaceEntry.chat_session_id==chat,SessionWorkspaceEntry.file_id==file.id))
    assert entry is not None and (root/entry.path).read_bytes()==raw


@pytest.mark.parametrize('state', ['expired', 'revoked', 'deleted'])
def test_web_session_lifecycle_does_not_disable_native_input_materialization(native, state):
    runtime, root, _, _, raw = native
    db = runtime.extensions.db
    session = db.get(AuthSession, runtime.extensions.principal.session_id)
    if state == 'expired':
        session.expires_at = utc_now() - timedelta(days=1)
    elif state == 'revoked':
        session.revoked_at = utc_now()
    else:
        db.delete(session)
    db.commit()
    result = read(native)
    assert result['runtime_mode'] == desktop_platform.runtime_mode()
    assert (root / result['workspace_path']).read_bytes() == raw


def test_replaced_native_host_never_creates_native_input_directory(native, monkeypatch):
    runtime,root,chat,file,_=native
    monkeypatch.setattr(desktop_shell, '_login', ('replacement-host', desktop_shell._login[1]))
    text,meta,_=runtime.execute({'id':'unregistered','function':{'name':'read_session_file','arguments':json.dumps({
        'file_id':file.id,'target':'workspace'})}},allowed_domains=[],chat_session_id=chat,
        source_message_id='interactive-input',disclosed_tool_names={'read_session_file'})
    assert meta['status']=='failed',text
    assert not (root/'inputs').exists()


def test_background_can_read_app_managed_text_but_does_not_enumerate_native_project(native,monkeypatch):
    from dataclasses import replace
    runtime,root,chat,_,_=native
    db=runtime.extensions.db
    blobs=BlobStore(db,runtime.workspace_id,runtime.settings)
    blob=blobs.put_bytes(b'uploaded context only',mime_type='text/plain')
    file=blobs.ensure_file_record(blob=blob,original_name='context.txt',actor_id=runtime.actor_id,source='upload')
    db.commit()
    runtime.extensions.principal=replace(runtime.extensions.principal,session_id=None)
    service=ChatService(db,runtime.workspace_id,runtime.actor_id,
        SimpleNamespace(provider_id='test',model_id='test',remote_capability=False),settings=runtime.settings)
    service.agent_tool_runtime=runtime
    monkeypatch.setattr('app.services.desktop_projects.directory_files',lambda *a,**kw:pytest.fail('No background project scans'))
    notes=service._seed_agent_workspace_inputs(chat,[file])
    assert 'read_session_file' in notes[0] and '本轮未检查或物化' in notes[0]
    assert not (root/'inputs').exists()
    text,meta,_=runtime.execute({'id':'stored-only','function':{'name':'read_session_file','arguments':json.dumps({
        'file_id':file.id,'target':'context'})}},allowed_domains=[],chat_session_id=chat,
        source_message_id=None,disclosed_tool_names={'read_session_file'})
    assert meta['status']=='completed' and json.loads(text)['text']=='uploaded context only',text
    listed,_,_=runtime._list_session_files({},chat_session_id=chat)
    assert any(row.get('file_id')==file.id for row in json.loads(listed)['files'])
    assert not (root/'inputs').exists()


def test_native_tool_contract_does_not_instruct_windows_models_to_use_container_tools(native):
    runtime,*_=native
    definitions=runtime._session_file_tool_definitions(native=True)
    read_spec=next(item['function'] for item in definitions if item['function']['name']=='read_session_file')
    assert desktop_platform.native_shell_name() in read_spec['description']
    assert 'sandbox_exec' not in read_spec['parameters']['properties']['target']['description']


def test_long_unicode_input_names_keep_their_extension_and_fit_windows_components(native):
    runtime,root,chat,_,_=native
    raw=('unique-'+uuid4().hex).encode()
    blobs=BlobStore(runtime.extensions.db,runtime.workspace_id,runtime.settings)
    blob=blobs.put_bytes(raw,mime_type='application/octet-stream')
    file=blobs.ensure_file_record(blob=blob,original_name='\U0001f4c4'*130+'.xlsx',actor_id=runtime.actor_id,source='upload')
    runtime.extensions.db.commit()
    result=read((runtime,root,chat,file,raw))
    path=Path(result['workspace_path'])
    assert path.suffix=='.xlsx' and len(path.name.encode('utf-16-le'))//2<=181
    assert (root/path).read_bytes()==raw
