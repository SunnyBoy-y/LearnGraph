"""Render the packaged UI in a separate browser using a disposable desktop DB."""
from pathlib import Path
import argparse
import json
import os
import subprocess
import sys
import tempfile
import threading


def seed_fixture(bundle: Path, root: Path, mcp_configuration=None):
    """Only a developer-owned temporary profile; never read real tool configs."""
    if any((root/name).exists() for name in ('learngraph.db','sample-project','synthetic-home','mcp-native','.env')):
        raise RuntimeError('Refusing to seed an existing profile or overwrite sample files.')
    if mcp_configuration not in (None, 'healthy', 'unreadable'):
        raise ValueError('Unknown synthetic MCP configuration mode')
    os.chdir(root)
    for name in list(os.environ):
        if name.upper().startswith('LEARNGRAPH_'):
            del os.environ[name]
    url='sqlite:///'+(root/'learngraph.db').as_posix()
    os.environ.update(LEARNGRAPH_DATABASE_URL=url,LEARNGRAPH_STORAGE_ROOT=str(root/'storage'),
                     LEARNGRAPH_MEMORY_ROOT=str(root/'memory'),LEARNGRAPH_DEPLOYMENT_PROFILE='personal_desktop')
    sys.path.insert(0,str(bundle))
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session
    from app.core.config import Settings
    from app.core.database import Base
    from app.domain.models import Project,ChatSession
    from app.domain.schemas.extensions import MCPServerCreateRequest, SkillPackageCreateRequest
    from app.services.desktop_identity import ensure_desktop_owner
    from app.services.skill_package import SkillPackageService
    from app.services.mcp_skills import MCPAndSkillService
    project=root/'sample-project'
    (project/'src').mkdir(parents=True)
    (project/'notes').mkdir()
    (project/'empty-folder').mkdir()
    (project/'README.md').write_text('# Desktop sample\n\nA disposable project for checking the native file tree.\n',encoding='utf-8')
    (project/'src'/'example.py').write_text('print("LearnGraph desktop")\n',encoding='utf-8')
    (project/'notes'/'review.txt').write_text('Project files and conversation attachments remain separate.\n',encoding='utf-8')
    home=root/'synthetic-home'
    (home/'.codex').mkdir(parents=True)
    (home/'.cc-switch').mkdir()
    (home/'.codex'/'config.toml').write_text('model="sample-model"\nmodel_provider="relay"\n[model_providers.relay]\nbase_url="https://codex-preview.example/v1"\nwire_api="responses"\n',encoding='utf-8')
    (home/'.codex'/'auth.json').write_text(json.dumps({'OPENAI_API_KEY':'synthetic-preview-key-not-real'}),encoding='utf-8')
    (home/'.cc-switch'/'config.json').write_text(json.dumps({'providers':[{'name':'Sample relay','settingsConfig':{'env':{
        'ANTHROPIC_BASE_URL':'https://switch-preview.example','ANTHROPIC_AUTH_TOKEN':'synthetic-preview-key-not-real'}}}]}),encoding='utf-8')
    engine=create_engine(url)
    try:
        Base.metadata.create_all(engine)
        with Session(engine) as db:
            secret_options = {'secret_provider':'environment','master_key':'synthetic-mcp-preview-only-key'} if mcp_configuration else {}
            if mcp_configuration:
                (root/'.env').write_text('LEARNGRAPH_SECRET_PROVIDER=environment\nLEARNGRAPH_MASTER_KEY=synthetic-mcp-preview-only-key\n',encoding='utf-8')
            settings=Settings(_env_file=None,deployment_profile='personal_desktop',**secret_options)
            ensure_desktop_owner(db,settings)
            db.add(Project(id='preview-project',workspace_id='admin-workspace',title='Desktop sample',local_path=str(project)))
            db.add(ChatSession(id='preview-chat',workspace_id='admin-workspace',title='Project files',project_id='preview-project'))
            db.commit()
            packages=SkillPackageService(db,'admin-workspace','bootstrap-admin',settings)
            skill=packages.create_package(SkillPackageCreateRequest(skill_key='preview-native-skill',name='Desktop skill sample',source='synthetic-preview'))
            packages._write_file_bytes(skill,'scripts/example.py',b'print("LearnGraph desktop skill")\n',invalidate=False)
            packages._recompute_package_state(skill)
            extensions=MCPAndSkillService(db,'admin-workspace','bootstrap-admin',settings)
            server=extensions.create_server(MCPServerCreateRequest(server_key='preview-native-mcp',
                display_name='Desktop MCP sample',source='synthetic-preview',version='1',transport='stdio',
                manifest={'identity':'preview-native-mcp','requested_tools':['list_notes'],'permissions':['file.read']}))
            server.last_error='Local launch configuration has not been registered or approved.'
            db.commit()
            from datetime import timedelta
            from app.core.security import Principal
            from app.domain.models import AuthSession, Message, MessageVersion, MessagePartRecord, User, Workspace, utc_now
            from app.services import desktop_shell
            from app.services.agent_runtime import AgentToolRuntime
            user=db.get(User,'bootstrap-admin')
            auth=AuthSession(id='preview-file-seed',user_id=user.id,tenant_id=user.tenant_id,
                token_hash='synthetic-preview-not-a-login-token',expires_at=utc_now()+timedelta(minutes=10))
            db.add(auth);db.commit()
            desktop_shell.register_login(auth.id,root)
            principal=Principal(user_id=user.id,username=user.username,tenant_id=user.tenant_id,session_id=auth.id)
            extensions=MCPAndSkillService(db,'admin-workspace',user.id,settings,
                workspace=db.get(Workspace,'admin-workspace'),principal=principal)
            if mcp_configuration:
                from app.services import desktop_mcp
                sample=project/'sample-mcp.py'
                sample.write_text('import json,sys\nfor line in sys.stdin:\n'
                    " m=json.loads(line);method=m['method']\n"
                    " if method=='notifications/initialized':continue\n"
                    " if method=='server/discover':reply={'error':{'code':-32601}}\n"
                    " elif method=='initialize':reply={'result':{'protocolVersion':'2025-11-25','capabilities':{'tools':{}},'serverInfo':{'name':'synthetic-preview'}}}\n"
                    " elif method=='tools/list':reply={'result':{'tools':[{'name':'list_notes','inputSchema':{'type':'object'}}]}}\n"
                    " else:reply={'result':{'content':[{'type':'text','text':'Synthetic MCP preview'}]}}\n"
                    " print(json.dumps({'jsonrpc':'2.0','id':m.get('id'),**reply}),flush=True)\n",encoding='utf-8')
                desktop_mcp.register(extensions,server.id,command=['python','-u',str(sample)],cwd=str(project),
                    environment={'PREVIEW_API_KEY':'synthetic-mcp-fixture-secret'})
                if mcp_configuration=='unreadable':
                    next((root/'mcp-native').glob('*.json')).write_text('{}',encoding='utf-8')
            runtime=AgentToolRuntime(workspace_id='admin-workspace',actor_id=user.id,settings=settings,
                extensions=extensions,sandbox=None,sandbox_authorized=False,search_provider=None)
            from pypdf import PdfWriter
            from pypdf.generic import DecodedStreamObject,DictionaryObject,NameObject
            writer=PdfWriter()
            page=writer.add_blank_page(width=612,height=792)
            font=writer._add_object(DictionaryObject({NameObject('/Type'):NameObject('/Font'),
                NameObject('/Subtype'):NameObject('/Type1'),NameObject('/BaseFont'):NameObject('/Helvetica')}))
            page[NameObject('/Resources')]=DictionaryObject({NameObject('/Font'):DictionaryObject({NameObject('/F1'):font})})
            content=DecodedStreamObject();content.set_data(b'BT /F1 18 Tf 40 720 Td (Native live PDF proof) Tj ET\n')
            page[NameObject('/Contents')]=writer._add_object(content)
            # Keep a large unreferenced stream: rendering should need ranges, not the entire file.
            padding=DecodedStreamObject();padding.set_data(b'P'*(20*1024*1024))
            writer._add_object(padding)
            writer.write(project/'large-live.pdf')
            (project/'live-note.txt').write_text('LIVE VERSION ONE\n',encoding='utf-8')
            (project/'exports').mkdir()
            report=project/'exports/weekly-study-report.txt'
            report.write_text('NATIVE SNAPSHOT PROOF\nA stable report saved from the native project.\n',encoding='utf-8')
            text,meta,_=runtime.execute({'id':'preview-native-publish','function':{'name':'desktop_publish_file',
                'arguments':json.dumps({'path':'exports/weekly-study-report.txt','title':'Native project report'})}},
                allowed_domains=[],chat_session_id='preview-chat',source_message_id='preview-synthetic-turn',
                disclosed_tool_names={'desktop_publish_file'})
            if meta.get('status')!='completed':
                raise RuntimeError('Could not seed native delivery: '+text)
            part=meta['artifact']
            message=Message(id='preview-native-file-message',workspace_id='admin-workspace',session_id='preview-chat',
                role='assistant',status='completed',content='',parts=[part])
            version=MessageVersion(id='preview-native-file-version',workspace_id='admin-workspace',
                message_id=message.id,version=1,status='completed')
            db.add_all([message,version]);db.flush()
            db.add(MessagePartRecord(id='preview-native-file-part',workspace_id='admin-workspace',
                message_version_id=version.id,ordinal=0,part_type=part['type'],status='completed',data=part['data']))
            from app.domain.models import FileReference
            from app.services.session_workspace import BlobStore
            import hashlib
            input_chat=ChatSession(id='preview-input-chat',workspace_id='admin-workspace',title='Original native input')
            db.add(input_chat);db.flush()
            raw=b'PK\x03\x04\0\xffORIGINAL-NATIVE-INPUT\x80'
            blobs=BlobStore(db,'admin-workspace',settings)
            blob=blobs.put_bytes(raw,mime_type='application/zip')
            attached=blobs.ensure_file_record(blob=blob,original_name='original-input.zip',actor_id=user.id,source='chat_attachment')
            user_message=Message(id='preview-input-user-message',workspace_id='admin-workspace',session_id=input_chat.id,
                role='user',status='completed',content='Prepare the original input for native Windows tools.')
            user_version=MessageVersion(id='preview-input-user-version',workspace_id='admin-workspace',
                message_id=user_message.id,version=1,status='completed')
            db.add_all([user_message,user_version]);db.flush()
            db.add(FileReference(workspace_id='admin-workspace',file_id=attached.id,target_type='message',
                target_id=user_message.id,relation='attachment'))
            db.add(MessagePartRecord(id='preview-input-user-text',workspace_id='admin-workspace',message_version_id=user_version.id,
                ordinal=0,part_type='text',status='completed',content=user_message.content,data={}))
            db.commit()
            text,meta,_=runtime.execute({'id':'preview-input-copy','function':{'name':'read_session_file',
                'arguments':json.dumps({'file_id':attached.id,'target':'workspace'})}},allowed_domains=[],
                chat_session_id=input_chat.id,source_message_id=user_message.id,disclosed_tool_names={'read_session_file'})
            if meta.get('status')!='completed': raise RuntimeError('Could not prepare input fixture: '+text)
            prepared=json.loads(text)
            physical=root/'terminal-workspace'/prepared['workspace_path']
            (root/'native-input-proof.json').write_text(json.dumps({'path':prepared['workspace_path'],'file_id':attached.id,
                'exists':physical.is_file(),'sha256':hashlib.sha256(raw).hexdigest(),
                'bytes_match':physical.is_file() and physical.read_bytes()==raw}),encoding='utf-8')
            auth.revoked_at=utc_now()
            db.commit()
            report.write_text('LIVE FILE CHANGED AFTER PUBLICATION\n',encoding='utf-8')
    finally:
        engine.dispose()


