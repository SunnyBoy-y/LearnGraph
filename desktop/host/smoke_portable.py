"""Run a shipped portable ZIP and a local version-only upgrade fixture."""
from contextlib import closing
import copy
import ctypes
import ctypes.wintypes as wt
import hashlib
import os
from pathlib import Path
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from zipfile import ZIP_DEFLATED, ZipFile

from smoke_exe import wait_for_page, verify_canvas_library


def windows_for(root, executable='learngraph.exe'):
    user = ctypes.WinDLL('user32', use_last_error=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    callback = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    user.EnumWindows.argtypes = [callback, wt.LPARAM]
    user.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
    kernel.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
    kernel.OpenProcess.restype = wt.HANDLE
    kernel.QueryFullProcessImageNameW.argtypes = [wt.HANDLE, wt.DWORD, wt.LPWSTR, ctypes.POINTER(wt.DWORD)]
    kernel.CloseHandle.argtypes = [wt.HANDLE]
    result = []
    @callback
    def visit(hwnd, _):
        pid = wt.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        handle = kernel.OpenProcess(0x1000, False, pid.value)
        if handle:
            try:
                size = wt.DWORD(32768)
                value = ctypes.create_unicode_buffer(size.value)
                if kernel.QueryFullProcessImageNameW(handle, 0, value, ctypes.byref(size)):
                    if Path(value.value).resolve() == root / executable:
                        result.append((hwnd, pid.value))
            finally:
                kernel.CloseHandle(handle)
        return True
    user.EnumWindows(visit, 0)
    return result


def close_windows(root):
    user = ctypes.WinDLL('user32', use_last_error=True)
    user.PostMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
    for hwnd, _ in windows_for(root):
        user.PostMessageW(hwnd, 0x0010, 0, 0)
    for _ in range(200):
        if not windows_for(root):
            return
        time.sleep(.1)
    for _, pid in windows_for(root):
        subprocess.run(['taskkill.exe', '/PID', str(pid), '/T', '/F'], capture_output=True)


def launch(root, unrelated):
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    env = dict(os.environ, LOCALAPPDATA=str(unrelated),
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f'--remote-debugging-port={port} --remote-debugging-address=127.0.0.1',
        LEARNGRAPH_DATABASE_URL='postgresql://invalid/must-not-be-used')
    process = subprocess.Popen([str(root / 'learngraph.exe')], cwd=root, env=env,
                               creationflags=subprocess.CREATE_NO_WINDOW)
    wait_for_page(port, process)
    return process, port


def upgraded_fixture(source, target, version):
    with ZipFile(source) as original, ZipFile(target, 'w', ZIP_DEFLATED, compresslevel=6) as updated:
        for item in original.infolist():
            info = copy.copy(item)
            if item.filename == 'LearnGraph/desktop-host/VERSION':
                updated.writestr(info, 'v' + version + '\n')
            else:
                with original.open(item) as incoming, updated.open(info, 'w') as outgoing:
                    shutil.copyfileobj(incoming, outgoing)


def test_portable(archive):
    with tempfile.TemporaryDirectory(prefix='LearnGraph-PortableQA-') as temporary:
        workspace = Path(temporary).resolve()
        destination = workspace / '便携版 with spaces'
        destination.mkdir()
        with ZipFile(archive) as bundle:
            bundle.extractall(destination)
        root = destination / 'LearnGraph'
        profile = root / 'LearnGraphData'
        assert (root / 'learngraph.portable').is_file() and (root / 'Uninstall.exe').is_file()
        assert not profile.exists(), 'Release archives must not contain user data'
        unrelated = workspace / 'unrelated-appdata'
        updater = None
        try:
            running, port = launch(root, unrelated)
            verify_canvas_library(port)
            assert (profile / 'learngraph.db').is_file()
            assert (profile / 'WebView2').is_dir()
            assert not (unrelated / 'LearnGraphDesktop').exists()
            identity = (profile / 'profile-id.txt').read_bytes()
            (root / 'custom-user-file.txt').write_text('keep unrelated portable files')
            (profile / 'attachment-proof.txt').write_text('keep workspace attachments')
            with closing(sqlite3.connect(profile / 'learngraph.db')) as database:
                database.execute('CREATE TABLE portable_update_proof(value TEXT)')
                database.execute("INSERT INTO portable_update_proof VALUES ('keep conversation data')")
                database.commit()
            current = (root / 'desktop-host/VERSION').read_text().strip().lstrip('vV')
            pieces = [int(value) for value in current.split('.')]
            while len(pieces) < 3:
                pieces.append(0)
            pieces[2] += 1
            version = '.'.join(map(str, pieces))
            job = root / '.learngraph-update-acceptance'
            job.mkdir()
            package = job / f'LearnGraph-Portable-{version}-fixture.zip'
            upgraded_fixture(archive, package, version)
            with package.open('rb') as content:
                digest = hashlib.file_digest(content, 'sha256').hexdigest()
            # Load the actual shipped installer code. Only native error dialogs
            # are omitted so an acceptance failure reports to CI instead.
            installer = root / 'desktop-host/app/services/desktop_install.py'
            import importlib.util
            spec = importlib.util.spec_from_file_location('shipped_portable_installer', installer)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            stage = job / 'staged'
            stage.mkdir()
            module.extract(package, stage, version, True)
            shutil.copytree(root / 'desktop-host/python', job / 'runtime',
                ignore=shutil.ignore_patterns('site-packages', 'Scripts', '__pycache__', 'test', 'tests', 'include'))
            shutil.copyfile(installer, job / 'install.py')
            progress = stage / 'desktop-host/update-progress.exe'
            if progress.is_file():
                shutil.copyfile(progress, job / 'update-progress.exe')
            log = profile / 'startup.log'
            matches = re.findall(r'Started server process \[([0-9]+)\]', log.read_text(encoding='utf-8', errors='replace'))
            assert matches, 'The real portable backend must be running before the update'
            helper = ("import runpy,sys; from pathlib import Path; from contextlib import ExitStack; "
                      "m=runpy.run_path(sys.argv[1]); sys.argv=sys.argv[1:]; "
                      "stack=ExitStack(); stack.enter_context(m['native_progress'](Path(sys.argv[3]).parent)); "
                      "stack.enter_context(m['update_lock'](Path(sys.argv[1]))); "
                      "m['main'](); stack.close()")
            with (job / 'helper.log').open('wb') as output:
                updater = subprocess.Popen([job / 'runtime/python.exe', '-I', '-B', '-c', helper, job / 'install.py',
                    root, profile, package, digest, version, str(running.pid), matches[-1]],
                    cwd=job, stdout=output, stderr=output, creationflags=subprocess.CREATE_NO_WINDOW)
            if progress.is_file():
                for _ in range(100):
                    if windows_for(job, 'update-progress.exe'):
                        break
                    time.sleep(.1)
                else:
                    raise AssertionError('The actual native update progress window must be visible')
            close_windows(root)
            running.wait(timeout=30)
            assert updater.wait(timeout=360) == 0, (job / 'helper.log').read_text(errors='replace')
            assert (job / 'completed').is_file()
            assert (root / 'desktop-host/VERSION').read_text().strip().lstrip('vV') == version
            assert windows_for(root), 'The native updater must restart the portable GUI'
            assert (profile / 'profile-id.txt').read_bytes() == identity
            assert (profile / 'attachment-proof.txt').read_text() == 'keep workspace attachments'
            assert (root / 'custom-user-file.txt').read_text() == 'keep unrelated portable files'
            with closing(sqlite3.connect(profile / 'learngraph.db')) as database:
                assert database.execute('SELECT value FROM portable_update_proof').fetchone() == ('keep conversation data',)
            assert not list((profile / 'update-backups').glob('*.db'))
            assert len(list((profile / 'learngraph.db.shards').glob('chat-*.db'))) == 4
            print('PASS: shipped portable ZIP, native GUI/WebGL, isolated portable profile, native update/restart, '
                  'SQLite/attachments/identity/unrelated-file retention (local version-only upgrade fixture).')
        finally:
            close_windows(root)
            if updater is not None and updater.poll() is None:
                updater.terminate()
                updater.wait(timeout=15)
            time.sleep(3)


if __name__ == '__main__':
    if os.name != 'nt':
        raise SystemExit('Windows native portable acceptance only')
    test_portable(Path(sys.argv[1]).resolve())
