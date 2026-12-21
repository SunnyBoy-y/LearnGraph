from io import BytesIO
from stat import S_IFLNK
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.services.session_workspace import SessionWorkspaceService


def test_project_and_side_sessions_read_the_same_file_directory(client, register_user, auth_headers):
    from app.domain.models import ChatSession, Project

    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    owner = client.get('/api/v1/auth/me', headers=headers).json()['id']
    session_ids = []
    for title in ('Parent', 'Project sibling', 'Side', 'Nested side', 'Unrelated'):
        response = client.post('/api/v1/sessions', headers=headers, json={'title': title})
        assert response.status_code == 201, response.text
        session_ids.append(response.json()['id'])
    parent, sibling, side, nested, unrelated = session_ids
    with SessionLocal() as db:
        project = Project(workspace_id=workspace, title='Shared files')
        db.add(project)
        db.flush()
        db.get(ChatSession, parent).project_id = project.id
        db.get(ChatSession, sibling).project_id = project.id
        db.get(ChatSession, side).parent_session_id = parent
        db.get(ChatSession, nested).parent_session_id = side
        db.commit()
        files = SessionWorkspaceService(db, workspace, owner, get_settings())
        files.put_bytes(chat_session_id=parent, path='work/shared.txt', data=b'parent file')
        files.put_bytes(chat_session_id=nested, path='work/from-side.txt', data=b'side file')

    for session in (parent, sibling, side, nested):
        prefix = f'/api/v1/sessions/{session}/files'
        listing = client.get(prefix, headers=headers)
        assert listing.status_code == 200, listing.text
        assert {item['path'] for item in listing.json()} == {'work/shared.txt', 'work/from-side.txt'}
        for path, expected in (('work/shared.txt', b'parent file'), ('work/from-side.txt', b'side file')):
            response = client.get(prefix + '/workspace-content', params={'path': path}, headers=headers)
            assert response.status_code == 200, response.text
            assert response.content == expected
    assert client.get(
        f'/api/v1/sessions/{unrelated}/files/workspace-content',
        params={'path': 'work/shared.txt'}, headers=headers,
    ).status_code == 404


def test_session_file_preview_reads_only_scoped_persisted_content(client, register_user, auth_headers):
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    owner = client.get('/api/v1/auth/me', headers=headers).json()['id']
    session = client.post('/api/v1/sessions', headers=headers, json={'title': 'Preview'}).json()['id']
    other = client.post('/api/v1/sessions', headers=headers, json={'title': 'Other'}).json()['id']
    svg = b'<svg xmlns="http://www.w3.org/2000/svg"/>'
    buffer = BytesIO()
    with ZipFile(buffer, 'w', ZIP_DEFLATED) as archive:
        archive.writestr('docs/README.md', b'# Notes')
        archive.writestr('../outside.txt', b'not visible')
        symlink = ZipInfo('link.txt')
        symlink.create_system = 3
        symlink.external_attr = (S_IFLNK | 0o777) << 16
        archive.writestr(symlink, 'outside.txt')
        archive.writestr('oversized.txt', b'x' * (11 * 1024 * 1024))
    with SessionLocal() as db:
        service = SessionWorkspaceService(db, workspace, owner, get_settings())
        service.put_bytes(chat_session_id=session, path='work/vector.svg', data=svg)
        service.put_bytes(chat_session_id=session, path='work/docs.zip', data=buffer.getvalue())
        published = service.put_bytes(chat_session_id=session, path='outputs/docs.zip', data=buffer.getvalue())

    prefix = f'/api/v1/sessions/{session}/files'
    response = client.get(prefix + '/workspace-content', params={'path': 'work/vector.svg'}, headers=headers)
    assert response.status_code == 200, response.text
    assert response.content == svg
    assert response.headers['content-type'] == 'application/octet-stream'
    assert response.headers['content-disposition'].startswith('attachment;')
    downloaded = client.get(prefix + '/workspace-content', params={'path': 'work/docs.zip', 'download': True}, headers=headers)
    assert downloaded.content == buffer.getvalue()
    assert client.get(f'/api/v1/sessions/{other}/files/workspace-content', params={'path': 'work/vector.svg'}, headers=headers).status_code == 404
    assert client.get(prefix + '/workspace-content', params={'path': 'work/../vector.svg'}, headers=headers).status_code == 404
    foreign_token, foreign_ws, _, _ = register_user()
    assert client.get(prefix + '/workspace-content', params={'path': 'work/vector.svg'}, headers=auth_headers(foreign_token, foreign_ws)).status_code == 404

    global_archive = f"/api/v1/files/{published['file_id']}/archive"
    global_directory = client.get(global_archive, headers=headers)
    assert global_directory.status_code == 200, global_directory.text
    assert client.get(global_archive, params={'revision': global_directory.json()['revision'], 'entry': 0}, headers=headers).content == b'# Notes'
    assert client.get(global_archive, headers=auth_headers(foreign_token, foreign_ws)).status_code in (403, 404)

    for source in ({'path': 'work/docs.zip'}, {'file_id': published['file_id']}):
        response = client.get(prefix + '/archive', params=source, headers=headers)
        assert response.status_code == 200, response.text
        directory = response.json()
        assert [item['path'] for item in directory['entries']] == ['docs/README.md', 'oversized.txt']
        params = {**source, 'revision': directory['revision']}
        response = client.get(prefix + '/archive', params={**params, 'entry': 0}, headers=headers)
        assert response.status_code == 200, response.text
        assert response.content == b'# Notes'
        assert client.get(prefix + '/archive', params={**params, 'entry': 1}, headers=headers).status_code == 404
        assert client.get(prefix + '/archive', params={**params, 'entry': 2}, headers=headers).status_code == 404
        assert client.get(prefix + '/archive', params={**params, 'entry': 3}, headers=headers).status_code == 413
        assert client.get(prefix + '/archive', params={**params, 'entry': 0, 'revision': 'stale'}, headers=headers).status_code == 409


