"""Bounded native directory/file reads, shared by the desktop tree and Agent."""
import os
from pathlib import Path
import subprocess

from app.core.errors import AppError
from app.services import desktop_platform, desktop_projects, desktop_shell

LIST_TOOL = 'desktop_list_files'
READ_TOOL = 'desktop_read_file'
MAX_BYTES = 1024 * 1024


def definitions():
    return [{'type':'function','function':{
        'name':LIST_TOOL,'description':f'List ONE directory of the current {desktop_platform.display_name()} desktop project, without Docker or Unix commands. '
        'Paths are relative to the project; both backslashes and forward slashes work. '
        'Expand directories with another call. Results are paginated; do not recursively enumerate the whole drive.',
        'parameters':{'type':'object','properties':{'path':{'type':'string','maxLength':1024},
            'show_hidden':{'type':'boolean'},'offset':{'type':'integer','minimum':0,'maximum':100000}},
            'additionalProperties':False}}},
        {'type':'function','function':{'name':READ_TOOL,
        'description':f'Read a text file inside the current {desktop_platform.display_name()} desktop project. No Docker or Linux shell is used. '
        'Read 1-based inclusive start_line/end_line or continue via offset=next_offset (character index). '
        'Returns up to 40000 characters with whole-file sha256. Use unnumbered content for edits.',
        'parameters':{'type':'object','properties':{'path':{'type':'string','minLength':1,'maxLength':1024},
            'start_line':{'type':'integer','minimum':1},'end_line':{'type':'integer','minimum':1},
            'offset':{'type':'integer','minimum':0},'include_line_numbers':{'type':'boolean'},
            'encoding':{'type':'string','enum':['utf-8','utf-16','utf-16-le','utf-16-be','gb18030','cp1252']}},'required':['path'],'additionalProperties':False}}}]


def root_for(runtime, session_id, *, verify=True):
    if not desktop_shell.enabled(runtime):
        raise AppError(403,'native_files_unavailable','Only the signed-in desktop owner can read native files')
    # A project draft has no persisted session. Its file scope is the project itself.
    if session_id.startswith('project:'):
        root = desktop_projects.bound_project_root(
            runtime.extensions.db, runtime.settings, runtime.workspace_id,
            session_id.removeprefix('project:'), verify=verify,
        )
        return root, f'project:{root}'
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
    allow_root = action in {'list', 'directory'} or (action == 'file_action' and options.get('operation') == 'mkdir')
    name = desktop_file_io.normalize(path, allow_root=allow_root)
    db=getattr(runtime.extensions,'db',None)
    if db is not None: db.commit()
    value,data=desktop_file_io.request({'action':action,'root':str(root),'path':name,
        'require_root':scope!='terminal-workspace',**options})
    if root_for(runtime,session_id,verify=False)!=(root,scope):
        raise AppError(409,'native_workspace_changed','The native workspace changed during file I/O')
    return {'root':str(root),'root_name':root.name,'scope_key':scope,**value},data


def read_text(runtime, session_id, path, encoding='utf-8', *, start_line=1, end_line=None,
              offset=0, include_line_numbers=False):
    if encoding not in ('utf-8','utf-16','utf-16-le','utf-16-be','gb18030','cp1252'):
        raise AppError(422,'native_encoding_invalid','Unsupported text encoding')
    if (type(start_line) is not int or start_line < 1 or type(offset) is not int or offset < 0
            or end_line is not None and (type(end_line) is not int or end_line < start_line)
            or type(include_line_numbers) is not bool):
        raise AppError(422, 'native_range_invalid', 'Use positive inclusive lines and a nonnegative offset')
    # Read the authorized immutable snapshot, not just the worker's first 40k characters.
    value, raw = worker_request(runtime, session_id, 'snapshot', path, limit_bytes=8 * MAX_BYTES)
    if encoding == 'utf-8' and raw.startswith((b'\xff\xfe', b'\xfe\xff')):
        encoding = 'utf-16'
    try:
        text = raw.decode('utf-8-sig' if encoding == 'utf-8' else encoding)
    except UnicodeError as exc:
        raise AppError(422, 'native_file_encoding', 'Select the correct text encoding') from exc
    if '\0' in text:
        raise AppError(422, 'native_file_binary', 'Use the file preview for binary content')
    total = text.count('\n') + int(bool(text) and not text.endswith('\n'))
    pos = 0
    for _ in range(min(start_line - 1, total)):
        index = text.find('\n', pos)
        pos = len(text) if index < 0 else index + 1
    pos = min(len(text), max(pos, offset))
    first = line = 1 + text.count('\n', 0, pos)
    remaining, pieces = 40000, []
    last = end_line or total
    while pos < len(text) and line <= last:
        prefix = f'{line}: ' if include_line_numbers else ''
        if remaining <= len(prefix):
            break
        stop = min(len(text), pos + remaining - len(prefix))
        newline = text.find('\n', pos, stop)
        if newline >= 0:
            stop = newline + 1
        pieces.append(prefix + text[pos:stop])
        remaining -= len(pieces[-1])
        pos = stop
        line += int(newline >= 0)
    more = pos < len(text)
    return {**value, 'encoding': encoding, 'content': ''.join(pieces), 'start_line': first,
            'end_line': line - int(not pieces or text[pos-1] == '\n'), 'total_lines': total,
            'next_offset': pos if more else None, 'has_more': more, 'truncated': more and line <= last}


