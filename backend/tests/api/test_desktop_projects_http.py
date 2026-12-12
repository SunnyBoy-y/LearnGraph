from pathlib import Path

from app.core.config import get_settings
from app.main import app
from app.services import desktop_projects, desktop_shell


def test_web_rejects_native_paths_and_native_picker(client, register_user, auth_headers, tmp_path):
    token, workspace, *_ = register_user('webfolders')
    headers = auth_headers(token, workspace)
    result = client.post('/api/v1/projects', headers=headers, json={'title': 'Web', 'local_path': str(tmp_path / 'forbidden')})
    assert result.status_code == 422, result.text
    assert not (tmp_path / 'forbidden').exists()
    result = client.post('/api/v1/desktop/project-directory', headers=headers)
    assert result.status_code == 403, result.text


def test_project_create_read_import_and_external_edits_through_http(client, register_user, auth_headers, monkeypatch, tmp_path):
    token, workspace, *_ = register_user('nativefolders')
    headers = auth_headers(token, workspace)
    settings = get_settings().model_copy(update={'deployment_profile': 'personal_desktop'})
    monkeypatch.setattr(desktop_shell, '_login', ('http-desktop-test', tmp_path / 'terminal-workspace'))
    monkeypatch.setattr(desktop_shell, 'enabled', lambda _: True)
    monkeypatch.setattr(desktop_shell, 'is_native_host', lambda _: True)
    monkeypatch.setattr(desktop_projects, 'require_owner', lambda *_: tmp_path / 'projects')
    app.dependency_overrides[get_settings] = lambda: settings
    try:
        result = client.post('/api/v1/projects', headers=headers, json={'title': 'HTTP folder'})
        assert result.status_code == 201, result.text
        project = result.json()
        folder = Path(project['local_path'])
        assert folder.is_dir()
        assert client.get(f"/api/v1/projects/{project['id']}", headers=headers).json()['local_path'] == str(folder)
        session = client.post('/api/v1/sessions', headers=headers, json={'title': 'Folder chat', 'project_id': project['id']})
        assert session.status_code == 201, session.text
        session_id = session.json()['id']
        upload = client.post('/api/v1/files', headers=headers, files={'file': ('notes.txt', b'imported', 'text/plain')})
        assert upload.status_code == 201, upload.text
        linked = client.post(f"/api/v1/files/{upload.json()['id']}/references", headers=headers,
                             json={'target_type': 'project', 'target_id': project['id'], 'relation': 'reference'})
        assert linked.status_code == 201, linked.text
        assert (folder / 'notes.txt').read_bytes() == b'imported'
        (folder / 'notes.txt').write_bytes(b'changed with an external editor')
        listed = client.get(f'/api/v1/sessions/{session_id}/files', headers=headers)
        assert listed.status_code == 200, listed.text
        assert any(item['path'] == 'notes.txt' for item in listed.json())
        content = client.get(f'/api/v1/sessions/{session_id}/files/workspace-content', headers=headers, params={'path': 'notes.txt'})
        assert content.status_code == 200, content.text
        assert content.content == b'changed with an external editor'
        traversal = client.get(f'/api/v1/sessions/{session_id}/files/workspace-content', headers=headers, params={'path': '../outside'})
        assert traversal.status_code == 404
        duplicate = client.post('/api/v1/projects', headers=headers, json={'title': 'Duplicate', 'local_path': str(folder)})
        assert duplicate.status_code == 409, duplicate.text
    finally:
        app.dependency_overrides.pop(get_settings, None)
