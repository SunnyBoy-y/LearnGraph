"""Live path streaming is distinct from immutable saved file records."""
import os
from io import BytesIO
from zipfile import ZipFile

import pytest

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.domain.models import ChatSession,Project
from app.main import app
from app.services import desktop_shell
from app.services.session_workspace import SessionWorkspaceService


@pytest.fixture(params=[False,True],ids=['terminal','project'])
def native(client,register_user,auth_headers,monkeypatch,tmp_path,request):
    token,workspace,*_=register_user('live-native')
    headers=auth_headers(token,workspace)
    session=client.post('/api/v1/sessions',headers=headers,json={'title':'Live file test'}).json()['id']
    root=tmp_path/'project' if request.param else tmp_path/'terminal-workspace'
    root.mkdir()
    if request.param:
        with SessionLocal() as db:
            project=Project(workspace_id=workspace,title='Live project',local_path=str(root))
            db.add(project);db.flush();db.get(ChatSession,session).project_id=project.id;db.commit()
    settings=get_settings().model_copy(update={'deployment_profile':'personal_desktop'})
    monkeypatch.setattr(desktop_shell,'_login',('live-native-session',tmp_path/'terminal-workspace'))
    monkeypatch.setattr(desktop_shell,'is_native_host',lambda _:True)
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    app.dependency_overrides[get_settings]=lambda:settings
    try: yield headers,session,workspace,root,settings,token
    finally: app.dependency_overrides.pop(get_settings,None)


def ticket(client,native,path='live.txt'):
    headers,session,*_=native
    result=client.get(f'/api/v1/sessions/{session}/files/workspace-stream-ticket',headers=headers,params={'path':path})
    assert result.status_code==200,result.text
    return result.json()


def stream(client,native,value,**kwargs):
    session=native[1]
    return client.get(f'/api/v1/sessions/{session}/files/workspace-stream',params={
        'path':value['path'],'revision':value['revision'],'ticket':value['ticket']},**kwargs)


def test_live_path_ranges_are_current_and_saved_records_remain_immutable(client,native):
    headers,session,workspace,root,settings,_=native
    owner=client.get('/api/v1/auth/me',headers=headers).json()['id']
    (root/'live.txt').write_bytes(b'LIVE-ONE')
    with SessionLocal() as db:
        saved=SessionWorkspaceService(db,workspace,owner,settings).put_bytes(
            chat_session_id=session,path='live.txt',data=b'SAVED-OLD',role='output',materialize_native=False)
    endpoint=f'/api/v1/sessions/{session}/files/workspace-content'
    response=client.get(endpoint,headers={**headers,'Range':'bytes=0-3'},params={'path':'live.txt'})
    assert response.status_code==206 and response.content==b'LIVE'
    assert response.headers['content-range']=='bytes 0-3/8'
    assert response.headers['etag'].startswith('W/'), 'Live metadata is not a content SHA-256'
    assert client.get(f"/api/v1/files/{saved['file_id']}/content",headers=headers).content==b'SAVED-OLD'
    value=ticket(client,native)
    assert value['size_bytes']==8 and native[-1] not in value['ticket']
    assert stream(client,native,value,headers={'Range':'bytes=-3'}).content==b'ONE'
    old_stat=(root/'live.txt').stat()
    (root/'live.txt').write_bytes(b'LIVE-TWO')
    os.utime(root/'live.txt',ns=(old_stat.st_atime_ns,old_stat.st_mtime_ns+10_000_000))
    stale=stream(client,native,value,headers={'Range':'bytes=0-3'})
    assert stale.status_code==409 and stale.json()['error']['code']=='session_file_changed',stale.text
    assert stream(client,native,ticket(client,native),headers={'Range':'bytes=5-'}).content==b'TWO'
    assert client.get(f"/api/v1/files/{saved['file_id']}/content",headers=headers).content==b'SAVED-OLD'


def test_large_live_file_uses_ranges_without_removing_legacy_full_preview_limit(client,native):
    headers,session,_,root,*_=native
    size=20*1024*1024
    with (root/'large.pdf').open('wb') as output:
        output.write(b'%PDF-LIVE');output.seek(size-4);output.write(b'TAIL')
    endpoint=f'/api/v1/sessions/{session}/files/workspace-content'
    assert client.get(endpoint,headers=headers,params={'path':'large.pdf'}).status_code==413
    value=ticket(client,native,'large.pdf')
    response=stream(client,native,value,headers={'Range':'bytes=0-7'})
    assert response.status_code==206 and response.content==b'%PDF-LIV'
    assert response.headers['content-range']==f'bytes 0-7/{size}'
    assert stream(client,native,value,headers={'Range':'bytes=-4'}).content==b'TAIL'
    for raw in ('bytes=0-1,4-5','bytes=999999999-','bytes=-0','items=0-2','bytes=4-1'):
        invalid=stream(client,native,value,headers={'Range':raw})
        assert invalid.status_code==416 and invalid.headers['content-range']==f'bytes */{size}',invalid.text


