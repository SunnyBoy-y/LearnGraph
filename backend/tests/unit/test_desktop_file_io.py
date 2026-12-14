"""Actual worker processes, bounded pipes and Windows descendant cleanup."""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time

import pytest

from app.core.errors import AppError
from app.services import desktop_file_io as io


def test_real_worker_preserves_binary_and_reads_windows_text(tmp_path):
    raw=b'\0\xff\x80ORIGINAL'
    (tmp_path/'binary.bin').write_bytes(raw)
    meta,data=io.request({'action':'snapshot','root':str(tmp_path),'path':'binary.bin','limit_bytes':100})
    assert data==raw and meta['sha256']==hashlib.sha256(raw).hexdigest()
    (tmp_path/'text.txt').write_bytes('native text'.encode('utf-16'))
    value,data=io.request({'action':'text','root':str(tmp_path),'path':'text.txt','limit_bytes':1024})
    assert value['content']=='native text' and value['encoding']=='utf-16' and not data


def test_worker_does_not_resolve_user_paths_in_parent(tmp_path,monkeypatch):
    (tmp_path/'data.txt').write_text('bounded')
    original=Path.resolve
    def resolve(path,*a,**kw):
        if path==tmp_path or path.is_relative_to(tmp_path): pytest.fail('User path I/O must run in the worker')
        return original(path,*a,**kw)
    monkeypatch.setattr(Path,'resolve',resolve)
    _,data=io.request({'action':'snapshot','root':str(tmp_path),'path':'data.txt','limit_bytes':100})
    assert data==b'bounded'


def test_real_worker_reports_limits_and_invalid_paths_without_leaking_content(tmp_path):
    (tmp_path/'large.txt').write_bytes(b'synthetic-secret-content')
    with pytest.raises(AppError) as error:
        io.request({'action':'snapshot','root':str(tmp_path),'path':'large.txt','limit_bytes':4})
    assert error.value.code=='native_file_too_large' and 'synthetic-secret' not in error.value.message
    for path in ('../outside','C:/Windows/win.ini','NUL','a:stream','file.','/absolute'):
        with pytest.raises(AppError): io.normalize(path)


def test_worker_environment_does_not_inherit_app_or_model_secrets(tmp_path,monkeypatch):
    helper=tmp_path/'env-worker.py'
    helper.write_text("import os,json,sys\nsys.stdin.buffer.readline()\nprint(json.dumps({'ok':True,'size':0,'value':{'secret':any(k in os.environ for k in ['LEARNGRAPH_MASTER_KEY','OPENAI_API_KEY'])}}))\n")
    monkeypatch.setattr(io,'_helper_path',lambda:helper)
    monkeypatch.setenv('LEARNGRAPH_MASTER_KEY','synthetic-app-key')
    monkeypatch.setenv('OPENAI_API_KEY','synthetic-model-key')
    value,_=io.request({'action':'list','root':str(tmp_path)})
    assert value['secret'] is False


def _alive(pid):
    if os.name != 'nt':
        state=subprocess.run(['/bin/ps','-o','state=','-p',str(pid)],capture_output=True,text=True)
        return state.returncode==0 and not state.stdout.strip().startswith('Z')
    import ctypes.wintypes as wt
    kernel=ctypes.WinDLL('kernel32',use_last_error=True)
    kernel.OpenProcess.argtypes=[wt.DWORD,wt.BOOL,wt.DWORD];kernel.OpenProcess.restype=wt.HANDLE
    kernel.GetExitCodeProcess.argtypes=[wt.HANDLE,ctypes.POINTER(wt.DWORD)]
    kernel.CloseHandle.argtypes=[wt.HANDLE]
    handle=kernel.OpenProcess(0x1000,False,pid)
    if not handle: return False
    try:
        code=wt.DWORD()
        return bool(kernel.GetExitCodeProcess(handle,ctypes.byref(code))) and code.value==259
    finally: kernel.CloseHandle(handle)