def _reveal(path: str) -> None:
    """Open only a directory in the platform file manager."""
    if desktop_platform.runtime() == desktop_platform.MACOS:
        subprocess.run(["/usr/bin/open", path], capture_output=True, timeout=30, check=True)
    else:
        os.startfile(path, 'explore')


def read_editable_text(runtime, session_id, path):
    metadata, data = worker_request(runtime, session_id, 'snapshot', path, limit_bytes=MAX_BYTES)
    try:
        content = data.decode('utf-8-sig')
    except UnicodeError as exc:
        raise AppError(422, 'native_code_encoding', 'Only UTF-8 text files can be edited') from exc
    if '\0' in content:
        raise AppError(422, 'native_code_encoding', 'Only UTF-8 text files can be edited')
    return {'content': content, 'sha256': metadata['sha256']}


def save_editable_text(runtime, session_id, path, expected_sha256, content):
    from app.services import desktop_file_io
    root, scope = root_for(runtime, session_id, verify=False)
    runtime.extensions.db.commit()
    result, _ = desktop_file_io.code_request({
        'action': 'save_text', 'root': str(root), 'path': desktop_file_io.normalize(path),
        'expected_sha256': expected_sha256, 'content': content,
    })
    if root_for(runtime, session_id, verify=False) != (root, scope):
        raise AppError(409, 'native_workspace_changed', 'The selected project changed during editing')
    return result


def perform_file_action(runtime, session_id, path, operation, revision=None, new_name=None):
    value, _ = worker_request(runtime, session_id, 'file_action', path, operation=operation,
                              revision=revision, new_name=new_name)
    if operation == 'open':
        # Launch outside the short-lived worker job so the viewer stays open.
        try:
            if desktop_platform.runtime() == desktop_platform.MACOS:
                subprocess.run(['/usr/bin/open', value['absolute_path']], capture_output=True, timeout=30, check=True)
            else:
                os.startfile(value['absolute_path'], 'open')
        except (OSError, subprocess.SubprocessError) as exc:
            raise AppError(503, 'native_open_failed', 'Cannot open the file with the default application') from exc
    return {'ok': True}


def open_directory(runtime, session_id, path=''):
    value,_=worker_request(runtime,session_id,'directory',path)
    try:
        _reveal(value['absolute_path'])
    except (OSError, subprocess.SubprocessError) as exc:
        raise AppError(503, 'native_directory_open_failed', 'Cannot open the system file manager') from exc
    return {'opened': True}


def execute(runtime,name,arguments,*,session_id,turn_id):
    if not turn_id:
        return runtime._failure('native_files_noninteractive','An interactive user turn is required')
    allowed = ({'path', 'show_hidden', 'offset'} if name == LIST_TOOL else
               {'path', 'encoding', 'start_line', 'end_line', 'offset', 'include_line_numbers'})
    if (not isinstance(arguments,dict) or set(arguments)-allowed
            or name==READ_TOOL and not isinstance(arguments.get('path'),str)):
        return runtime._failure('native_files_invalid','Invalid native file arguments')
    runtime._require_workspace_session(session_id)
    result=list_directory(runtime,session_id,**arguments) if name==LIST_TOOL else read_text(runtime,session_id,**arguments)
    platform = "macos_native" if desktop_platform.runtime() == desktop_platform.MACOS else "windows_native"
    return runtime._success(result,{'tool':name,'platform':platform},[])