def test_ticket_cannot_be_replayed_for_other_paths_sessions_or_after_revocation(client,native,monkeypatch):
    headers,session,_,root,*_=native
    (root/'live.txt').write_bytes(b'owned')
    (root/'other.txt').write_bytes(b'other')
    value=ticket(client,native)
    from app.services.file_stream_tickets import read_file_stream_ticket
    from app.services.session_file_content import workspace_stream_key
    from app.core.errors import AppError
    with pytest.raises(AppError):
        read_file_stream_ticket(native[4],workspace_stream_key(session,value['path'],value['revision']),value['ticket'])
    route=f'/api/v1/sessions/{session}/files/workspace-stream'
    bad=client.get(route,params={'path':'other.txt','revision':value['revision'],'ticket':value['ticket']})
    assert bad.status_code==401
    assert client.get(route,params={**value,'path':'../outside'}).status_code in {401,422}
    other=client.post('/api/v1/sessions',headers=headers,json={'title':'Other'}).json()['id']
    assert client.get(f'/api/v1/sessions/{other}/files/workspace-stream',params={
        'path':value['path'],'revision':value['revision'],'ticket':value['ticket']}).status_code==401
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:False)
    assert stream(client,native,value).status_code==403
    assert client.get(f'/api/v1/sessions/{session}/files/workspace-content',headers=headers,params={'path':'live.txt'}).status_code==403


def test_missing_empty_and_metadata_validators_are_truthful(client,native):
    headers,session,_,root,*_=native
    (root/'live.txt').write_bytes(b'12345678')
    value=ticket(client,native)
    normal=stream(client,native,value)
    assert normal.status_code==200 and normal.content==b'12345678'
    weak=normal.headers['etag']
    assert stream(client,native,value,headers={'If-Match':weak,'Range':'bytes=0-1'}).status_code==412
    assert stream(client,native,value,headers={'If-Match':'*','Range':'bytes=0-1'}).status_code==206
    assert stream(client,native,value,headers={'If-Range':weak,'Range':'bytes=0-1'}).status_code==200
    (root/'empty.txt').touch()
    empty=ticket(client,native,'empty.txt')
    assert stream(client,native,empty).content==b''
    result=stream(client,native,empty,headers={'Range':'bytes=0-'})
    assert result.status_code==416 and result.headers['content-range']=='bytes */0'
    (root/'live.txt').unlink()
    assert stream(client,native,value).status_code==404


def test_archive_uses_supervised_ranges_and_rejects_same_size_revision_change(client,native):
    headers,session,_,root,*_=native
    data=BytesIO()
    with ZipFile(data,'w') as archive: archive.writestr('note.txt','ORIGINAL')
    (root/'live.zip').write_bytes(data.getvalue())
    route=f'/api/v1/sessions/{session}/files/archive'
    directory=client.get(route,headers=headers,params={'path':'live.zip'})
    assert directory.status_code==200,directory.text
    rev=directory.json()['revision']
    assert client.get(route,headers=headers,params={'path':'live.zip','revision':rev,'entry':0}).content==b'ORIGINAL'
    data=BytesIO()
    with ZipFile(data,'w') as archive: archive.writestr('note.txt','MODIFIED')
    before=(root/'live.zip').stat()
    (root/'live.zip').write_bytes(data.getvalue())
    os.utime(root/'live.zip',ns=(before.st_atime_ns,before.st_mtime_ns+10_000_000))
    assert client.get(route,headers=headers,params={'path':'live.zip','revision':rev,'entry':0}).status_code==409


def test_root_binding_and_login_revocation_are_checked_for_each_request(client,native,monkeypatch):
    headers,session,_,root,*_=native
    (root/'live.txt').write_bytes(b'same physical file')
    other=root.parent/'replacement-root';other.mkdir()
    try: (other/'live.txt').hardlink_to(root/'live.txt')
    except OSError: pytest.skip('Hard links unavailable')
    value=ticket(client,native)
    if root.name=='project':
        with SessionLocal() as db:
            project=db.get(Project,db.get(ChatSession,session).project_id)
            project.local_path=str(other);db.commit()
    else: monkeypatch.setattr(desktop_shell,'_login',('live-native-session',other))
    assert stream(client,native,value).status_code==409,'A ticket is bound to the selected root, not just inode/timestamps'
    fresh=ticket(client,native)
    assert stream(client,native,fresh).status_code==200
    logout=client.post('/api/v1/auth/logout',headers=headers)
    assert logout.status_code in {200,204},logout.text
    assert stream(client,native,fresh).status_code==401


def test_expired_ticket_and_failed_reader_never_return_success(client,native,monkeypatch):
    from types import SimpleNamespace
    import time
    from app.core.errors import AppError
    headers,session,_,root,*_=native
    (root/'live.txt').write_bytes(b'current')
    value=ticket(client,native)
    monkeypatch.setattr('app.services.file_stream_tickets.time',SimpleNamespace(time=lambda:time.time()+3700))
    assert stream(client,native,value).status_code==401
    def timeout(*args,**kwargs): raise AppError(504,'native_file_timeout','The reader was stopped')
    monkeypatch.setattr('app.services.desktop_file_io.request',timeout)
    failed=client.get(f'/api/v1/sessions/{session}/files/workspace-content',headers=headers,params={'path':'live.txt'})
    assert failed.status_code==504 and failed.json()['error']['code']=='native_file_timeout'