@pytest.mark.skipif(os.name!='nt',reason='Windows Job Object lifecycle')
def test_stalled_worker_and_descendants_are_stopped_before_timeout_returns(tmp_path,monkeypatch):
    helper=tmp_path/'stalled-worker.py';marker=tmp_path/'pid.txt'
    helper.write_text("import sys,subprocess,time\nfrom pathlib import Path\nsys.stdin.buffer.readline()\n"
        "child=subprocess.Popen([sys.executable,'-c','import time;time.sleep(90)'])\n"
        f"Path({str(marker)!r}).write_text(str(child.pid))\ntime.sleep(90)\n")
    monkeypatch.setattr(io,'_helper_path',lambda:helper)
    started=time.monotonic()
    with pytest.raises(AppError) as error: io.request({'action':'list','root':str(tmp_path)},timeout=1.5)
    assert error.value.code=='native_file_timeout' and time.monotonic()-started<10
    pid=int(marker.read_text())
    for _ in range(30):
        if not _alive(pid): break
        time.sleep(.1)
    assert not _alive(pid),'A timed-out reader must not leave a descendant holding its pipes'


def test_worker_output_and_invalid_protocol_are_bounded(tmp_path,monkeypatch):
    helper=tmp_path/'overflow.py'
    helper.write_text("import sys\nsys.stdin.buffer.readline()\nsys.stdout.buffer.write(b'x'*(4*1024*1024));sys.stdout.buffer.flush()\n")
    monkeypatch.setattr(io,'_helper_path',lambda:helper)
    with pytest.raises(AppError) as error: io.request({'action':'list','root':str(tmp_path)})
    assert error.value.code=='native_file_response_limit'


def test_native_file_concurrency_is_bounded_before_starting_a_process(monkeypatch):
    import threading
    monkeypatch.setattr(io,'_slots',threading.BoundedSemaphore(1))
    io._slots.acquire()
    monkeypatch.setattr(io.subprocess,'Popen',lambda *a,**kw:pytest.fail('No worker may start over capacity'))
    try:
        with pytest.raises(AppError) as error: io.request({'action':'list','root':'unused'})
        assert error.value.code=='native_file_busy'
    finally: io._slots.release()


def test_revoked_native_launch_never_starts_a_worker(monkeypatch):
    monkeypatch.setattr(io.subprocess,'Popen',lambda *a,**kw:pytest.fail('Known revoked work must not start'))
    with pytest.raises(AppError) as error:
        io.mcp_request({'action':'execute'},timeout=1,cancel_check=lambda:True)
    assert error.value.code=='desktop_command_canceled'


def test_busy_mcp_workers_do_not_consume_file_tree_capacity(tmp_path,monkeypatch):
    import threading
    pool=threading.BoundedSemaphore(1)
    monkeypatch.setattr(io,'_mcp_slots',pool)
    pool.acquire()
    try:
        with pytest.raises(AppError) as error: io.mcp_request({'action':'resolve'},timeout=1)
        assert error.value.code=='native_file_busy'
        (tmp_path/'file.txt').write_text('available')
        _,data=io.request({'action':'snapshot','root':str(tmp_path),'path':'file.txt','limit_bytes':100})
        assert data==b'available'
    finally: pool.release()


def test_late_os_cleanup_retains_capacity_without_blocking_request(tmp_path,monkeypatch):
    import subprocess
    import threading
    pool=threading.BoundedSemaphore(1)
    monkeypatch.setattr(io,'_slots',pool)
    original=io.subprocess.Popen.wait
    release=threading.Event();reaping=threading.Event()
    def wait(process,timeout=None):
        if timeout==5: raise subprocess.TimeoutExpired('synthetic delayed device cleanup',timeout)
        if timeout is None:
            reaping.set();release.wait(timeout=5)
        return original(process,timeout=timeout)
    monkeypatch.setattr(io.subprocess.Popen,'wait',wait)
    try:
        with pytest.raises(AppError) as error:
            io.request({'action':'directory','root':str(tmp_path),'path':''})
        assert error.value.code=='native_file_cleanup_pending' and reaping.wait(1)
        with pytest.raises(AppError) as busy: io.request({'action':'directory','root':str(tmp_path),'path':''})
        assert busy.value.code=='native_file_busy'
    finally: release.set()
    assert pool.acquire(timeout=5),'Capacity must return only after the reader and pipes are reaped'
    pool.release()


