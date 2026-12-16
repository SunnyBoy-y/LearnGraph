"""Execute only the owner's already-approved launch envelope, after job assignment."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import threading
import time


# This worker also runs directly under python -I. Keep the shared policy import-free.
HOST_ENV_NAMES = frozenset({
    'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'TEMP', 'TMP', 'PATHEXT', 'COMSPEC',
    'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'ALLUSERSPROFILE',
    'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432',
    'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
    'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE',
    'FLUTTER_ROOT', 'PUB_CACHE', 'NSIS_HOME', 'JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'XDG_CACHE_HOME', 'PIP_CACHE_DIR', 'UV_CACHE_DIR', 'NPM_CONFIG_CACHE', 'PYTHONPYCACHEPREFIX',
})
SKILL_ENV_NAMES = frozenset({
    'LEARNGRAPH_SKILL_ROOT', 'LEARNGRAPH_WORKSPACE_ROOT', 'LEARNGRAPH_OUTPUT_DIR', 'PYTHONPATH',
})
COMMAND_ENV_NAMES = HOST_ENV_NAMES | SKILL_ENV_NAMES | {'PATH', 'PYTHONIOENCODING', 'PYTHONUTF8'}


def run(payload):
    helpers=runpy.run_path(str(Path(__file__).with_name('desktop_file_worker.py')))
    proof=payload.get('cwd_info') or {'root':payload['cwd'],'path':''}
    root=helpers['checked_root'](proof['root'],required=True)
    prepared=helpers['prepare_directory'](root,helpers['relative_name'](proof.get('path',''),allow_root=True),
        {'must_exist':True,'identity':proof.get('identity')})[0]
    directory=prepared['absolute_path']
    os.chdir(helpers['command_directory'](payload['binary'], directory))
    if payload.get('binary_identity') is not None:
        helpers['runtime_info']({'runtime':'python','python':payload['binary'],'identity':payload['binary_identity']})
    command=helpers['command_launch_args'](payload['binary'],payload['arguments'])
    environment=payload['environment']
    if any(key.upper() not in COMMAND_ENV_NAMES or not isinstance(value,str) or '\0' in value for key,value in environment.items()):
        raise ValueError('Invalid native environment')
    started = time.monotonic()
    head, tail = bytearray(), bytearray()
    lock = threading.Lock()
    total = 0
    # Separate the response budget from the runaway producer safety limit.
    flood = threading.Event()
    done = threading.Event()
    hard_limit = 64 * 1024 * 1024
    limit=int(payload.get('output_limit',65536))
    if not 1<=limit<=1024*1024: raise ValueError('Invalid output bound')
    try:
        process=subprocess.Popen(command,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
            env=environment,shell=False,bufsize=0,**helpers['command_window_options'](payload['binary']))
    except OSError as error:
        raise helpers['FileFailure']('desktop_shell_launch_failed','Could not start the approved native executable',503) from error
    def capture():
        nonlocal total
        try:
            while chunk := os.read(process.stdout.fileno(), 8192):
                with lock:
                    total += len(chunk)
                    take = min(len(chunk), limit // 2 - len(head))
                    head.extend(chunk[:take])
                    tail.extend(chunk[take:])
                    del tail[:max(0, len(tail) + len(head) - limit)]
                    if total > hard_limit:
                        flood.set()
                        done.set()
                        return
        except OSError:
            pass

    reader = threading.Thread(target=capture, daemon=True)
    reader.start()
    def watch_exit():
        process.wait()
        done.set()

    threading.Thread(target=watch_exit, daemon=True).start()
    remaining = max(0, payload['timeout_seconds'] - (time.monotonic() - started))
    timed_out = not done.wait(remaining)
    reader.join(timeout=.2)  # descendants may inherit stdout
    with lock:
        count = total
        raw = bytes(head + tail)
    if count > limit:
        marker = b'\n... [output omitted] ...\n' if limit >= 64 else b''
        left = (limit - len(marker)) // 2
        right = limit - len(marker) - left
        text = raw[:left].decode('utf-8', 'ignore') + marker.decode() + raw[-right:].decode('utf-8', 'ignore')
    else:
        text = raw.decode('utf-8', 'replace')
    encoded = text.replace('\r\n', '\n').removesuffix('\n').encode('utf-8')
    reason = 'timeout' if timed_out else 'output_limit' if flood.is_set() else 'exited'
    return {'output': encoded[:limit].decode('utf-8', 'ignore'), 'exit_code': process.poll(),
            'timed_out': timed_out, 'termination_reason': reason, 'total_output_bytes': count,
            'truncated': count > limit or len(encoded) > limit or reader.is_alive(),
            'latency_ms': int((time.monotonic() - started) * 1000)}


if __name__=='__main__':
    try:
        raw=sys.stdin.buffer.readline(256*1024+1)
        if len(raw)>256*1024: raise ValueError('Oversized launch envelope')
        value=run(json.loads(raw));response={'ok':True,'value':value,'size':0}
    except Exception:
        error=sys.exc_info()[1]
        response={'ok':False,'status':getattr(error,'status',409),'code':getattr(error,'code','desktop_shell_failed'),
            'message':getattr(error,'message','Native command preparation failed; no Docker fallback was attempted')}
    sys.stdout.buffer.write(json.dumps(response,ensure_ascii=False).encode('utf-8')+b'\n')
    sys.stdout.buffer.flush()
