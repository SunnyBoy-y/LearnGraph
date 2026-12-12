"""Published native bytes use normal authenticated preview/download endpoints."""
import json
from pathlib import Path

from sqlalchemy import select

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.core.security import Principal
from app.domain.models import User, Workspace
from app.services import desktop_shell
from app.services.agent_runtime import AgentToolRuntime
from app.services.mcp_skills import MCPAndSkillService


def test_native_agent_snapshot_download_and_stream_survive_source_deletion(client,register_user,auth_headers,monkeypatch,tmp_path):
    token,workspace_id,username,_=register_user('native-file-delivery')
    headers=auth_headers(token,workspace_id)
    chat=client.post('/api/v1/sessions',headers=headers,json={'title':'Native delivery'}).json()
    root=tmp_path/'terminal-workspace';root.mkdir()
    source=root/'report.txt';source.write_bytes(b'immutable-native-file')
    settings=get_settings().model_copy(update={'deployment_profile':'personal_desktop'})
    monkeypatch.setattr(desktop_shell,'_login',('synthetic-native-file-session',root))
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    monkeypatch.setattr(desktop_shell,'is_native_host',lambda _:True)
    with SessionLocal() as db:
        user=db.scalar(select(User).where(User.username==username))
        principal=Principal(user_id=user.id,username=user.username,tenant_id=user.tenant_id,session_id='synthetic-native-file-session')
        workspace=db.get(Workspace,workspace_id)
        manager=MCPAndSkillService(db,workspace_id,user.id,settings,workspace=workspace,principal=principal)
        runtime=AgentToolRuntime(workspace_id=workspace_id,actor_id=user.id,settings=settings,extensions=manager,
                                sandbox=None,sandbox_authorized=False,search_provider=None)
        text,meta,_=runtime.execute({'id':'native-output','function':{'name':'desktop_publish_file',
            'arguments':json.dumps({'path':'report.txt','title':'Display title'})}},allowed_domains=[],
            chat_session_id=chat['id'],source_message_id='synthetic-user-turn',disclosed_tool_names={'desktop_publish_file'})
        assert meta['status']=='completed',text
        published=json.loads(text)
    source.unlink()
    route=f"/api/v1/files/{published['file_id']}"
    response=client.get(route+'/content',headers=headers)
    assert response.status_code==200 and response.content==b'immutable-native-file',response.text
    assert 'report.txt' in response.headers['content-disposition']
    ticket=client.get(route+'/stream-ticket',headers=headers)
    assert ticket.status_code==200,ticket.text
    streamed=client.get(route+'/stream',params={'ticket':ticket.json()['ticket']})
    assert streamed.status_code==200 and streamed.content==b'immutable-native-file'
    assert client.get(route+'/content').status_code==401
    other_token,other_workspace,*_=register_user('other-file-reader')
    assert client.get(route+'/content',headers=auth_headers(other_token,other_workspace)).status_code in {403,404}
