"""HTTP contracts never return native environment values or launch at registration."""
import pytest

from app.core.config import get_settings
from app.main import app
from app.services import desktop_platform, desktop_shell

pytestmark = pytest.mark.skipif(not desktop_platform.supported(), reason='Native Windows or macOS MCP configuration')


def test_native_mcp_http_registration_approval_and_secret_preservation(client,register_user,auth_headers,monkeypatch,tmp_path):
    tmp_path = tmp_path.resolve()
    token,workspace,*_=register_user('native-mcp-http')
    headers=auth_headers(token,workspace)
    settings=get_settings().model_copy(update={'deployment_profile':'personal_desktop'})
    monkeypatch.setattr(desktop_shell,'_login',('test-mcp-http',tmp_path/'terminal-workspace'))
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    monkeypatch.setattr(desktop_shell,'is_native_host',lambda _:True)
    monkeypatch.setattr(desktop_shell,'_approve',lambda *a:pytest.fail('Configuration must not run'))
    app.dependency_overrides[get_settings]=lambda:settings
    try:
        result=client.post('/api/v1/mcp/servers',headers=headers,json={'server_key':'native-http',
            'display_name':'Local HTTP proof','source':'test','version':'1','transport':'stdio',
            'manifest':{'identity':'native-http','requested_tools':['proof'],'permissions':[]}})
        assert result.status_code==201,result.text
        root='/api/v1/mcp/servers/'+result.json()['id']
        invalid=client.post(root+'/native-launch-spec',headers=headers,json={'command':[],
            'cwd':str(tmp_path),'environment':{'API_KEY':'synthetic-invalid-secret'},'extra':'synthetic-invalid-secret'})
        assert invalid.status_code==422 and 'synthetic-invalid-secret' not in invalid.text
        body={'command':['python',str(tmp_path / 'proof.py')],'cwd':str(tmp_path),
              'environment':{'SYNTHETIC_KEY':'synthetic-http-mcp-secret'}}
        result=client.post(root+'/native-launch-spec',headers=headers,json=body)
        assert result.status_code==200,result.text
        first=result.json()
        assert first['native_launch']['environment_names']==['SYNTHETIC_KEY']
        assert first['launch_status']=='unapproved' and first['runner_image_digest'] is None
        assert 'synthetic-http-mcp-secret' not in result.text
        assert 'synthetic-http-mcp-secret' not in next((tmp_path/'mcp-native').glob('*.json')).read_text()
        changed=client.post(root+'/native-launch-spec',headers=headers,json={'command':body['command'],'cwd':str(tmp_path)})
        assert changed.status_code==200 and changed.json()['native_launch']['environment_names']==['SYNTHETIC_KEY']
        assert client.post(root+'/stdio-launch-spec/approve',headers=headers).status_code==409
        stale=client.post(root+'/stdio-launch-spec/approve',headers=headers,params={'expected_launch_spec_hash':first['launch_spec_hash']})
        assert stale.status_code==409
        approved=client.post(root+'/stdio-launch-spec/approve',headers=headers,params={'expected_launch_spec_hash':changed.json()['launch_spec_hash']})
        assert approved.status_code==200,approved.text
        assert approved.json()['launch_status']=='approved'
        cleared=client.post(root+'/native-launch-spec',headers=headers,json={**body,'environment':{}})
        assert cleared.status_code==200 and cleared.json()['native_launch']['environment_names']==[]
        assert cleared.json()['launch_status']=='unapproved'
    finally: app.dependency_overrides.pop(get_settings,None)


def test_server_deployments_reject_native_mcp_configuration(client,register_user,auth_headers,monkeypatch,tmp_path):
    token,workspace,*_=register_user('server-mcp-http')
    headers=auth_headers(token,workspace)
    monkeypatch.setattr(desktop_shell,'_login',None)
    result=client.post('/api/v1/mcp/servers',headers=headers,json={'server_key':'server-http',
        'display_name':'Server proof','source':'test','version':'1','transport':'stdio',
        'manifest':{'identity':'server-http','requested_tools':['proof'],'permissions':[]}})
    assert result.status_code==201,result.text
    result=client.post('/api/v1/mcp/servers/'+result.json()['id']+'/native-launch-spec',headers=headers,
        json={'command':['python','server.py'],'cwd':str(tmp_path),'environment':{}})
    assert result.status_code==403,result.text