def test_docker_project_file_actions(client, register_user, auth_headers, monkeypatch):
    from app.domain.models import ChatSession, Project
    from app.services import project_files

    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    sessions = [client.post('/api/v1/sessions', headers=headers, json={'title': title}).json()['id']
                for title in ('First', 'Second', 'Standalone')]
    with SessionLocal() as db:
        project = Project(workspace_id=workspace, title='Test')
        db.add(project)
        db.flush()
        for sid in sessions[:2]:
            db.get(ChatSession, sid).project_id = project.id
        db.commit()
    first, second, other = [f'/api/v1/sessions/{sid}/files/project-tree' for sid in sessions]
    monkeypatch.setattr(project_files, 'running_in_container', lambda: False)
    assert client.get(first, headers=headers).status_code == 404
    monkeypatch.setattr(project_files, 'running_in_container', lambda: True)
    folder = {'operation': 'mkdir', 'path': '复习'}
    assert client.post(other, headers=headers, json=folder).status_code == 404
    assert client.post(first, headers=headers, json=folder).status_code == 200
    assert client.get(second, headers=headers).json()['folders'] == ['复习']
    assert client.post(first, headers=headers, json=folder).status_code == 409
    assert client.post(first, headers=headers, json=dict(folder, path='../bad')).status_code == 422
    upload = client.post('/api/v1/files?source=chat_attachment', headers=headers,
                         files={'file': ('notes.txt', b'hello', 'text/plain')})
    file_id = upload.json()['id']
    attach = {'operation': 'attach', 'file_id': file_id, 'path': 'notes.txt'}
    response = client.post(first, headers=headers, json=attach)
    assert response.status_code == 200, response.text
    move = dict(attach, operation='move', previous_path='notes.txt', path='复习/笔记.txt')
    response = client.post(second, headers=headers, json=move)
    assert response.status_code == 200, response.text
    assert client.post(first, headers=headers, json=move).status_code == 409
    item, = client.get(first, headers=headers).json()['files']
    assert item['filename'] == '笔记.txt' and item['file_id'] == file_id
    assert client.get(first.replace('project-tree', 'workspace-content'), headers=headers,
                      params={'path': item['path']}).content == b'hello'
    # Draft sessions inside a project inherit the project's file list and tree before sending text.
    project_files_res = client.get(f'/api/v1/projects/{project.id}/files', headers=headers)
    assert project_files_res.status_code == 200
    assert [f['file_id'] for f in project_files_res.json()] == [file_id]
    project_tree_res = client.get(f'/api/v1/projects/{project.id}/files/project-tree', headers=headers)
    assert project_tree_res.status_code == 200
    assert project_tree_res.json()['folders'] == ['复习']
    assert project_tree_res.json()['can_write'] is False
    assert [f['file_id'] for f in project_tree_res.json()['files']] == [file_id]
    assert client.get(f'/api/v1/projects/{project.id}/files/workspace-content', headers=headers,
                      params={'path': item['path']}).content == b'hello'


def test_large_jpeg_reduced_before_model_input(monkeypatch):
    from types import SimpleNamespace
    from PIL import Image
    from app.services import chat
    from app.core.errors import AppError
    import pytest

    monkeypatch.setattr(chat, 'MULTIMODAL_IMAGE_MAX_PIXELS', 100_000)
    original = BytesIO()
    Image.new('RGB', (1024, 768)).save(original, format='JPEG')
    file = SimpleNamespace(id='test', mime_type='image/jpeg', original_name='map.jpg')
    mime, data = chat.ChatService._prepare_multimodal_image(file, original.getvalue())
    assert mime == 'image/jpeg'
    assert Image.open(BytesIO(data)).size == (256, 192)
    with pytest.raises(AppError) as error:
        chat.ChatService._prepare_multimodal_image(file, original.getvalue()[:-100])
    assert error.value.code == 'invalid_image_attachment'
