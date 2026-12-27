"""Native delivery publishes immutable snapshots without rewriting project files."""
from datetime import timedelta
import hashlib
import json
import os
import sys
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.database import Base
from app.core.errors import AppError
from app.core.security import Principal
from app.domain.models import AuthSession, ChatSession, FileRecord, Project, SessionWorkspaceEntry, Workspace, utc_now
from app.services import desktop_platform, desktop_shell
from app.services.agent_runtime import AgentToolRuntime
from app.services.desktop_identity import ensure_desktop_owner
from app.services.mcp_skills import MCPAndSkillService

pytestmark = pytest.mark.skipif(os.name != 'nt' and sys.platform != 'darwin', reason='Native desktop host (Windows or macOS)')



@pytest.fixture(scope='module')
def native_store(tmp_path_factory):
    root=tmp_path_factory.mktemp('native-artifacts')
    settings=Settings(_env_file=None,deployment_profile='personal_desktop',sandbox_enabled=False,
                      storage_root=root/'storage',memory_root=root/'memory')
    engine=create_engine(f"sqlite:///{(root/'native.db').as_posix()}")
    with engine.begin() as schema_connection:
        # Batch fixture DDL; application operations keep their normal durability.
        schema_connection.exec_driver_sql("BEGIN")
        Base.metadata.create_all(schema_connection)
    with Session(engine) as db:
        ensure_desktop_owner(db,settings)
        db.commit()
    yield engine,settings
    engine.dispose()


@pytest.fixture
def native(native_store,tmp_path,monkeypatch):
    engine,settings=native_store
    key=uuid4().hex[:12]
    root=tmp_path/'project';root.mkdir()
    profile=tmp_path/'profile';profile.mkdir()
    with Session(engine) as db:
        auth=AuthSession(id='artifact-auth-'+key,user_id='bootstrap-admin',tenant_id='local',
                         token_hash=key,expires_at=utc_now()+timedelta(hours=1))
        workspace=db.get(Workspace,'admin-workspace')
        auth.tenant_id=workspace.tenant_id
        project=Project(id='artifact-project-'+key,workspace_id=workspace.id,title='Artifact test',local_path=str(root))
        chat=ChatSession(id='artifact-chat-'+key,workspace_id=workspace.id,title='Artifact test',project_id=project.id)
        db.add_all([auth,project,chat]);db.commit()
        principal=Principal(user_id='bootstrap-admin',username='desktop',tenant_id=workspace.tenant_id,session_id=auth.id)
        monkeypatch.setattr(desktop_shell,'_login',(auth.id,profile/'terminal-workspace'))
        manager=MCPAndSkillService(db,workspace.id,principal.user_id,settings,workspace=workspace,principal=principal)
        runtime=AgentToolRuntime(workspace_id=workspace.id,actor_id=principal.user_id,settings=settings,
            extensions=manager,sandbox=None,sandbox_authorized=False,search_provider=None)
        yield runtime,root,chat.id,profile


def invoke(native,path='exports/report.bin',**extra):
    runtime,_,chat,_=native
    return runtime.execute({'id':'native-publish','function':{'name':'desktop_publish_file',
        'arguments':json.dumps({'path':path,**extra})}},allowed_domains=[],chat_session_id=chat,
        source_message_id='interactive-native-delivery',disclosed_tool_names={'desktop_publish_file'})


def test_native_catalog_exposes_delivery_without_container_tools(native):
    runtime,*_=native
    names={d['function']['name'] for d in runtime.definitions(agent_mode_enabled=True,web_search_enabled=False)}
    assert 'desktop_publish_file' in names
    assert 'sandbox_publish_file' not in names


def test_real_agent_publishes_exact_bytes_without_writing_source_or_outputs(native,monkeypatch):
    runtime,root,chat,_=native
    (root/'exports').mkdir();(root/'outputs').mkdir()
    source=root/'exports/report.bin';data=b'\0\xff\x80NATIVE-SNAPSHOT'
    source.write_bytes(data)
    unrelated=root/'outputs/report.bin';unrelated.write_bytes(b'do-not-replace')
    before=source.stat()
    monkeypatch.setattr('app.services.desktop_projects.write_session_file',lambda *a,**kw:pytest.fail('Publishing must not write back to native files'))
    text,meta,_=invoke(native,'exports\\report.bin',title='Native report')
    result=json.loads(text)
    assert meta['status']=='completed',result
    assert result['runtime_mode']==desktop_platform.runtime_mode() and result['immutable_snapshot'] is True
    assert result['path']=='exports/report.bin' and result['sha256']==hashlib.sha256(data).hexdigest()
    assert meta['artifact']['type']=='sandbox_artifact' and meta['artifact']['data']['runtime_mode']==desktop_platform.runtime_mode()
    assert meta['artifact']['data']['file_id']==result['file_id']
    assert source.read_bytes()==data and source.stat().st_mtime_ns==before.st_mtime_ns
    assert unrelated.read_bytes()==b'do-not-replace'
    record=runtime.extensions.db.get(FileRecord,result['file_id'])
    assert runtime._read_stored_file_bytes(record,limit_bytes=1000)==data
    assert runtime.extensions.db.scalar(select(SessionWorkspaceEntry).where(SessionWorkspaceEntry.chat_session_id==chat)).path=='exports/report.bin'


