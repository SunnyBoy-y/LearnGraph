"""Execute only the owner's already-approved launch envelope, after job assignment."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import threading
import time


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
    allowed={'SYSTEMROOT','WINDIR','TEMP','TMP','PATHEXT','USERPROFILE','LOCALAPPDATA','APPDATA','PATH',
        'PYTHONIOENCODING','PYTHONUTF8','PYTHONPATH','LEARNGRAPH_SKILL_ROOT','LEARNGRAPH_WORKSPACE_ROOT','LEARNGRAPH_OUTPUT_DIR',
        'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','COMSPEC',
        'XDG_CACHE_HOME','PIP_CACHE_DIR','UV_CACHE_DIR','NPM_CONFIG_CACHE','PYTHONPYCACHEPREFIX'}
    environment=payload['environment']
    if any(key.upper() not in allowed or not isinstance(value,str) or '\0' in value for key,value in environment.items()):
        raise ValueError('Invalid native environment')
    started=time.monotonic();output=bytearray();lock=threading.Lock();overflow=threading.Event()
    limit=int(payload.get('output_limit',65536))
    if not 1<=limit<=1024*1024: raise ValueError('Invalid output bound')
    try:
        process=subprocess.Popen(command,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
            env=environment,shell=False,bufsize=0,creationflags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0)
    except OSError as error:
        raise helpers['FileFailure']('desktop_shell_launch_failed','Could not start the approved native executable',503) from error
    def capture():
        try:
            while chunk:=os.read(process.stdout.fileno(),8192):
                with lock:
                    remaining=limit-len(output)
                    output.extend(chunk[:remaining])
                    if len(chunk)>remaining: overflow.set();return
        except OSError: pass
    reader=threading.Thread(target=capture,daemon=True);reader.start()
    timed_out=False
    while process.poll() is None:
        if overflow.wait(.02): break
        if time.monotonic()-started>=payload['timeout_seconds']: timed_out=True;break
    reader.join(timeout=.2)
    with lock: text=bytes(output).decode('utf-8',errors='replace').replace('\r\n','\n').strip()
    encoded=text.encode('utf-8')
    return {'output':encoded[:limit].decode('utf-8',errors='ignore'),'exit_code':process.poll(),
        'timed_out':timed_out,'truncated':overflow.is_set() or len(encoded)>limit,
        'latency_ms':int((time.monotonic()-started)*1000)}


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
