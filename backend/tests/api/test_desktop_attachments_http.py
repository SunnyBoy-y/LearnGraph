"""A non-indexed upload becomes actual native input bytes, not a virtual path."""
import json
from sqlalchemy import select

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.core.security import Principal
from app.domain.models import FileRecord,User,Workspace
from app.main import app
from app.services import desktop_shell
from app.services.agent_runtime import AgentToolRuntime
from app.services.mcp_skills import MCPAndSkillService


def test_uploaded_binary_is_materialized_and_visible_in_native_terminal_tree(client,register_user,auth_headers,monkeypatch,tmp_path):
    token,workspace_id,username,_=register_user('native-input-http')
    headers=auth_headers(token,workspace_id)
    chat=client.post('/api/v1/sessions',headers=headers,json={'title':'Native input'}).json()
    raw=b'PK\x03\x04\0\xffORIGINAL-BINARY-HTTP\x80'
    response=client.post('/api/v1/files?source=chat_attachment',headers=headers,
        files={'file':('original-input.zip',raw,'application/zip')})
    assert response.status_code==201,response.text
    file_id=response.json()['id']
    assert response.json()['parse_capability']=='attachment_only'
    root=tmp_path/'terminal-workspace'
    settings=get_settings().model_copy(update={'deployment_profile':'personal_desktop'})
    monkeypatch.setattr(desktop_shell,'_login',('native-input-http',root))
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    monkeypatch.setattr(desktop_shell,'is_native_host',lambda _:True)
    app.dependency_overrides[get_settings]=lambda:settings
    try:
        with SessionLocal() as db:
            user=db.scalar(select(User).where(User.username==username))
            principal=Principal(user_id=user.id,username=user.username,tenant_id=user.tenant_id,session_id='native-input-http')
            manager=MCPAndSkillService(db,workspace_id,user.id,settings,workspace=db.get(Workspace,workspace_id),principal=principal)
            runtime=AgentToolRuntime(workspace_id=workspace_id,actor_id=user.id,settings=settings,extensions=manager,
                                    sandbox=None,sandbox_authorized=False,search_provider=None)
            text,meta,_=runtime.execute({'id':'input-http','function':{'name':'read_session_file','arguments':json.dumps({
                'file_id':file_id,'target':'workspace'})}},allowed_domains=[],chat_session_id=chat['id'],
                source_message_id='interactive-input',disclosed_tool_names={'read_session_file'})
            assert meta['status']=='completed',text
            result=json.loads(text)
            assert (root/result['workspace_path']).read_bytes()==raw
        base=f"/api/v1/sessions/{chat['id']}/files"
        listing=client.get(base+'/native-directory',headers=headers)
        assert listing.status_code==200 and any(row['name']=='inputs' for row in listing.json()['entries']),listing.text
        folder=result['workspace_path'].rsplit('/',1)[0]
        leaf=client.get(base+'/native-directory',headers=headers,params={'path':folder})
        assert leaf.status_code==200 and leaf.json()['entries'][0]['name']=='original-input.zip',leaf.text
        content=client.get(base+'/workspace-content',headers=headers,params={'path':result['workspace_path']})
        assert content.status_code==200 and content.content==raw
        assert client.get(base+'/native-directory',headers=headers,params={'path':'../outside'}).status_code==404
    finally: app.dependency_overrides.pop(get_settings,None)