def preview(bundle: Path, *, fixture=False, duration=None, mcp_configuration=None):
    with tempfile.TemporaryDirectory(prefix="LearnGraphUiPreview-") as scratch:
        root = Path(scratch)
        environment=dict(os.environ)
        if fixture:
            seeded=subprocess.run([str(bundle/'python/python.exe'),'-I',str(Path(__file__).resolve()),'--seed',str(bundle),str(root),
                                   *([mcp_configuration] if mcp_configuration else [])],
                                  capture_output=True,creationflags=subprocess.CREATE_NO_WINDOW)
            if seeded.returncode:
                raise RuntimeError(seeded.stderr.decode('utf-8',errors='replace')[-5000:])
            environment.update(USERPROFILE=str(root/'synthetic-home'),HOME=str(root/'synthetic-home'),CODEX_HOME=str(root/'synthetic-home'/'.codex'))
            for key in ('OPENAI_API_KEY','ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','DASHSCOPE_API_KEY','DEEPSEEK_API_KEY','GEMINI_API_KEY','CODEX_API_KEY'):
                environment.pop(key,None)
        with (root / "startup.log").open("wb") as log:
            process = subprocess.Popen(
                [str(bundle / "python/python.exe"), "-I", "-u", str(bundle / "desktop_host.py"),
                 str(root), str(bundle / "ui"), "--port", "0"],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log,
                creationflags=subprocess.CREATE_NO_WINDOW,env=environment,
            )
            timer = threading.Timer(duration or 1200, process.kill)
            timer.daemon = True
            timer.start()
            try:
                line = process.stdout.readline()
                if not line:
                    raise RuntimeError((root / "startup.log").read_text(encoding="utf-8", errors="replace")[-4000:])
                print(json.dumps({"url": json.loads(line)["url"], "profile": str(root)}), flush=True)
                if duration is None:
                    input("Press Enter to close the isolated preview. ")
                else:
                    process.wait()
            finally:
                process.stdin.close()
                try:
                    process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                process.stdout.close()
                timer.cancel()


if __name__ == "__main__":
    if sys.argv[1:2]==['--seed']:
        seed_fixture(Path(sys.argv[2]).resolve(),Path(sys.argv[3]).resolve(),sys.argv[4] if len(sys.argv)>4 else None)
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument('bundle', type=Path)
        parser.add_argument('--fixture', action='store_true')
        parser.add_argument('--mcp-configuration',choices=('healthy','unreadable'),help='Seed only synthetic, inert MCP configuration')
        parser.add_argument('--duration', type=int, help='Noninteractive preview lifetime in seconds (1-3600)')
        args = parser.parse_args()
        if args.duration is not None and not 1 <= args.duration <= 3600:
            parser.error('--duration must be between 1 and 3600 seconds')
        if args.mcp_configuration and not args.fixture:
            parser.error('--mcp-configuration requires --fixture')
        preview(args.bundle.resolve(), fixture=args.fixture, duration=args.duration,mcp_configuration=args.mcp_configuration)
