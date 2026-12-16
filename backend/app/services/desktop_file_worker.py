"""Fixed, credential-scoped filesystem worker. Never accepts a command to run."""
from contextlib import contextmanager
import codecs
import ctypes
from datetime import datetime, timezone
import hashlib
import json
import mimetypes
import os
import shutil
from pathlib import Path, PurePosixPath, PureWindowsPath
import stat
import subprocess
import sys
from uuid import uuid4

MAX_FILE_BYTES=64*1024*1024
MAX_TRANSFER_BYTES=2*1024*1024*1024
MAX_HEADER_BYTES=2*1024*1024


class FileFailure(Exception):
    def __init__(self,code,message,status=409):
        self.code,self.message,self.status=code,message,status
        super().__init__(message)


def relative_name(value,*,allow_root=False):
    if not isinstance(value,str) or len(value)>2048:
        raise FileFailure('native_path_invalid','Provide a bounded project-relative path',422)
    name=value.replace('\\','/')
    if name in ('','.') and allow_root: return ''
    path=PurePosixPath(name)
    if (not name or name=='.' or path.is_absolute() or '..' in path.parts
            or any(c in name for c in '\0:<>"|?*') or any(ord(c)<32 for c in name)
            or any(PureWindowsPath(p).is_reserved() or p.rstrip(' .')!=p for p in path.parts)):
        raise FileFailure('session_file_not_found','Project file was not found',404)
    return path.as_posix()


def checked_root(value,*,required=True,create=False):
    root=extended_path(Path(value))
    if not root.is_absolute() or root.resolve()!=root:
        raise FileFailure('native_path_redirected','The native workspace directory is redirected')
    if not root.exists():
        if required: raise FileFailure('project_directory_missing','The project directory is missing; it was not recreated')
        if create:
            if root.parent.resolve()!=root.parent or not root.parent.is_dir():
                raise FileFailure('native_path_redirected','The desktop profile directory is unavailable')
            root.mkdir(exist_ok=True)
    if root.exists() and not root.is_dir():
        raise FileFailure('native_directory_missing','The native workspace is not a directory',404)
    return root


def extended_path(path):
    value=str(path)
    if os.name=='nt' and path.is_absolute() and not value.startswith('\\\\?\\'):
        return Path('\\\\?\\UNC\\'+value[2:] if value.startswith('\\\\') else '\\\\?\\'+value)
    return path


def display_path(value):
    if value.startswith('\\\\?\\UNC\\'): return '\\\\'+value[8:]
    if value.startswith('\\\\?\\'): return value[4:]
    return value


def command_directory(binary, directory):
    units=len(directory.encode('utf-16-le','surrogatepass'))//2
    if Path(binary).name.casefold() == 'cmd.exe' and (directory.startswith('\\\\') or units >= 258):
        raise FileFailure('desktop_cmd_cwd_unsupported', 'CMD cannot use this working directory; choose PowerShell or a shorter local project path', 422)
    if os.name != 'nt' or units < 258:
        return directory
    # CreateProcess rejects an inherited cwd beyond MAX_PATH even when chdir
    # accepted the extended path. Use only an existing, identity-checked DOS alias.
    api=ctypes.WinDLL('kernel32',use_last_error=True)
    api.GetShortPathNameW.argtypes=[ctypes.c_wchar_p,ctypes.c_wchar_p,ctypes.c_uint]
    api.GetShortPathNameW.restype=ctypes.c_uint
    buffer=ctypes.create_unicode_buffer(32768)
    length=api.GetShortPathNameW(str(extended_path(Path(directory))),buffer,len(buffer))
    alias=display_path(buffer.value)
    if not 0<length<len(buffer) or len(alias.encode('utf-16-le','surrogatepass'))//2>=258 or not Path(alias).is_absolute():
        raise FileFailure('desktop_working_directory_too_long','Windows cannot start a process in this long directory; choose a shorter project path',422)
    root=extended_path(Path(directory))
    if directory_identity(root,root)!=directory_identity(root,extended_path(Path(alias))):
        raise FileFailure('desktop_shell_redirected','The native working directory alias changed')
    return alias


