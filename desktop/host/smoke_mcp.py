"""Packaged native MCP proof; disposable state and synthetic code, no real consent."""
from datetime import timedelta
import json
import os
from pathlib import Path
import sys
import tempfile


def test_mcp(bundle):
    previous=Path.cwd()
    with tempfile.TemporaryDirectory(prefix='LearnGraphMcpProof-') as scratch:
        root=Path(scratch).resolve()
        try:
            os.chdir(root)
            for key in list(os.environ):
                if key.upper().startswith('LEARNGRAPH_'): del os.environ[key]
            os.environ['LEARNGRAPH_DEPLOYMENT_PROFILE']='personal_desktop'
            sys.path.insert(0,str(bundle))
            from sqlalchemy import create_engine
            from sqlalchemy.orm import Session
            from app.core.config import Settings
            from app.core.database import Base
            from app.core.security import Principal
            from app.domain.models import AuthSession, ChatSession, Workspace, utc_now
            from app.domain.schemas.extensions import MCPServerCreateRequest, PermissionDecisionRequest
            from app.services import desktop_mcp,desktop_shell,mcp_skills
            from app.services.agent_runtime import AgentToolRuntime
            from app.services.desktop_identity import ensure_desktop_owner
            settings=Settings(_env_file=None,deployment_profile='personal_desktop',sandbox_enabled=False,
                secret_provider='environment',master_key='synthetic-mcp-proof-key',storage_root=root/'storage',memory_root=root/'memory')
            engine=create_engine(f"sqlite:///{(root/'proof.db').as_posix()}")
            Base.metadata.create_all(engine)
            consent,container=desktop_shell._approve,mcp_skills.DockerStdioMCPRunner
            def no_container(*a,**kw): raise AssertionError('Native MCP tried Docker')
            approvals=[]
            try:
                with Session(engine) as db:
                    user=ensure_desktop_owner(db,settings)
                    auth=AuthSession(id='mcp-proof-login',user_id=user.id,tenant_id=user.tenant_id,
                        token_hash='synthetic-only',expires_at=utc_now()+timedelta(hours=1))
                    db.add_all([auth,ChatSession(id='mcp-proof-chat',workspace_id='admin-workspace',title='MCP proof')]);db.commit()
                    desktop_shell.register_login(auth.id,root)
                    desktop_shell._approve=lambda *a: approvals.append(a) or True
                    mcp_skills.DockerStdioMCPRunner=no_container
                    principal=Principal(user_id=user.id,username=user.username,tenant_id=user.tenant_id,session_id=auth.id)
                    workspace=db.get(Workspace,'admin-workspace')
                    manager=mcp_skills.MCPAndSkillService(db,workspace.id,user.id,settings,workspace=workspace,principal=principal)
                    server=manager.create_server(MCPServerCreateRequest(server_key='packaged-mcp',display_name='Packaged MCP',
                        transport='stdio',source='test',version='1',agent_auto_invoke=True,
                        manifest={'identity':'packaged-mcp','requested_tools':['proof'],'permissions':[]}))
                    code="""import json,os,sys
for line in sys.stdin:
 m=json.loads(line);method=m['method']
 if method=='notifications/initialized':continue
 if method=='server/discover':r={'supportedVersions':['2026-07-28'],'capabilities':{'tools':{}},'_meta':{'io.modelcontextprotocol/serverInfo':{'name':'packaged-native'}}}
 elif method=='tools/list':r={'tools':[{'name':'proof','inputSchema':{'type':'object'}}]}
 elif method=='tools/call':r={'content':[{'type':'text','text':'PACKAGED-NATIVE:'+os.environ.get('PROOF_SECRET','missing')+':'+os.environ.get('LEARNGRAPH_MASTER_KEY','clean')}]}
 else:raise RuntimeError(method)
 print(json.dumps({'jsonrpc':'2.0','id':m['id'],'result':r}),flush=True)
"""
                    script=root/'server with spaces.py';script.write_text(code)
                    desktop_mcp.register(manager,server.id,command=['python','-u',str(script)],cwd=str(root),
                                         environment={'PROOF_SECRET':'synthetic-encrypted-value'})
                    assert not approvals and server.runner_image_digest is None
                    manager.approve_stdio_launch_spec(server.id,expected_hash=server.launch_spec_hash)
                    manager.refresh_server(server.id)
                    manager.authorize_server(server.id,PermissionDecisionRequest(decision='always',permissions=server.required_permissions,reason='test'))
                    runtime=AgentToolRuntime(workspace_id=workspace.id,actor_id=user.id,settings=settings,
                        extensions=manager,sandbox=None,sandbox_authorized=False,search_provider=None)
                    name=manager._agent_mcp_function_name(server.id,'proof')
                    assert any(d['function']['name']==name for d in runtime.definitions(agent_mode_enabled=True,web_search_enabled=False))
                    call={'id':'packaged-mcp','function':{'name':name,'arguments':'{}'}}
                    os.environ['LEARNGRAPH_MASTER_KEY']='synthetic-not-inherited'
                    approvals.clear()
                    text,meta,_=runtime.execute(call,allowed_domains=[],chat_session_id='mcp-proof-chat',source_message_id='interactive-mcp-proof',disclosed_tool_names={name})
                    value=json.loads(text)
                    assert meta['status']=='completed' and value['status']=='succeeded',value
                    assert value['result']['content'][0]['text']=='PACKAGED-NATIVE:[REDACTED]:clean',value
                    assert len(approvals)==1 and 'synthetic-encrypted-value' not in str(approvals)
                    desktop_shell._approve=lambda *a:False
                    text,meta,_=runtime.execute(call,allowed_domains=[],chat_session_id='mcp-proof-chat',source_message_id='denied-mcp-proof',disclosed_tool_names={name})
                    assert meta['status']=='failed' and 'declined' in text.lower(),text
            finally:
                desktop_shell._approve=consent;mcp_skills.DockerStdioMCPRunner=container
                engine.dispose()
        finally: os.chdir(previous)
    print('PASS: packaged Agent discovers and invokes native MCP with one confirmation per operation, encrypted/redacted env, no inherited app secret, declined execution blocked, no Docker (GUI consent stubbed).')


if __name__=='__main__': test_mcp(Path(sys.argv[1]).resolve())