def test_old_download_is_immutable_after_source_changes_and_disappears(native):
    runtime,root,_,_=native
    source=root/'report.txt';source.write_bytes(b'first-snapshot')
    first=json.loads(invoke(native,'report.txt')[0])
    source.write_bytes(b'next-snapshot')
    second=json.loads(invoke(native,'report.txt')[0])
    repeated=json.loads(invoke(native,'report.txt')[0])
    assert first['file_id']!=second['file_id'] and second['file_id']==repeated['file_id']
    source.unlink()
    for result,expected in [(first,b'first-snapshot'),(second,b'next-snapshot')]:
        record=runtime.extensions.db.get(FileRecord,result['file_id'])
        assert runtime._read_stored_file_bytes(record,limit_bytes=1000)==expected


@pytest.mark.parametrize('path',['../outside.txt','C:\\Windows\\win.ini','/absolute.txt','missing.txt','.'])
def test_missing_outside_or_non_file_paths_are_not_published(native,path):
    text,meta,_=invoke(native,path)
    assert meta['status']=='failed',text
    assert 'file_id' not in json.loads(text)


@pytest.mark.skipif(os.name != 'nt', reason='Windows share-mode snapshot semantics')
def test_a_current_writer_prevents_an_inconsistent_snapshot(native):
    _,root,_,_=native
    source=root/'busy.txt';source.write_bytes(b'busy')
    with source.open('r+b'):
        text,meta,_=invoke(native,'busy.txt')
    assert meta['status']=='failed' and json.loads(text)['error']=='native_file_snapshot_unavailable',text


@pytest.mark.parametrize('state', ['expired', 'revoked', 'deleted'])
def test_web_session_lifecycle_does_not_disable_native_publishing(native, state):
    runtime, root, _, _ = native
    (root / 'report.txt').write_text('local desktop output')
    db = runtime.extensions.db
    session = db.get(AuthSession, runtime.extensions.principal.session_id)
    if state == 'expired':
        session.expires_at = utc_now() - timedelta(days=1)
    elif state == 'revoked':
        session.revoked_at = utc_now()
    else:
        db.delete(session)
    db.commit()
    text, meta, _ = invoke(native, 'report.txt')
    assert meta['status'] == 'completed', text
    assert json.loads(text)['filename'] == 'report.txt'


@pytest.mark.parametrize('mode',['unregistered','cloud','background','other-workspace','noninteractive'])
def test_unregistered_cloud_or_background_identity_cannot_publish(native,mode,monkeypatch):
    runtime,root,_,_=native
    (root/'report.txt').write_text('read-only')
    if mode=='unregistered':
        monkeypatch.setattr(desktop_shell, '_login', None)
    elif mode=='cloud': runtime.settings=runtime.settings.model_copy(update={'deployment_profile':'server'})
    elif mode=='background':
        from dataclasses import replace
        runtime.extensions.principal=replace(runtime.extensions.principal,session_id=None)
    elif mode=='other-workspace': runtime.workspace_id='other-workspace'
    if mode=='noninteractive':
        text,meta,_=runtime.execute({'id':'background','function':{'name':'desktop_publish_file','arguments':'{"path":"report.txt"}'}},
            allowed_domains=[],chat_session_id=native[2],source_message_id=None,disclosed_tool_names={'desktop_publish_file'})
    else: text,meta,_=invoke(native,'report.txt')
    assert meta['status']=='failed',text


def test_files_outside_projects_use_the_existing_terminal_workspace(native):
    runtime,_,_,profile=native
    chat=ChatSession(id='terminal-'+uuid4().hex[:12],workspace_id=runtime.workspace_id,title='Terminal output')
    runtime.extensions.db.add(chat);runtime.extensions.db.commit()
    root=profile/'terminal-workspace';root.mkdir()
    (root/'result.txt').write_text('native terminal file')
    text,meta,_=invoke((runtime,root,chat.id,profile),'result.txt')
    assert meta['status']=='completed',text
    assert json.loads(text)['filename']=='result.txt'


