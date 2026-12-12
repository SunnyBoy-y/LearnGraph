"""Bounded native directory/file reads, shared by the desktop tree and Agent."""
import os
from pathlib import Path

from app.core.errors import AppError
from app.services import desktop_projects, desktop_shell

LIST_TOOL = 'desktop_list_files'
READ_TOOL = 'desktop_read_file'
MAX_BYTES = 1024 * 1024


def definitions():
    return [{'type':'function','function':{
        'name':LIST_TOOL,'description':'List ONE directory of the current Windows desktop project, without Docker or Unix commands. '
        'Paths are relative to the project; both Windows backslashes and forward slashes work. '
        'Expand directories with another call. Results are paginated; do not recursively enumerate the whole drive.',
        'parameters':{'type':'object','properties':{'path':{'type':'string','maxLength':1024},
            'show_hidden':{'type':'boolean'},'offset':{'type':'integer','minimum':0,'maximum':100000}},
            'additionalProperties':False}}},
        {'type':'function','function':{'name':READ_TOOL,
        'description':'Read a text file inside the current Windows desktop project. No Docker or Linux shell is used. '
        'Returns at most 40000 characters. Paths are project-relative; cannot read outside the authorized project.',
        'parameters':{'type':'object','properties':{'path':{'type':'string','minLength':1,'maxLength':1024},
            'encoding':{'type':'string','enum':['utf-8','utf-16','utf-16-le','utf-16-be','gb18030','cp1252']}},'required':['path'],'additionalProperties':False}}}]


def root_for(runtime, session_id, *, verify=True):
    if not desktop_shell.enabled(runtime):
        raise AppError(403,'native_files_unavailable','Only the signed-in desktop owner can read native files')
    root = desktop_projects.session_project_root(runtime.extensions.db, runtime.settings, runtime.workspace_id, session_id, verify=verify)
    scope = f'project:{root}' if root is not None else 'terminal-workspace'
    return root or desktop_shell._login[1], scope


def relative_path(root: Path, value: str):
    if not isinstance(value,str) or len(value)>1024:
        raise AppError(422,'native_path_invalid','Provide a project-relative path')
    normalized=value.replace('\\','/')
    if normalized in ('','.'):
        return root
    return desktop_projects.local_file(root,normalized)


def list_directory(runtime, session_id, path='', *, show_hidden=False, offset=0, limit=500):
    if type(show_hidden) is not bool or type(offset) is not int or not 0<=offset<=100000:
        raise AppError(422,'native_list_invalid','Invalid directory listing options')
    result,_=worker_request(runtime,session_id,'list',path,show_hidden=show_hidden,offset=offset,page_limit=limit)
    return result


def worker_request(runtime,session_id,action,path='',**options):
    from app.services import desktop_file_io
    root,scope=root_for(runtime,session_id,verify=False)
    name=desktop_file_io.normalize(path,allow_root=action in {'list','directory'})
    db=getattr(runtime.extensions,'db',None)
    if db is not None: db.commit()
    value,data=desktop_file_io.request({'action':action,'root':str(root),'path':name,
        'require_root':scope!='terminal-workspace',**options})
    if root_for(runtime,session_id,verify=False)!=(root,scope):
        raise AppError(409,'native_workspace_changed','The native workspace changed during file I/O')
    return {'root':str(root),'root_name':root.name,'scope_key':scope,**value},data


def read_text(runtime, session_id, path, encoding='utf-8'):
    if encoding not in ('utf-8','utf-16','utf-16-le','utf-16-be','gb18030','cp1252'):
        raise AppError(422,'native_encoding_invalid','Unsupported text encoding')
    value,_=worker_request(runtime,session_id,'text',path,encoding=encoding,limit_bytes=MAX_BYTES)
    return value


def open_directory(runtime, session_id, path=''):
    value,_=worker_request(runtime,session_id,'directory',path)
    try:
        # Explore directories only: never execute a selected file or shell text.
        os.startfile(value['absolute_path'], 'explore')
    except OSError as exc:
        raise AppError(503, 'native_directory_open_failed', 'Cannot open Windows File Explorer') from exc
    return {'opened': True}


def execute(runtime,name,arguments,*,session_id,turn_id):
    if not turn_id:
        return runtime._failure('native_files_noninteractive','An interactive user turn is required')
    allowed={'path','show_hidden','offset'} if name==LIST_TOOL else {'path','encoding'}
    if (not isinstance(arguments,dict) or set(arguments)-allowed
            or name==READ_TOOL and not isinstance(arguments.get('path'),str)):
        return runtime._failure('native_files_invalid','Invalid native file arguments')
    runtime._require_workspace_session(session_id)
    result=list_directory(runtime,session_id,**arguments) if name==LIST_TOOL else read_text(runtime,session_id,**arguments)
    return runtime._success(result,{'tool':name,'platform':'windows_native'},[])
