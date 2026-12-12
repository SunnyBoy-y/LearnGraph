"""Metadata-only caller preparation; chosen disk paths stay inside supervised I/O."""
import os
from pathlib import Path
import sys

from app.core.errors import AppError
from app.services import desktop_file_io,desktop_files


def _root(runtime,session_id):
    if getattr(runtime.extensions,'db',None) is None:
        from app.services import desktop_shell
        if not desktop_shell.enabled(runtime): raise AppError(403,'desktop_shell_unavailable','The native desktop owner is unavailable')
        return desktop_shell._login[1],'terminal-workspace'
    return desktop_files.root_for(runtime,session_id,verify=False)


def runtime_request(script):
    return {'runtime':'python' if Path(script).suffix.casefold()=='.py' else 'node',
            'python':sys.executable,'search_path':os.environ.get('PATH','')}


def directory(runtime,session_id,relative='.',*,initial=None,create=False,interpreter=None):
    root,scope=_root(runtime,session_id)
    if initial is not None and (str(root),scope)!=(initial['root'],initial['scope']):
        raise AppError(409,'desktop_shell_redirected','The selected project changed during confirmation')
    name=desktop_file_io.normalize(relative,allow_root=True)
    db=getattr(runtime.extensions,'db',None)
    if db is not None: db.commit()
    value,_=desktop_file_io.request({'action':'prepare_skill' if interpreter else 'prepare',
        'root':str(root),'path':name,'require_root':scope!='terminal-workspace',
        'create_root':create and scope=='terminal-workspace' and initial is not None and not initial['root_exists'],
        'must_exist':create,'identity':initial.get('identity') if initial else None,**(interpreter or {})})
    if _root(runtime,session_id)!=(root,scope):
        raise AppError(409,'desktop_shell_redirected','The native workspace changed during preparation')
    return {'root':str(root),'scope':scope,'path':name,**value}


def launch_proof(prepared):
    return {'root':prepared['root'],'path':prepared['path'],'identity':prepared['identity']}
