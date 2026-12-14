"""Original attachment bytes, staged into native inputs without overwriting user files."""
import hashlib
from pathlib import PurePosixPath,PureWindowsPath
import re
import threading

from app.core.errors import AppError
from app.domain.models import FileRecord,SessionWorkspaceEntry
from app.providers.storage_factory import native_reader_source
from app.services import desktop_file_io,desktop_files,desktop_platform
from app.services.session_workspace import SessionWorkspaceService

_transfers={}
_transfer_guard=threading.Lock()


def materialize(runtime,session_id,file,*,timeout=desktop_file_io.TRANSFER_TIMEOUT):
    root,_=desktop_files.root_for(runtime,session_id,verify=False)
    key=(str(root),file.id)
    with _transfer_guard:
        if key in _transfers:
            raise AppError(409,'native_attachment_busy','This attachment is already being copied; do not start a duplicate transfer')
        _transfers[key]=True
    try:
        return _materialize(runtime,session_id,file,timeout=timeout)
    finally:
        with _transfer_guard: _transfers.pop(key,None)


def _materialize(runtime,session_id,file,*,timeout):
    runtime._require_workspace_session(session_id)
    root,scope=desktop_files.root_for(runtime,session_id,verify=False)
    file_id,expected,size=file.id,file.sha256,file.size_bytes
    limit=min(int(runtime.settings.max_upload_bytes),2*1024*1024*1024)
    if file.storage_status!='stored': raise AppError(409,'file_unavailable','The original attachment is unavailable')
    if size>limit: raise AppError(413,'file_too_large','Attachment exceeds the configured native transfer limit')
    original=PurePosixPath(file.original_name.replace('\\','/')).name
    cleaned=re.sub(r'[<>:"/\\|?*\x00-\x1f]','_',original).strip(' .') or 'attachment.bin'
    suffix=PurePosixPath(cleaned).suffix.encode('utf-16-le')[:48].decode('utf-16-le',errors='ignore')
    stem=PurePosixPath(cleaned).stem
    remaining=180-len(suffix.encode('utf-16-le'))//2
    name=stem.encode('utf-16-le')[:remaining*2].decode('utf-16-le',errors='ignore').rstrip(' .')+suffix
    if PureWindowsPath(name).is_reserved():
        name='_'+name
    key=hashlib.sha256(file_id.encode()).hexdigest()[:20]
    base=f'inputs/{key}/'
    stem,suffix=PurePosixPath(name).stem,PurePosixPath(name).suffix
    paths=[base+name,base+f'{stem}-{expected[:12]}{suffix}']
    paths.extend(base+f'{stem}-{expected[:12]}-{i}{suffix}' for i in range(1,7))
    db=runtime.extensions.db
    source=native_reader_source(db,runtime.workspace_id,runtime.settings,file.object_key)
    db.commit()
    value,_=desktop_file_io.request({'action':'materialize','root':str(root),'require_root':scope!='terminal-workspace',
        'source':source,'paths':paths,'size_bytes':size,'sha256':expected,'limit_bytes':limit},timeout=timeout)
    if desktop_files.root_for(runtime,session_id,verify=False)!=(root,scope):
        raise AppError(409,'native_workspace_changed','The native workspace changed during attachment transfer')
    current=db.get(FileRecord,file_id,populate_existing=True)
    if current is None or current.workspace_id!=runtime.workspace_id or (current.sha256,current.size_bytes)!=(expected,size):
        raise AppError(409,'native_attachment_changed','The attachment changed during transfer')
    workspace=SessionWorkspaceService(db,runtime.workspace_id,runtime.actor_id,runtime.settings,defer_storage=True)
    existing=db.scalar(workspace._entry_query(session_id).where(
        SessionWorkspaceEntry.path==value['path'],SessionWorkspaceEntry.file_id==file_id))
    if existing is not None and existing.blob_sha256==expected:
        view=workspace._view(existing)
    else:
        view=workspace.link_file_record(chat_session_id=session_id,file=current,path=value['path'],role='input',
            source='chat_attachment',materialize_native=False,exact_path=True)
    db.commit()
    runtime_mode = 'macos_native' if desktop_platform.runtime() == desktop_platform.MACOS else 'windows_native'
    return {**view,'runtime_mode':runtime_mode,'workspace_root':str(root),'reused':value['reused']}


def processing_note(view,fallback):
    mode = view.get('runtime_mode')
    if mode not in {'windows_native', 'macos_native'}: return fallback
    return (f'Original attachment bytes are present in the current {desktop_platform.display_name()} project or terminal workspace at workspace_path. '
            f'Use desktop_list_files / desktop_read_file, or desktop_shell_exec with {desktop_platform.native_shell_name()} automatically in the active app owner session. '
            'Do not use Linux/Docker sandbox tools. Input copies do not overwrite existing user edits.')
