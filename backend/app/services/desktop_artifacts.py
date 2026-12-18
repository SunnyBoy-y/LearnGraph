"""Deliver a stable, read-only snapshot of an existing native project file."""
import hashlib
from pathlib import PurePosixPath

from app.core.errors import AppError
from app.services import desktop_files, desktop_platform, desktop_shell
from app.services.session_workspace import SessionWorkspaceService

TOOL='desktop_publish_file'
MAX_BYTES=64*1024*1024
LOCAL_EXTENSIONS = {'.exe', '.msi', '.dmg', '.pkg', '.apk', '.zip', '.7z', '.tar', '.gz', '.mp4', '.mov', '.webm', '.mkv'}


def definition():
    return {'type':'function','function':{'name':TOOL,
        'description':'Deliver an EXISTING file from the current desktop project or terminal workspace as a downloadable, '
        'previewable file card. Use after desktop_shell_exec or a native Skill creates a report, document, image or other file. '
        'Auto uses immutable snapshots when possible. Oversized installers, archives and videos use a '
        'local reference, not a download. Local references have no file_id and depend on the original path. '
        'path is project-relative and accepts native or forward-slash separators. Never executes or modifies the file. '
        'Only publish files the user requested; do not publish configuration or credential files.',
        'parameters':{'type':'object','properties':{
            'path':{'type':'string','minLength':1,'maxLength':1024},
            'title':{'type':'string','minLength':1,'maxLength':180},
            'expected_sha256':{'type':'string','pattern':'^[0-9a-fA-F]{64}$','description':'Digest of the exact tested file. Reject any change before publishing.'},
            'verification_id':{'type':'string','description':'Required for HTML. Use frontend_verify on the exact file.'},
            'delivery':{'type':'string','enum':['auto','snapshot','local'],'default':'auto'},
        },'required':['path'],'additionalProperties':False}}}


def _reference(runtime, session_id, path, title):
    metadata, _ = desktop_files.worker_request(runtime, session_id, 'stat', path)
    relative = PurePosixPath(metadata['path'])
    if any(piece.startswith('.') or piece.casefold() in {'secrets', 'credentials'} for piece in relative.parts):
        raise AppError(403, 'native_reference_denied', 'Cannot attach a private path')
    result = {key: metadata[key] for key in ('path', 'filename', 'size_bytes', 'revision')}
    result.update(runtime_mode=desktop_platform.runtime_mode(), chat_session_id=session_id, title=title or relative.name,
                  local_reference=True, immutable_snapshot=False, downloadable=False)
    runtime.audit.record(actor_id=runtime.actor_id, action='desktop.file_reference', resource_type='chat_session',
                         resource_id=session_id, details={'path': result['path'], 'size_bytes': result['size_bytes']})
    runtime.extensions.db.commit()
    return result


def publish(runtime,session_id,path,*,title=None,delivery='auto',expected_sha256=None,verification_id=None):
    runtime._require_workspace_session(session_id)
    html = path.lower().rstrip(' .').endswith(('.html','.htm'))
    if delivery=='local' and (html or verification_id):
        raise AppError(409,'artifact_snapshot_required','Verified HTML requires an immutable snapshot')
    if expected_sha256 is not None and delivery == 'local':
        raise AppError(409, 'artifact_snapshot_required', 'Digest binding requires an immutable snapshot')
    if delivery == 'local':
        return _reference(runtime, session_id, path, title)
    limit=min(int(runtime.settings.max_upload_bytes),MAX_BYTES)
    try:
        metadata,data=desktop_files.worker_request(runtime,session_id,'snapshot',path,limit_bytes=limit)
    except AppError as exc:
        if exc.code != 'native_file_too_large':
            raise
        if expected_sha256 is not None or delivery != 'auto' or PurePosixPath(path).suffix.casefold() not in LOCAL_EXTENSIONS:
            raise AppError(
                exc.status_code,
                'native_file_too_large',
                f"{exc.message}. Use delivery='local' to attach a local file reference without snapshot upload.",
            ) from exc
        return _reference(runtime, session_id, path, title)
    from app.services.execution_control import check_digest
    evidence = check_digest(data, expected_sha256)
    if html or verification_id or metadata['path'].lower().endswith(('.html','.htm')):
        from app.services.frontend_evidence import receipt
        report = receipt(runtime.settings,runtime.workspace_id,runtime.actor_id,session_id,path,data,verification_id)
        evidence.update(verification=report,delivery_match='matched',runtime_verification='offline_smoke')
    workspace=SessionWorkspaceService(runtime.extensions.db,runtime.workspace_id,runtime.actor_id,runtime.settings)
    relative=metadata['path']
    view=workspace.put_bytes(chat_session_id=session_id,path=relative,data=data,role='output',
        source='desktop_publish',publish_file=True,commit=False,materialize_native=False)
    digest=evidence['sha256']
    filename=PurePosixPath(relative).name
    result={**view,**evidence,'path':relative,'title':title or filename,'filename':filename,
            'runtime_mode':desktop_platform.runtime_mode(),'immutable_snapshot':True,
            'download_path':f"/api/v1/files/{view['file_id']}/content"}
    runtime.audit.record(actor_id=runtime.actor_id,action='desktop.file_publish',resource_type='file',
        resource_id=view['file_id'],details={'path':relative,'sha256':digest,'size_bytes':len(data),'chat_session_id':session_id})
    runtime.extensions.db.commit()
    return result


def execute(runtime,arguments,*,session_id,turn_id):
    if not desktop_shell.enabled(runtime) or not turn_id:
        return runtime._failure('native_publish_unavailable','Native file delivery requires the active desktop owner and an interactive user turn')
    if isinstance(arguments,dict):
        arguments={k:v for k,v in arguments.items() if v is not None or k not in {'delivery','title','verification_id','expected_sha256'}}
    if (not isinstance(arguments,dict) or set(arguments)-{'path','title','delivery','expected_sha256','verification_id'}
            or arguments.get('delivery', 'auto') not in ('auto', 'snapshot', 'local')
            or not isinstance(arguments.get('path'),str) or not arguments['path'] or len(arguments['path'])>1024
            or 'title' in arguments and (not isinstance(arguments['title'],str) or not arguments['title'].strip()
                                       or len(arguments['title'])>180 or '\0' in arguments['title'])):
        return runtime._failure('native_publish_invalid','Provide an existing project-relative path and an optional title')
    result=publish(runtime,session_id,arguments['path'],title=arguments.get('title'),delivery=arguments.get('delivery') or 'auto',
                   expected_sha256=arguments.get('expected_sha256'),verification_id=arguments.get('verification_id'))
    part={'type':'sandbox_artifact','status':'completed','data':{'kind':'file',**result}}
    return runtime._success(result,{'tool':TOOL,'platform':desktop_platform.runtime_mode(),'artifact':part,'verification':result.get('verification')},[])
