import hashlib
import json
import os
from pathlib import Path

import pytest

from app.core.config import get_settings
from app.main import app
from app.services import desktop_projects,desktop_shell


@pytest.mark.skipif(os.name != 'nt', reason='Executes a real Windows native Skill process')
def test_native_skill_script_http_runs_original_bytes_without_docker(client,register_user,auth_headers,monkeypatch,tmp_path):
    token,workspace,*_=register_user('native-skill-run')
    headers=auth_headers(token,workspace)
    settings=get_settings().model_copy(update={'deployment_profile':'personal_desktop'})
    monkeypatch.setattr(desktop_shell,'_login',('native-test',tmp_path/'terminal-workspace'))
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    monkeypatch.setattr(desktop_shell,'is_native_host',lambda _:True)
    monkeypatch.setattr('app.services.skill_sandbox_run.SandboxAgentWorkspaceService',lambda *a,**kw:(_ for _ in ()).throw(AssertionError('No Docker construction')))
    app.dependency_overrides[get_settings]=lambda:settings
    try:
        created=client.post('/api/v1/skills/packages',headers=headers,json={
            'skill_key':'native-http-proof','name':'Native HTTP proof','with_sample_script':True})
        assert created.status_code==201,created.text
        skill=created.json()
        run=client.post(f"/api/v1/skills/{skill['id']}/sandbox-run",headers=headers,json={'script_path':'scripts/hello.py'})
        assert run.status_code==200,run.text
        data=run.json()
        assert data['status']=='succeeded' and data['runtime_mode']=='windows_native',data
        assert data['stdout_summary']=='hello from skill desktop' and not data['job_id']
        status=client.get(f"/api/v1/skills/{skill['id']}/sandbox-runs/{data['invocation_id']}",headers=headers)
        assert status.status_code==200 and status.json()['status']=='succeeded',status.text
        listing=client.get(f"/api/v1/sessions/{data['chat_session_id']}/files/native-directory",headers=headers)
        assert listing.status_code==200 and any(row['name']=='skills' for row in listing.json()['entries'])
    finally:
        app.dependency_overrides.pop(get_settings,None)


def test_web_cannot_read_native_directories_or_discover_home_configs(client,register_user,auth_headers,monkeypatch):
    token,workspace,*_=register_user('native-isolation')
    headers=auth_headers(token,workspace)
    session=client.post('/api/v1/sessions',headers=headers,json={'title':'Web files'}).json()
    result=client.get(f"/api/v1/sessions/{session['id']}/files/native-directory",headers=headers)
    assert result.status_code==403,result.text
    result=client.post(f"/api/v1/sessions/{session['id']}/files/native-directory/open",headers=headers,json={'path':''})
    assert result.status_code==403,result.text
    monkeypatch.setattr('app.services.desktop_provider_sources.local_sources',lambda _:(_ for _ in ()).throw(AssertionError('No home config reads on server')))
    result=client.get('/api/v1/providers/config-import/sources',headers=headers)
    assert result.status_code==200 and result.json()['scope']=='deployment_server'