def command_window_options(binary):
    if os.name != 'nt':
        return {}
    if Path(binary).name.casefold() != 'cmd.exe':
        return {'creationflags': subprocess.CREATE_NO_WINDOW}
    # The worker has its own hidden console. CMD caches its output code page
    # on startup, before an inline chcp command can change it for built-ins.
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    if not kernel.SetConsoleOutputCP(65001) or not kernel.SetConsoleCP(65001):
        raise ctypes.WinError(ctypes.get_last_error())
    return {}  # Inherit the worker console, including its UTF-8 code page.


def command_launch_args(binary, arguments):
    """Keep CMD's approved script raw through CreateProcess command-line parsing."""
    command = [str(binary), *arguments]
    if any(not isinstance(value, str) or '\0' in value for value in command):
        raise ValueError('Invalid native command')
    if (os.name == 'nt' and Path(binary).name.casefold() == 'cmd.exe'
            and len(arguments) >= 2 and arguments[-2].casefold() == '/c'):
        switches = list(arguments[:-2])
        if not any(value.casefold() == '/s' for value in switches):
            switches.append('/S')
        # list2cmdline is correct for the executable and fixed switches. CMD
        # parses its script itself and requires literal, unescaped inner quotes.
        prefix = subprocess.list2cmdline([str(binary), *switches, '/C'])
        return prefix + ' "' + arguments[-1] + '"'
    return command


def target_in(root,name):
    target=root.joinpath(*PurePosixPath(name).parts) if name else root
    if target.resolve()!=target or not target.is_relative_to(root):
        raise FileFailure('session_file_not_found','Project file is redirected or outside the project',404)
    return target


def create_input_parents(root,parent):
    # Never use parents=True here: a moved project must not be recreated.
    current=root
    for part in parent.relative_to(root).parts:
        current=current/part
        target_in(root,current.relative_to(root).as_posix())
        current.mkdir(exist_ok=True)


def directory_identity(root,target):
    def identity(path):
        info=path.stat()
        return (info.st_dev,info.st_ino,getattr(info,'st_birthtime_ns',0))
    return hashlib.sha256(repr((identity(root),identity(target))).encode('ascii')).hexdigest()


def prepare_directory(root,name,request):
    target=target_in(root,name)
    root_exists=root.is_dir()
    if not root_exists:
        if name or request.get('must_exist',False):
            raise FileFailure('desktop_shell_redirected','The working directory is missing; it was not recreated')
        return {'absolute_path':display_path(str(target)),'root_exists':False,'cwd_exists':False,'identity':None},b''
    if not target.is_dir(): raise FileFailure('desktop_shell_redirected','The working directory is missing or redirected')
    value={'absolute_path':display_path(str(target)),'root_exists':True,'cwd_exists':True,
           'identity':directory_identity(root,target)}
    if request.get('identity') is not None and value['identity']!=request['identity']:
        raise FileFailure('desktop_shell_redirected','The working directory changed during confirmation')
    return value,b''


def runtime_info(request):
    kind=request.get('runtime')
    if kind=='python': value=request.get('python')
    elif kind=='node': value=shutil.which('node.exe' if os.name=='nt' else 'node',path=request.get('search_path',''))
    else: raise FileFailure('native_runtime_invalid','Unsupported native runtime',422)
    if not value: raise FileFailure('desktop_node_unavailable','Install Node.js locally; no Docker fallback was attempted',503)
    binary=Path(value).resolve()
    if not binary.is_file() or os.name=='nt' and binary.suffix.casefold()!='.exe':
        raise FileFailure('native_runtime_unavailable','The native interpreter is missing',503)
    info=binary.stat()
    identity=hashlib.sha256(repr((info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns)).encode('ascii')).hexdigest()
    if request.get('identity') is not None and request['identity']!=identity:
        raise FileFailure('native_runtime_changed','The native interpreter changed during confirmation')
    return {'binary':display_path(str(binary)),'identity':identity},b''


