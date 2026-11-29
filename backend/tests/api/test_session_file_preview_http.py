from io import BytesIO
from stat import S_IFLNK
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.services.session_workspace import SessionWorkspaceService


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