def test_native_directory_http_is_lazy_and_keeps_attachment_listing_separate(client,register_user,auth_headers,monkeypatch,tmp_path):
    token,workspace,*_=register_user('native-tree')
    headers=auth_headers(token,workspace)
    settings=get_settings().model_copy(update={'deployment_profile':'personal_desktop'})
    monkeypatch.setattr(desktop_shell,'_login',('native-test',tmp_path/'terminal-workspace'))
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    monkeypatch.setattr(desktop_shell,'is_native_host',lambda _:True)
    monkeypatch.setattr(desktop_projects,'require_owner',lambda *args:tmp_path/'projects')
    app.dependency_overrides[get_settings]=lambda:settings
    try:
        project=client.post('/api/v1/projects',headers=headers,json={'title':'Lazy folder'}).json()
        folder=Path(project['local_path'])
        (folder/'empty').mkdir()
        (folder/'src').mkdir()
        (folder/'src'/'note.txt').write_text('Native text')
        session=client.post('/api/v1/sessions',headers=headers,json={'title':'Native tree','project_id':project['id']}).json()
        url=f"/api/v1/sessions/{session['id']}/files/native-directory"
        root=client.get(url,headers=headers)
        assert root.status_code==200,root.text
        assert [item['name'] for item in root.json()['entries']]==['empty','src']
        child=client.get(url,headers=headers,params={'path':'src'})
        assert child.status_code==200 and child.json()['entries'][0]['path']=='src/note.txt'
        opened=[]
        monkeypatch.setattr('app.services.desktop_files.os.startfile',lambda *args:opened.append(args),raising=False)
        shown=client.post(url+'/open',headers=headers,json={'path':'src'})
        assert shown.status_code==200 and shown.json()=={'opened':True}
        assert opened==[(str(folder/'src'),'explore')]
        assert client.post(url+'/open',headers=headers,json={'path':'../outside'}).status_code==404
        assert client.post(url+'/open',headers=headers,json={'path':'src/note.txt'}).status_code==404
        escaped=client.get(url,headers=headers,params={'path':'../outside'})
        assert escaped.status_code==404
        attached=client.get(f"/api/v1/sessions/{session['id']}/files",headers=headers,params={'include_native':'false'})
        assert attached.status_code==200 and attached.json()==[]
        content=client.get(f"/api/v1/sessions/{session['id']}/files/workspace-content",headers=headers,params={'path':'src/note.txt'})
        assert content.content==b'Native text'
    finally:
        app.dependency_overrides.pop(get_settings,None)


def test_native_codex_import_previews_then_commits_without_rewriting_config(client,register_user,auth_headers,monkeypatch,tmp_path):
    token,workspace,*_=register_user('native-import')
    headers=auth_headers(token,workspace)
    settings=get_settings().model_copy(update={'deployment_profile':'personal_desktop'})
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    monkeypatch.setattr(desktop_shell,'is_native_host',lambda _:True)
    monkeypatch.setattr(Path,'home',lambda:tmp_path)
    monkeypatch.delenv('CODEX_HOME',raising=False)
    folder=tmp_path/'.codex'
    folder.mkdir()
    (folder/'config.toml').write_text('model_provider="relay"\nmodel="test-model"\n[model_providers.relay]\nbase_url="https://relay.example/v1"\nwire_api="responses"\n')
    (folder/'auth.json').write_text(json.dumps({'OPENAI_API_KEY':'synthetic-private-config-key'}))
    before=hashlib.sha256((folder/'auth.json').read_bytes()).hexdigest()
    app.dependency_overrides[get_settings]=lambda:settings
    try:
        sources=client.get('/api/v1/providers/config-import/sources',headers=headers)
        assert sources.status_code==200,sources.text
        assert sources.json()['scope']=='local_desktop' and 'synthetic-private' not in sources.text
        preview=client.post('/api/v1/providers/config-import/preview',headers=headers,json={'source_ids':['native-codex']})
        assert preview.status_code==200,preview.text
        data=preview.json()
        assert 'synthetic-private' not in preview.text and len(data['candidates'])==1
        payload={'preview_id':data['preview_id'],'candidate_ids':[data['candidates'][0]['id']]}
        saved=client.post('/api/v1/providers/config-import/commit',headers=headers,json=payload)
        assert saved.status_code==200,saved.text
        assert len(saved.json()['created'])==1 and 'synthetic-private' not in saved.text
        repeated=client.post('/api/v1/providers/config-import/commit',headers=headers,json=payload)
        assert repeated.json()==saved.json()
        assert hashlib.sha256((folder/'auth.json').read_bytes()).hexdigest()==before
    finally:
        app.dependency_overrides.pop(get_settings,None)