def stage_skill(root,request):
    interpreter=runtime_info({**request,'identity':request.get('runtime_identity')})[0]
    entries=request.get('entries');expected=request.get('tree_hash')
    if not isinstance(entries,list) or not 1<=len(entries)<=200:
        raise FileFailure('skill_package_too_large','The native Skill file count exceeds its bound',413)
    normalized=[];seen=set();total=0
    for entry in entries:
        path=relative_name(entry['path']);size=entry['size'];digest=entry['sha256']
        if path in seen or type(size) is not int or not 0<=size<=2*1024*1024 or len(digest)!=64 or any(c not in '0123456789abcdef' for c in digest):
            raise FileFailure('skill_package_integrity_failed','Invalid native Skill package entry')
        seen.add(path);total+=size;normalized.append({'path':path,'sha256':digest,'size':size})
    if total>20*1024*1024: raise FileFailure('skill_package_too_large','The native Skill package exceeds its byte budget',413)
    actual=hashlib.sha256(json.dumps(sorted(normalized,key=lambda item:item['path']),ensure_ascii=False,
        sort_keys=True,separators=(',',':')).encode('utf-8')).hexdigest()
    if actual!=expected: raise FileFailure('skill_package_version_changed','The native package manifest changed')
    if request.get('root_identity') is not None and directory_identity(root,root)!=request['root_identity']:
        raise FileFailure('desktop_shell_redirected','The project moved during confirmation')
    package=relative_name(request['package_root'])
    parts=PurePosixPath(package).parts
    if len(parts)!=3 or parts[0]!='skills': raise FileFailure('native_package_path_invalid','Invalid native package destination',422)
    final=target_in(root,package)
    if final.exists(): raise FileFailure('native_package_exists','Native Skill destination already exists')
    create_input_parents(root,final.parent)
    temporary=final.with_name('.learngraph-stage-'+uuid4().hex)
    temporary.mkdir()
    complete=False
    try:
        for entry in entries:
            relative=relative_name(entry['path'])
            destination=target_in(root,temporary.relative_to(root).as_posix()+'/'+relative)
            create_input_parents(root,destination.parent)
            digest=hashlib.sha256();size=0
            with destination.open('xb') as output,stored_source({**request['store'],'object_key':entry['key']},2*1024*1024) as chunks:
                for chunk in chunks:
                    size+=len(chunk)
                    if size>entry['size']: raise FileFailure('skill_package_integrity_failed','Skill bytes exceed reviewed size')
                    digest.update(chunk);output.write(chunk)
            if size!=entry['size'] or digest.hexdigest()!=entry['sha256']:
                raise FileFailure('skill_package_integrity_failed','Skill package bytes failed integrity validation')
        target_in(root,package)
        if final.exists(): raise FileFailure('native_package_exists','Native Skill destination already exists')
        create_input_parents(root, target_in(root, 'outputs'))
        temporary.rename(final)
        complete=True
        cwd=final if request.get('cwd_mode','package')=='package' else root
        return {'package_root':package,'file_count':len(entries),'size_bytes':total,'tree_hash':actual,
                'cwd':display_path(str(cwd)),'cwd_identity':directory_identity(root,cwd),
                'binary':interpreter['binary'],'runtime_identity':interpreter['identity']},b''
    finally:
        if not complete and temporary.exists() and temporary.resolve()==temporary:
            shutil.rmtree(temporary)


def _normal_path(value):
    return os.path.normcase(os.path.normpath(display_path(value)))


@contextmanager
def snapshot_reader(target):
    if os.name!='nt':
        with target.open('rb',buffering=0) as source: yield source
        return
    import ctypes.wintypes as wt
    import msvcrt
    api=ctypes.WinDLL('kernel32',use_last_error=True)
    api.CreateFileW.argtypes=[wt.LPCWSTR,wt.DWORD,wt.DWORD,ctypes.c_void_p,wt.DWORD,wt.DWORD,wt.HANDLE]
    api.CreateFileW.restype=wt.HANDLE
    api.CloseHandle.argtypes=[wt.HANDLE]
    api.GetFileType.argtypes=[wt.HANDLE];api.GetFileType.restype=wt.DWORD
    api.GetFinalPathNameByHandleW.argtypes=[wt.HANDLE,wt.LPWSTR,wt.DWORD,wt.DWORD]
    api.GetFinalPathNameByHandleW.restype=wt.DWORD
    handle=api.CreateFileW(str(target),0x80000000,1,None,3,0x00200000|0x08000000,None)
    if handle==ctypes.c_void_p(-1).value: raise ctypes.WinError(ctypes.get_last_error())
    try:
        name=ctypes.create_unicode_buffer(32768)
        length=api.GetFinalPathNameByHandleW(handle,name,len(name),0)
        if (api.GetFileType(handle)!=1 or not 0<length<len(name)
                or _normal_path(name.value)!=_normal_path(str(target))):
            raise OSError('Opened file is redirected or not a disk file')
        descriptor=msvcrt.open_osfhandle(int(handle),os.O_RDONLY|os.O_BINARY)
        handle=None
        with os.fdopen(descriptor,'rb',buffering=0) as source: yield source
    finally:
        if handle is not None: api.CloseHandle(handle)


