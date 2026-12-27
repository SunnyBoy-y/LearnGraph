"""Run GUI acceptance as a verified ordinary Windows user.

Elevated WebView2 hosts ignore environment debugging overrides. A hosted CI
fixture supplies a disposable standard account; local standard users run as-is.
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys


class SidAndAttributes(ctypes.Structure):
    _fields_ = [('sid', wt.LPVOID), ('attributes', wt.DWORD)]


def integrity_level() -> int:
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    security = ctypes.WinDLL('advapi32', use_last_error=True)
    kernel.GetCurrentProcess.restype = wt.HANDLE
    kernel.CloseHandle.argtypes = [wt.HANDLE]
    security.OpenProcessToken.argtypes = [wt.HANDLE, wt.DWORD, ctypes.POINTER(wt.HANDLE)]
    security.GetTokenInformation.argtypes = [wt.HANDLE, ctypes.c_int, wt.LPVOID, wt.DWORD, ctypes.POINTER(wt.DWORD)]
    security.GetSidSubAuthorityCount.argtypes = [wt.LPVOID]
    security.GetSidSubAuthorityCount.restype = ctypes.POINTER(wt.BYTE)
    security.GetSidSubAuthority.argtypes = [wt.LPVOID, wt.DWORD]
    security.GetSidSubAuthority.restype = ctypes.POINTER(wt.DWORD)
    token = wt.HANDLE()
    if not security.OpenProcessToken(kernel.GetCurrentProcess(), 0x0008, ctypes.byref(token)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        needed = wt.DWORD()
        security.GetTokenInformation(token, 25, None, 0, ctypes.byref(needed))
        if not needed.value:
            raise ctypes.WinError(ctypes.get_last_error())
        buffer = ctypes.create_string_buffer(needed.value)
        if not security.GetTokenInformation(token, 25, buffer, needed.value, ctypes.byref(needed)):
            raise ctypes.WinError(ctypes.get_last_error())
        label = ctypes.cast(buffer, ctypes.POINTER(SidAndAttributes)).contents
        count = security.GetSidSubAuthorityCount(label.sid).contents.value
        return security.GetSidSubAuthority(label.sid, count - 1).contents.value
    finally:
        kernel.CloseHandle(token)


def verify_standard_user() -> None:
    if os.name != 'nt':
        raise RuntimeError('Windows GUI acceptance requires Windows')
    if integrity_level() != 0x2000 or ctypes.windll.shell32.IsUserAnAdmin():
        raise RuntimeError('GUI acceptance must run as a non-admin at medium integrity')


def run_standard_user(script: Path, arguments: list[str]) -> int:
    command = [str(Path(__file__).resolve()), '--verify', str(script.resolve()), *arguments]
    level = integrity_level()
    admin = bool(ctypes.windll.shell32.IsUserAnAdmin())
    print(f'Windows GUI launcher: source_integrity={level}, admin={admin}', flush=True)
    if level == 0x2000 and not admin:
        return subprocess.call([sys.executable, *command])
    fixture = os.environ.get('LEARNGRAPH_GUI_CREDENTIAL_FILE')
    powershell = shutil.which('pwsh')
    if os.environ.get('GITHUB_ACTIONS') != 'true' or not fixture or not Path(fixture).is_file() or not powershell:
        raise RuntimeError('Use an ordinary Windows console or the hosted CI standard-user fixture')
    result = subprocess.call([powershell, '-NoProfile', '-NonInteractive', '-File',
        str(Path(__file__).with_name('run_ci_user.ps1')), '-Python', sys.executable,
        '-ArgumentsJson', json.dumps(command, ensure_ascii=True)])
    return result - 2**32 if result >= 2**31 else result


if __name__ == '__main__':
    if len(sys.argv) < 2:
        raise SystemExit('Usage: standard_user.py SCRIPT [ARGS...]')
    if sys.argv[1] == '--verify':
        verify_standard_user()
        print('PASS: Windows GUI acceptance is non-admin at medium integrity', flush=True)
        sys.argv = sys.argv[2:]
        sys.path.insert(0, str(Path(sys.argv[0]).resolve().parent))
        runpy.run_path(sys.argv[0], run_name='__main__')
    else:
        raise SystemExit(run_standard_user(Path(sys.argv[1]), sys.argv[2:]))