def test_materialization_is_idempotent_and_preserves_modified_copies(tmp_path):
    source=tmp_path/'storage';source.mkdir()
    data=b'original\0\xffattachment';(source/'object.bin').write_bytes(data)
    root=tmp_path/'terminal-workspace'
    request={'action':'materialize','root':str(root),'require_root':False,
        'source':{'kind':'local','root':str(source),'object_key':'object.bin'},
        'paths':['inputs/file/original.bin','inputs/file/original-copy.bin'],
        'limit_bytes':1024,'size_bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()}
    first,_=io.request(request)
    assert (root/first['path']).read_bytes()==data and not first['reused']
    again,_=io.request(request)
    assert again['path']==first['path'] and again['reused']
    (root/first['path']).write_bytes(b'user-edited-copy')
    replacement,_=io.request(request)
    assert replacement['path']!=first['path']
    assert (root/first['path']).read_bytes()==b'user-edited-copy'
    assert (root/replacement['path']).read_bytes()==data


def test_materialization_rejects_corrupt_source_and_does_not_recreate_project(tmp_path):
    source=tmp_path/'storage';source.mkdir();(source/'object').write_bytes(b'changed')
    root=tmp_path/'project';root.mkdir()
    payload={'action':'materialize','root':str(root),'require_root':True,
        'source':{'kind':'local','root':str(source),'object_key':'object'},'paths':['inputs/data.bin'],
        'limit_bytes':1024,'size_bytes':3,'sha256':hashlib.sha256(b'old').hexdigest()}
    with pytest.raises(AppError) as error: io.request(payload)
    assert error.value.code=='native_attachment_changed'
    assert not (root/'inputs/data.bin').exists()
    assert not list(root.rglob('.learngraph-transfer-*'))
    payload['root']=str(tmp_path/'missing-project')
    with pytest.raises(AppError) as error: io.request(payload)
    assert error.value.code=='project_directory_missing' and not Path(payload['root']).exists()


def test_interrupted_transfer_staging_is_recovered_without_touching_user_copy(tmp_path):
    source=tmp_path/'storage';source.mkdir();data=b'complete original'
    (source/'object').write_bytes(data)
    root=tmp_path/'project';(root/'inputs').mkdir(parents=True)
    digest=hashlib.sha256(data).hexdigest()
    stale=root/'inputs'/f'.learngraph-transfer-{digest[:32]}.tmp'
    stale.write_bytes(b'partial transfer')
    user=root/'inputs/user.txt';user.write_text('user notes')
    result,_=io.request({'action':'materialize','root':str(root),'require_root':True,
        'source':{'kind':'local','root':str(source),'object_key':'object'},'paths':['inputs/original.bin'],
        'limit_bytes':1024,'size_bytes':len(data),'sha256':digest})
    assert (root/result['path']).read_bytes()==data
    assert user.read_text()=='user notes' and not stale.exists()


@pytest.mark.skipif(os.name!='nt',reason='Extended Windows paths')
def test_worker_supports_long_windows_paths_without_parent_path_io(tmp_path):
    root=tmp_path/('long-segment-'*6)/('nested-segment-'*6)
    extended=Path('\\\\?\\'+str(root))
    extended.mkdir(parents=True)
    source=extended/'original.txt';source.write_bytes(b'LONG-WINDOWS-PATH')
    assert len(str(source))>260
    meta,data=io.request({'action':'snapshot','root':str(root),'path':'original.txt','limit_bytes':100})
    assert meta['filename']=='original.txt' and data==b'LONG-WINDOWS-PATH'