def snapshot(root,name,limit):
    target=target_in(root,name)
    if not target.is_file(): raise FileFailure('native_file_missing','The native file is missing or unavailable',404)
    try:
        with snapshot_reader(target) as source:
            before=os.fstat(source.fileno())
            if not stat.S_ISREG(before.st_mode): raise OSError('Not a regular file')
            if before.st_size>limit: raise FileFailure('native_file_too_large','The file exceeds the native read limit',413)
            data=source.read(limit+1)
            after=os.fstat(source.fileno())
            if (len(data)>limit or len(data)!=before.st_size
                    or (before.st_size,before.st_mtime_ns)!=(after.st_size,after.st_mtime_ns)):
                raise OSError('File changed during snapshot')
        return {'path':name,'filename':target.name,'size_bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()},data
    except OSError as exc:
        raise FileFailure('native_file_snapshot_unavailable','The file is busy, redirected or unreadable; no source file was changed') from exc


def file_revision(info):
    values=(info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns,info.st_ctime_ns)
    return hashlib.sha256(repr(values).encode('ascii')).hexdigest()


def file_range(root,name,request):
    target=target_in(root,name)
    if not target.is_file(): raise FileFailure('session_file_not_found','The live file is missing or unavailable',404)
    try:
        with snapshot_reader(target) as source:
            before=os.fstat(source.fileno())
            if not stat.S_ISREG(before.st_mode): raise OSError('Not a regular disk file')
            revision=file_revision(before)
            value={'path':name,'filename':target.name,'size_bytes':before.st_size,'revision':revision,
                   'mime_type':mimetypes.guess_type(target.name)[0] or 'application/octet-stream'}
            if request['action']=='stat': return value,b''
            if request.get('revision')!=revision:
                raise FileFailure('session_file_changed','The live file changed; refresh the preview',409)
            offset,length=request.get('offset'),request.get('length')
            if (type(offset) is not int or type(length) is not int or offset<0 or length<0
                    or length>request['limit_bytes'] or offset+length>before.st_size):
                raise FileFailure('native_range_invalid','The requested native byte range is invalid',416)
            source.seek(offset)
            data=source.read(length)
            if len(data)!=length or file_revision(os.fstat(source.fileno()))!=revision:
                raise FileFailure('session_file_changed','The live file changed during reading; refresh the preview',409)
            return value,data
    except OSError as exc:
        raise FileFailure('native_file_snapshot_unavailable','The live file is busy, redirected or unreadable') from exc


def trash_file(target):
    if sys.platform == 'darwin':
        script = 'on run argv\ntell application "Finder" to delete (POSIX file (item 1 of argv) as alias)\nend run'
        subprocess.run(['/usr/bin/osascript', '-e', script, str(target)], check=True, capture_output=True, timeout=20)
        return
    if os.name != 'nt':
        raise FileFailure('native_trash_unavailable', 'The system trash is unavailable')
    from ctypes import wintypes

    class FileOperation(ctypes.Structure):
        _fields_ = [('hwnd', wintypes.HWND), ('operation', wintypes.UINT), ('source', wintypes.LPCWSTR),
                    ('destination', wintypes.LPCWSTR), ('flags', wintypes.WORD), ('aborted', wintypes.BOOL),
                    ('mappings', wintypes.LPVOID), ('title', wintypes.LPCWSTR)]

    # SHFileOperation requires a double-NUL terminated list and a normal, absolute path.
    path = display_path(str(target))
    if path.startswith('\\\\') or len(path) >= 260:
        raise FileFailure('native_trash_unavailable', 'The recycle bin is unavailable for this path')
    source = ctypes.create_unicode_buffer(path + '\0')
    # FO_DELETE, FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI.
    operation = FileOperation(operation=3, source=ctypes.cast(source, wintypes.LPCWSTR), flags=0x0054 | 0x400)
    if ctypes.windll.shell32.SHFileOperationW(ctypes.byref(operation)) or operation.aborted or target.exists():
        raise FileFailure('native_trash_failed', 'Cannot move this file to the recycle bin')


def validate_leaf_name(new_name):
    try:
        valid = new_name and relative_name(new_name) == new_name and '/' not in new_name
    except FileFailure:
        valid = False
    if not valid:
        raise FileFailure('native_name_invalid', 'Enter a single file name', 422)


def rename_file(target, new_name):
    validate_leaf_name(new_name)
    destination = target.with_name(new_name)
    if target.name == new_name:
        return
    if sys.platform == 'darwin':
        # RENAME_EXCL prevents replacing a file created during the rename.
        rename = ctypes.CDLL(None, use_errno=True).renamex_np
        if rename(os.fsencode(target), os.fsencode(destination), 4):
            code = ctypes.get_errno()
            raise OSError(code, os.strerror(code))
    elif os.name == 'nt':
        target.rename(destination)  # Windows rename fails when the destination already exists.
    else:
        raise FileFailure('native_rename_unavailable', 'Native rename is unavailable')


def file_action(root, name, request):
    try:
        target = target_in(root, name)
        if request['operation'] == 'mkdir':
            validate_leaf_name(request.get('new_name'))
            if not target.is_dir():
                raise FileFailure('native_directory_missing', 'The directory is unavailable', 404)
            child = target / request['new_name']
            child.mkdir()
            return {'path': child.relative_to(root).as_posix()}, b''
        info = target.lstat()
        if not stat.S_ISREG(info.st_mode) or file_revision(info) != request.get('revision'):
            raise FileFailure('session_file_changed', 'The file has changed. Refresh the file tree.')
        action = request['operation']
        if action == 'open':
            return {'absolute_path': display_path(str(target))}, b''
        if action == 'rename':
            rename_file(target, request.get('new_name'))
        elif action == 'delete':
            trash_file(target)
        else:
            raise FileFailure('native_action_invalid', 'Unknown file action', 422)
        return {}, b''
    except FileExistsError as exc:
        raise FileFailure('native_name_conflict', 'A file with this name already exists') from exc
    except FileNotFoundError as exc:
        raise FileFailure('session_file_not_found', 'The file no longer exists', 404) from exc
    except (OSError, subprocess.SubprocessError) as exc:
        raise FileFailure('native_action_failed', 'Check file permissions and whether the file is in use') from exc


def directory(root,name,request):
    target=target_in(root,name)
    if not root.exists() and not name:
        return {'path':'','entries':[],'has_more':False,'next_offset':None,'scan_truncated':False,'can_reveal':False},b''
    if not target.is_dir(): raise FileFailure('native_directory_missing','The directory is missing or unavailable',404)
    entries=[];truncated=False
    with os.scandir(target) as children:
        for index,entry in enumerate(children):
            if index>=20000: truncated=True;break
            try:
                local=Path(entry.path)
                if entry.is_symlink() or local.resolve()!=local: continue
                info=entry.stat(follow_symlinks=False)
                hidden=entry.name.startswith('.') or bool(getattr(info,'st_file_attributes',0)&2)
                if hidden and not request.get('show_hidden',False): continue
                folder=entry.is_dir(follow_symlinks=False)
                entries.append({'name':entry.name,'path':local.relative_to(root).as_posix(),
                    'kind':'directory' if folder else 'file','hidden':hidden,'size_bytes':0 if folder else info.st_size,
                    'mime_type':None if folder else mimetypes.guess_type(entry.name)[0] or 'application/octet-stream',
                    'modified_at':datetime.fromtimestamp(info.st_mtime,timezone.utc).isoformat()})
            except (OSError,ValueError): continue
    entries.sort(key=lambda row:(row['kind']!='directory',row['name'].casefold()))
    offset,limit=request.get('offset',0),request.get('page_limit',500)
    if type(offset) is not int or not 0<=offset<=100000 or type(limit) is not int or not 1<=limit<=500:
        raise FileFailure('native_list_invalid','Invalid directory listing options',422)
    more=offset+limit<len(entries)
    page = entries[offset:offset+limit]
    for row in page:
        if row['kind'] == 'file':
            # Windows DirEntry.stat omits the file identity. Stat only the displayed page.
            try:
                row['revision'] = file_revision((target / row['name']).lstat())
            except OSError:
                continue
    return {'path':name,'entries':page,'has_more':more,
            'next_offset':offset+limit if more else None,'scan_truncated':truncated,'can_reveal':True},b''


@contextmanager
def stored_source(spec,limit):
    if spec.get('kind')=='local':
        root=extended_path(Path(spec['root']).expanduser().absolute()).resolve()
        key=relative_name(spec['object_key'])
        target=(root/key).resolve()
        if not target.is_relative_to(root): raise FileFailure('invalid_object_key','Stored file is outside storage',400)
        with snapshot_reader(target) as source:
            if os.fstat(source.fileno()).st_size>limit: raise FileFailure('file_too_large','Attachment exceeds the native transfer limit',413)
            yield iter(lambda:source.read(1024*1024),b'')
    elif spec.get('kind')=='minio':
        try:
            from minio import Minio
            import urllib3
            import certifi
        except ImportError as exc:
            raise FileFailure('minio_driver_missing','The configured MinIO driver is unavailable',503) from exc
        client=Minio(endpoint=spec['endpoint'],access_key=spec['access_key'],secret_key=spec['secret_key'],
            secure=spec['secure'],http_client=urllib3.PoolManager(timeout=urllib3.Timeout(connect=5,read=15),retries=False,
                cert_reqs='CERT_REQUIRED',ca_certs=spec.get('ca_file') or certifi.where()))
        response=client.get_object(bucket_name=spec['bucket'],object_name=spec['object_key'])
        try: yield response.stream(1024*1024)
        finally: response.close();response.release_conn()
    else: raise FileFailure('storage_provider_unavailable','Unsupported attachment storage provider',503)


def materialize(root,request):
    limit=request['limit_bytes'];expected=request['sha256'];expected_size=request['size_bytes']
    paths=request['paths']
    if (not isinstance(paths,list) or not 1<=len(paths)<=10 or not isinstance(expected,str) or len(expected)!=64
            or any(c not in '0123456789abcdef' for c in expected)
            or type(expected_size) is not int or not 0<=expected_size<=limit):
        raise FileFailure('native_transfer_invalid','Invalid native attachment transfer',422)
    # Existing identical inputs are reusable. Modified/busy user copies are not overwritten.
    for raw in paths:
        name=relative_name(raw);target=target_in(root,name)
        if target.exists():
            try:
                with snapshot_reader(target) as current:
                    if os.fstat(current.fileno()).st_size==expected_size and hashlib.file_digest(current,'sha256').hexdigest()==expected:
                        return {'path':name,'size_bytes':expected_size,'sha256':expected,'reused':True},b''
            except OSError: pass
            continue
        create_input_parents(root,target.parent)
        target_in(root,name)
        temporary=target.with_name('.learngraph-transfer-'+expected[:32]+'.tmp')
        target_in(root,temporary.relative_to(root).as_posix())
        if temporary.exists():
            try:
                with snapshot_reader(temporary) as stale:
                    if not stat.S_ISREG(os.fstat(stale.fileno()).st_mode): raise OSError('Invalid transfer staging file')
                temporary.unlink()
            except OSError as exc:
                raise FileFailure('native_attachment_busy','An earlier attachment transfer is still holding its staging file') from exc
        try:
            digest=hashlib.sha256();size=0
            with temporary.open('xb') as output,stored_source(request['source'],limit) as chunks:
                for chunk in chunks:
                    size+=len(chunk)
                    if size>limit: raise FileFailure('file_too_large','Attachment exceeds the native transfer limit',413)
                    digest.update(chunk);output.write(chunk)
                output.flush();os.fsync(output.fileno())
            if size!=expected_size or digest.hexdigest()!=expected:
                raise FileFailure('native_attachment_changed','Stored attachment bytes do not match the reviewed file',409)
            target_in(root,name)
            if os.name=='nt': os.rename(temporary,target)  # Windows refuses an existing destination.
            else: os.link(temporary,target);temporary.unlink()
            return {'path':name,'size_bytes':size,'sha256':expected,'reused':False},b''
        except FileExistsError: continue
        finally: temporary.unlink(missing_ok=True)
    raise FileFailure('native_attachment_conflict','Existing input copies were preserved; no free attachment path is available')


def dispatch(request):
    action=request.get('action')
    if action not in {'file_action','snapshot','text','list','directory','materialize','stored_bytes','stat','range','prepare','runtime','stage_skill','prepare_skill'}:
        raise FileFailure('native_io_invalid','Unknown native file operation',422)
    limit=request.get('limit_bytes',MAX_FILE_BYTES)
    maximum=MAX_TRANSFER_BYTES if action=='materialize' else MAX_FILE_BYTES
    if type(limit) is not int or not 0<limit<=maximum: raise FileFailure('native_io_invalid','Invalid native file limit',422)
    if action=='runtime': return runtime_info(request)
    if action=='stored_bytes':
        data=bytearray()
        with stored_source(request['source'],limit) as chunks:
            for chunk in chunks:
                if len(data)+len(chunk)>limit: raise FileFailure('file_too_large','Stored file exceeds the native read limit',413)
                data.extend(chunk)
        return {},bytes(data)
    root=checked_root(request['root'],required=request.get('require_root',True),
        create=action=='materialize' or action in {'prepare','stage_skill'} and request.get('create_root',False))
    allow_root = action in {'list', 'directory', 'prepare', 'prepare_skill'} or (
        action == 'file_action' and request.get('operation') == 'mkdir')
    name = '' if action in {'materialize', 'stage_skill'} else relative_name(request.get('path', ''), allow_root=allow_root)
    if action=='materialize': return materialize(root,request)
    if action=='prepare': return prepare_directory(root,name,request)
    if action=='prepare_skill':
        value=prepare_directory(root,name,request)[0]
        return {**value,'runtime':runtime_info(request)[0]},b''
    if action=='stage_skill': return stage_skill(root,request)
    if action == 'file_action': return file_action(root, name, request)
    if action=='list': return directory(root,name,request)
    if action=='directory':
        target=target_in(root,name)
        if not target.is_dir(): raise FileFailure('native_directory_missing','Directory is unavailable',404)
        return {'absolute_path':display_path(str(target))},b''
    if action=='snapshot': return snapshot(root,name,limit)
    if action in {'stat','range'}: return file_range(root,name,request)
    encoding=request.get('encoding','utf-8')
    if encoding not in {'utf-8','utf-16','utf-16-le','utf-16-be','gb18030','cp1252'}:
        raise FileFailure('native_encoding_invalid','Unsupported text encoding',422)
    target=target_in(root,name)
    if not target.is_file(): raise FileFailure('native_file_missing','The native file is missing',404)
    with target.open('rb') as source: raw=source.read(limit+1)
    if encoding=='utf-8' and raw.startswith((b'\xff\xfe',b'\xfe\xff')): encoding='utf-16'
    try:
        decoder=codecs.getincrementaldecoder('utf-8-sig' if encoding=='utf-8' else encoding)(errors='strict')
        text=decoder.decode(raw[:limit],final=len(raw)<=limit)
    except UnicodeError as exc: raise FileFailure('native_file_encoding','Select the correct Windows text encoding',422) from exc
    if '\0' in text: raise FileFailure('native_file_binary','Use the file preview for binary content',422)
    return {'path':name,'encoding':encoding,'content':text[:40000],'truncated':len(raw)>limit or len(text)>40000,
        'sha256':hashlib.sha256(raw).hexdigest() if len(raw)<=limit else None},b''


if __name__=='__main__':
    try:
        raw=sys.stdin.buffer.readline(MAX_HEADER_BYTES+1)
        if len(raw)>MAX_HEADER_BYTES: raise FileFailure('native_io_invalid','Native request is too large',422)
        value,data=dispatch(json.loads(raw))
        header={'ok':True,'value':value,'size':len(data)}
    except FileFailure as error:
        header={'ok':False,'code':error.code,'message':error.message,'status':error.status};data=b''
    except Exception:
        header={'ok':False,'code':'native_file_io_failed','message':'The native file operation failed; no container fallback was attempted','status':409};data=b''
    sys.stdout.buffer.write(json.dumps(header,ensure_ascii=False).encode('utf-8')+b'\n')
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