def test_oversized_installer_is_reference_only(native):
    runtime, root, chat, _ = native
    runtime.settings = runtime.settings.model_copy(update={'max_upload_bytes': 8})
    source = root / 'Setup.exe'
    source.write_bytes(b'not-an-executable')
    text, meta, _ = invoke(native, 'Setup.exe')
    result = json.loads(text)
    assert meta['status'] == 'completed' and meta['artifact']['data']['local_reference']
    assert result['runtime_mode'] == desktop_platform.runtime_mode()
    assert meta['artifact']['data']['runtime_mode'] == desktop_platform.runtime_mode()
    assert result['chat_session_id'] == chat and result['size_bytes'] == source.stat().st_size
    assert not result['immutable_snapshot'] and not result['downloadable']
    assert not {'root', 'scope_key', 'file_id', 'download_path'} & result.keys()
    assert not runtime.extensions.db.scalar(select(SessionWorkspaceEntry).where(SessionWorkspaceEntry.chat_session_id == chat))
    assert json.loads(invoke(native, 'Setup.exe', delivery='snapshot')[0])['error'] == 'native_file_too_large'
    assert source.read_bytes() == b'not-an-executable'


def test_explicit_reference_keeps_workspace_boundary(native):
    _, root, _, _ = native
    (root / 'test.txt').write_text('test')
    assert json.loads(invoke(native, 'test.txt', delivery='local')[0])['local_reference']
    (root / '.env').write_text('fixture')
    for path in ('.env', '../test.txt', 'missing.exe'):
        assert invoke(native, path, delivery='local')[1]['status'] == 'failed'


def test_publishing_rejects_oversized_files_before_blob_storage(native,monkeypatch):
    runtime,root,_,_=native
    runtime.settings=runtime.settings.model_copy(update={'max_upload_bytes':8})
    (root/'large.bin').write_bytes(b'x'*9)
    text,meta,_=invoke(native,'large.bin')
    assert meta['status']=='failed' and json.loads(text)['error']=='native_file_too_large',text


def test_published_snapshots_remain_visible_with_attachments_in_native_session_listing(native):
    runtime,root,chat,_=native
    (root/'report.txt').write_bytes(b'published')
    published=json.loads(invoke(native,'report.txt')[0])
    text,_,_=runtime._list_session_files({},chat_session_id=chat)
    result=json.loads(text)
    assert any(row.get('file_id')==published['file_id'] for row in result['files'])
    assert result['platform']==desktop_platform.runtime_mode()


@pytest.mark.parametrize('succeeds',[True,False])
def test_chat_promotes_one_durable_native_artifact_part_in_place(native,succeeds):
    from types import SimpleNamespace
    from app.domain.models import Message, MessagePartRecord, MessageVersion
    from app.services.chat import ChatService
    runtime,root,session_id,_=native
    db=runtime.extensions.db
    message=Message(workspace_id=runtime.workspace_id,session_id=session_id,role='assistant',content='')
    db.add(message);db.flush()
    version=MessageVersion(workspace_id=runtime.workspace_id,message_id=message.id,version=1,status='streaming')
    db.add(version);db.flush()
    service=ChatService(db,runtime.workspace_id,runtime.actor_id,
        SimpleNamespace(provider_id='synthetic',model_id='synthetic',remote_capability=False),settings=runtime.settings)
    parts=[]
    pending,_=service._start_pending_artifact_placeholder(session_id=session_id,assistant_message_id=message.id,
        assistant_version_id=version.id,tool_name='desktop_publish_file',input_data={'path':'report.txt'},
        next_ordinal=0,sequence=0,streamed_parts=parts)
    part_id=pending.id
    assert pending.status=='pending' and pending.data['runtime_mode']==desktop_platform.runtime_mode()
    if succeeds: (root/'report.txt').write_text('durable native part')
    text,meta,_=invoke(native,'report.txt')
    assert meta['status']==('completed' if succeeds else 'failed'),text
    event=service._finish_pending_artifact_placeholder(pending,session_id=session_id,assistant_message_id=message.id,
        assistant_version_id=version.id,result_meta=meta,sequence=1)
    db.commit()
    assert ('part.completed' if succeeds else 'part.failed') in event and 'artifact' not in meta
    records=list(db.scalars(select(MessagePartRecord).where(MessagePartRecord.message_version_id==version.id)))
    assert len(records)==1 and records[0].id==part_id
    if succeeds:
        assert records[0].data['file_id']==json.loads(text)['file_id']
        assert records[0].data['immutable_snapshot'] is True
    else:
        assert records[0].status=='failed' and records[0].data['phase']=='failed'
        assert not records[0].data.get('file_id')
