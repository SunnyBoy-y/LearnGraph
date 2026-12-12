"""Deliver a stable, read-only snapshot of an existing native project file."""
import hashlib
from pathlib import PurePosixPath

from app.core.errors import AppError
from app.services import desktop_files, desktop_shell
from app.services.session_workspace import SessionWorkspaceService

TOOL='desktop_publish_file'
MAX_BYTES=64*1024*1024


def definition():
    return {'type':'function','function':{'name':TOOL,
        'description':'Deliver an EXISTING file from the current Windows project or terminal workspace as a downloadable, '
        'previewable file card. Use after desktop_shell_exec or a native Skill creates a report, document, image or other file. '
        'Reads a bounded immutable snapshot; does not rewrite, move or delete the source, execute it, or use Docker. '
        'path is project-relative and accepts Windows separators. Returned file_id remains valid if the original changes. '
        'Only publish files the user requested; do not publish configuration or credential files.',
        'parameters':{'type':'object','properties':{
            'path':{'type':'string','minLength':1,'maxLength':1024},
            'title':{'type':'string','minLength':1,'maxLength':180},
        },'required':['path'],'additionalProperties':False}}}


def publish(runtime,session_id,path,*,title=None):
    runtime._require_workspace_session(session_id)
    limit=min(int(runtime.settings.max_upload_bytes),MAX_BYTES)
    metadata,data=desktop_files.worker_request(runtime,session_id,'snapshot',path,limit_bytes=limit)
    workspace=SessionWorkspaceService(runtime.extensions.db,runtime.workspace_id,runtime.actor_id,runtime.settings)
    relative=metadata['path']
    view=workspace.put_bytes(chat_session_id=session_id,path=relative,data=data,role='output',
        source='desktop_publish',publish_file=True,commit=False,materialize_native=False)
    digest=hashlib.sha256(data).hexdigest()
    filename=PurePosixPath(relative).name
    result={**view,'path':relative,'sha256':digest,'title':title or filename,'filename':filename,
            'runtime_mode':'windows_native','immutable_snapshot':True,
            'download_path':f"/api/v1/files/{view['file_id']}/content"}
    runtime.audit.record(actor_id=runtime.actor_id,action='desktop.file_publish',resource_type='file',
        resource_id=view['file_id'],details={'path':relative,'sha256':digest,'size_bytes':len(data),'chat_session_id':session_id})
    runtime.extensions.db.commit()
    return result


def execute(runtime,arguments,*,session_id,turn_id):
    if not desktop_shell.enabled(runtime) or not turn_id:
        return runtime._failure('native_publish_unavailable','Native file delivery requires the active desktop owner and an interactive user turn')
    if (not isinstance(arguments,dict) or set(arguments)-{'path','title'}
            or not isinstance(arguments.get('path'),str) or not arguments['path'] or len(arguments['path'])>1024
            or 'title' in arguments and (not isinstance(arguments['title'],str) or not arguments['title'].strip()
                                       or len(arguments['title'])>180 or '\0' in arguments['title'])):
        return runtime._failure('native_publish_invalid','Provide an existing project-relative path and an optional title')
    result=publish(runtime,session_id,arguments['path'],title=arguments.get('title'))
    part={'type':'sandbox_artifact','status':'completed','data':{'kind':'file',**result}}
    return runtime._success(result,{'tool':TOOL,'platform':'windows_native','artifact':part},[])
