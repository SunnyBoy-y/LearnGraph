"""Exercise stdout EOF before backend exit in the actual Win32 x86 shell."""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

from smoke_exe import native_window, remove_release_profile


HOST = """import os, sys, time
profile = sys.argv[1]
os.close(1)
with open(os.path.join(profile, 'stdout-closed'), 'w') as marker:
    marker.write(str(os.getpid()))
if os.environ.get('LEARNGRAPH_LIFECYCLE_STDIN_EXIT') == '1':
    os.read(0, 1)
    os._exit(0)
deadline = time.monotonic() + 30
while not os.path.exists(os.path.join(profile, 'exit-host')):
    if time.monotonic() >= deadline:
        os._exit(23)
    time.sleep(0.01)
os._exit(19)
"""


def test_backend_exit_order(executable: Path, runtime: Path, *, close_while_waiting=False) -> None:
    with tempfile.TemporaryDirectory(prefix='LearnGraphRelease-') as temporary:
        root = Path(temporary)
        app = root / 'app'
        python = app / 'desktop-host' / 'python'
        python.mkdir(parents=True)
        shutil.copy2(executable, app / 'learngraph.exe')
        # Only the interpreter core is needed by the controlled child. Never
        # modify the real payload, backend, user profile, or application data.
        for source in runtime.iterdir():
            if source.is_file() and source.suffix != '._pth':
                shutil.copy2(source, python / source.name)
        if (runtime / 'Lib' / 'encodings').is_dir():
            shutil.copytree(runtime / 'Lib' / 'encodings', python / 'Lib' / 'encodings')
        if (runtime / 'Lib' / 'os.py').is_file():
            shutil.copy2(runtime / 'Lib' / 'os.py', python / 'Lib' / 'os.py')
        (python / 'python._pth').write_text(
            '\n'.join([p.name for p in python.glob('python*.zip')] + ['Lib', '.']), encoding='ascii')
        (python.parent / 'desktop_host.py').write_text(HOST, encoding='utf-8')
        profile = root / 'profile' / 'LearnGraphDesktop'
        env = dict(os.environ, LOCALAPPDATA=str(profile.parent),
                   WEBVIEW2_USER_DATA_FOLDER=str(root / 'WebView2'),
                   LEARNGRAPH_LIFECYCLE_STDIN_EXIT=str(int(close_while_waiting)))
        process = subprocess.Popen([str(app / 'learngraph.exe')], cwd=app, env=env,
                                   creationflags=subprocess.CREATE_NO_WINDOW)
        hwnd = None
        try:
            deadline = time.monotonic() + 15
            while not (profile / 'stdout-closed').is_file():
                if process.poll() is not None:
                    raise RuntimeError(f'Native shell exited before fixture startup: {process.returncode}')
                if time.monotonic() >= deadline:
                    raise RuntimeError('Controlled backend did not close its stdout')
                time.sleep(0.01)
            user, hwnd = native_window(process.pid)
            user.GetDlgItem.argtypes = [wt.HWND, ctypes.c_int]
            user.GetDlgItem.restype = wt.HWND
            user.IsWindowVisible.argtypes = [wt.HWND]
            user.PostMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
            retry = user.GetDlgItem(hwnd, 1)
            assert retry, 'Native retry control must exist'
            # Hold the process alive after EOF so pipe closure and process
            # exit are separate events, even on fast or heavily loaded runners.
            deadline = time.monotonic() + 1
            while time.monotonic() < deadline:
                assert process.poll() is None, 'Output EOF must not close the shell'
                assert not user.IsWindowVisible(retry), 'Output EOF alone is not backend exit'
                time.sleep(0.01)
            if close_while_waiting:
                user.PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE
                assert process.wait(timeout=8) == 0, 'Shell shutdown must finish while the exit observer is waiting'
                print('PASS: native shell shuts down while its backend exit observer is waiting', flush=True)
            else:
                (profile / 'exit-host').touch()
                deadline = time.monotonic() + 5
                log = profile / 'startup.log'
                while time.monotonic() < deadline:
                    if user.IsWindowVisible(retry) and '[native] workspace failed' in log.read_text(encoding='utf-8'):
                        break
                    time.sleep(0.01)
                assert process.poll() is None, 'Backend failure must retain the shell'
                assert user.IsWindowVisible(retry), 'Backend exit after stdout EOF must reveal retry UI'
                assert '[native] workspace failed' in log.read_text(encoding='utf-8'), 'Failure transition must be recorded'
                print('PASS: native shell waits for backend exit after stdout EOF and reveals retry UI', flush=True)
        except Exception:
            log = profile / 'startup.log'
            if log.is_file():
                print(log.read_text(encoding='utf-8', errors='replace')[-5000:], file=sys.stderr)
            raise
        finally:
            if profile.is_dir():
                (profile / 'exit-host').touch()
            if process.poll() is None:
                if hwnd:
                    user.PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE
                else:
                    process.terminate()
                process.wait(timeout=15)
            remove_release_profile(root)


if __name__ == '__main__':
    for close_while_waiting in (False, True):
        test_backend_exit_order(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(),
                                close_while_waiting=close_while_waiting)
