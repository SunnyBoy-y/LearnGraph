"""Hard-deadline native I/O transport. A chat-side timeout is not process cleanup."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import sysconfig
import threading
import time

from app.core.errors import AppError
from app.services.desktop_file_worker import MAX_FILE_BYTES, MAX_HEADER_BYTES, relative_name, FileFailure

READ_TIMEOUT=20
TRANSFER_TIMEOUT=60
_slots=threading.BoundedSemaphore(4)
_command_slots=threading.BoundedSemaphore(2)
_mcp_slots=threading.BoundedSemaphore(2)
_fetch_slots=threading.BoundedSemaphore(4)


class _CleanupPending(AppError):
    pass


def _helper_path(): return Path(__file__).with_name('desktop_file_worker.py')


def _worker_command(helper=None):
    base=getattr(sys,'_base_executable',sys.executable)
    # Avoid both venv-launcher children and site hooks before job assignment.
    executable=base if os.name=='nt' and sys.prefix!=sys.base_prefix else sys.executable
    cache_options=['-X',f'pycache_prefix={sys.pycache_prefix}'] if sys.pycache_prefix else []
    return [executable,'-I','-S',*cache_options,'-c',
        "import runpy,sys;sys.path.append(sys.argv[1]);runpy.run_path(sys.argv[2],run_name='__main__')",
        sysconfig.get_paths()['purelib'],str(_helper_path() if helper is None else helper)]


@contextmanager
def _process_group():
    if os.name=='nt':
        from app.services.desktop_commands import command_job
        with command_job() as attach: yield attach
    else:
        processes=[]
        try: yield processes.append
        finally:
            for process in processes:
                try: os.killpg(process.pid,signal.SIGKILL)
                except ProcessLookupError: pass
                try: process.wait(timeout=2)
                except subprocess.TimeoutExpired: pass


def request(payload,*,timeout=READ_TIMEOUT,cancel_check=None):
    return _in_pool(payload,timeout,_slots,cancel_check=cancel_check)


def command_request(payload,*,timeout,cancel_check=None):
    return _in_pool(payload,timeout,_command_slots,
        helper=Path(__file__).with_name('desktop_command_worker.py'),cancel_check=cancel_check)


def mcp_request(payload,*,timeout,cancel_check=None):
    return _in_pool(payload,timeout,_mcp_slots,
        helper=Path(__file__).with_name('desktop_mcp_worker.py'),cancel_check=cancel_check)


def fetch_request(payload, *, timeout):
    return _in_pool(payload, timeout, _fetch_slots,
        helper=Path(__file__).parents[1] / 'providers' / 'desktop_fetch_worker.py')


def code_request(payload):
    return _in_pool(payload, READ_TIMEOUT, _slots,
        helper=Path(__file__).with_name('desktop_code_worker.py'))


def _in_pool(payload,timeout,pool,*,helper=None,cancel_check=None):
    if not pool.acquire(blocking=False):
        raise AppError(429,'native_file_busy','Other native file operations are running; retry after they finish')
    handed_off=False
    try: return _request(payload,timeout=timeout,pool=pool,helper=helper,cancel_check=cancel_check)
    except _CleanupPending:
        handed_off=True
        raise
    finally:
        if not handed_off: pool.release()


def _request(payload,*,timeout,pool,helper=None,cancel_check=None):
    encoded=json.dumps(payload,ensure_ascii=False).encode('utf-8')+b'\n'
    if len(encoded)>MAX_HEADER_BYTES: raise AppError(413,'native_io_request_limit','Native file request is too large')
    limit=MAX_HEADER_BYTES+(payload.get('limit_bytes',MAX_FILE_BYTES) if payload.get('action') in {'snapshot','stored_bytes','range'} else 0)
    env={k:v for k,v in os.environ.items() if k.upper() in {'SYSTEMROOT','WINDIR','TEMP','TMP','HOME','TMPDIR','LANG','LC_ALL'}}
    env.update(PYTHONIOENCODING='utf-8',PYTHONUTF8='1')
    result=bytearray();overflow=threading.Event();write_failed=threading.Event()
    process=None;read_thread=write_thread=None;expired=False;canceled=False
    started=time.monotonic()
    try:
        if cancel_check is not None and cancel_check():
            raise AppError(409,'desktop_command_canceled','The native operation was canceled or its authorization changed')
        with _process_group() as attach:
            process=subprocess.Popen(_worker_command(helper),
                stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=env,bufsize=0,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0,start_new_session=os.name!='nt')
            attach(process)
            def write_request():
                try:
                    remaining=memoryview(encoded)
                    while remaining:
                        written=process.stdin.write(remaining)
                        if not written: raise OSError('Worker closed input')
                        remaining=remaining[written:]
                except OSError: write_failed.set()
                finally: process.stdin.close()
            def capture():
                try:
                    while chunk:=os.read(process.stdout.fileno(),65536):
                        remaining=limit-len(result)
                        result.extend(chunk[:remaining])
                        if len(chunk)>remaining: overflow.set();return
                except OSError: write_failed.set()
            write_thread=threading.Thread(target=write_request,daemon=True)
            read_thread=threading.Thread(target=capture,daemon=True)
            write_thread.start();read_thread.start()
            next_check=started
            while process.poll() is None:
                if overflow.wait(.02): break
                if time.monotonic()-started>=timeout: expired=True;break
                if cancel_check is not None and time.monotonic()>=next_check:
                    next_check=time.monotonic()+.5
                    if cancel_check(): canceled=True;break
    except (OSError,ValueError,subprocess.SubprocessError) as exc:
        raise AppError(503,'native_file_worker_unavailable','Could not start the native file reader') from exc
    finally:
        if process is not None:
            # Job close/group termination precedes pipe joins, including descendants holding stdout.
            pending=False
            try:
                process.wait(timeout=5)
                for thread in (write_thread,read_thread):
                    if thread is not None: thread.join(timeout=2)
                pending=any(thread is not None and thread.is_alive() for thread in (write_thread,read_thread))
            except subprocess.TimeoutExpired:
                pending=True
            def close_streams():
                for stream in (process.stdin,process.stdout):
                    try:
                        if stream is not None and not stream.closed: stream.close()
                    except OSError: pass
            if pending:
                # Windows may still be canceling device I/O after job termination.
                # Never close a descriptor underneath a blocked CRT reader here.
                def reap():
                    try:
                        process.wait()
                        for thread in (write_thread,read_thread):
                            if thread is not None: thread.join()
                        close_streams()
                    finally: pool.release()
                threading.Thread(target=reap,daemon=True).start()
                raise _CleanupPending(503,'native_file_cleanup_pending',
                    'Native file I/O was canceled; Windows cleanup is still pending. Reconnect the drive or restart the desktop app')
            close_streams()
    if expired: raise AppError(504,'native_file_timeout','Native file I/O exceeded its deadline; the reader was stopped')
    if canceled: raise AppError(409,'desktop_command_canceled','The native operation was canceled or its authorization changed')
    if overflow.is_set(): raise AppError(413,'native_file_response_limit','Native file response exceeded its byte limit')
    header,separator,data=bytes(result).partition(b'\n')
    try:
        if not separator or len(header)>MAX_HEADER_BYTES or write_failed.is_set() or process.returncode!=0: raise ValueError('Invalid response')
        response=json.loads(header)
        if response.get('ok') is not True:
            raise AppError(int(response.get('status',409)),str(response.get('code','native_file_io_failed')),
                           str(response.get('message','Native file operation failed')))
        if not isinstance(response.get('value'),dict) or type(response.get('size')) is not int or response['size']!=len(data):
            raise ValueError('Invalid response')
        return response['value'],data
    except (ValueError,TypeError,KeyError) as exc:
        raise AppError(502,'native_file_protocol_failed','The native file worker returned an invalid result') from exc


def normalize(value,*,allow_root=False):
    try: return relative_name(value,allow_root=allow_root)
    except FileFailure as exc: raise AppError(exc.status,exc.code,exc.message) from exc
