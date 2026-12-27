"""Run Windows GUI acceptance with the ordinary user's medium-integrity token.

Elevated WebView2 hosts intentionally ignore environment debugging overrides.
Keep this launcher in the test harness; production apps never enable debugging.
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile


class SidAndAttributes(ctypes.Structure):
    _fields_ = [('sid', wt.LPVOID), ('attributes', wt.DWORD)]


class StartupInfo(ctypes.Structure):
    _fields_ = [('cb', wt.DWORD), ('reserved', wt.LPWSTR), ('desktop', wt.LPWSTR),
                ('title', wt.LPWSTR), ('x', wt.DWORD), ('y', wt.DWORD),
                ('x_size', wt.DWORD), ('y_size', wt.DWORD), ('x_chars', wt.DWORD),
                ('y_chars', wt.DWORD), ('fill', wt.DWORD), ('flags', wt.DWORD),
                ('show', wt.WORD), ('reserved_size', wt.WORD), ('reserved_bytes', wt.LPBYTE),
                ('stdin', wt.HANDLE), ('stdout', wt.HANDLE), ('stderr', wt.HANDLE)]


class ProcessInfo(ctypes.Structure):
    _fields_ = [('process', wt.HANDLE), ('thread', wt.HANDLE),
                ('pid', wt.DWORD), ('thread_id', wt.DWORD)]


def windows_api():
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    security = ctypes.WinDLL('advapi32', use_last_error=True)
    kernel.GetCurrentProcess.restype = wt.HANDLE
    kernel.CloseHandle.argtypes = [wt.HANDLE]
    kernel.LocalFree.argtypes = [wt.LPVOID]
    kernel.LocalFree.restype = wt.LPVOID
    kernel.GetStdHandle.argtypes = [wt.DWORD]
    kernel.GetStdHandle.restype = wt.HANDLE
    kernel.WaitForSingleObject.argtypes = [wt.HANDLE, wt.DWORD]
    kernel.WaitForSingleObject.restype = wt.DWORD
    kernel.GetExitCodeProcess.argtypes = [wt.HANDLE, ctypes.POINTER(wt.DWORD)]
    security.OpenProcessToken.argtypes = [wt.HANDLE, wt.DWORD, ctypes.POINTER(wt.HANDLE)]
    security.GetTokenInformation.argtypes = [wt.HANDLE, ctypes.c_int, wt.LPVOID, wt.DWORD, ctypes.POINTER(wt.DWORD)]
    security.GetSidSubAuthorityCount.argtypes = [wt.LPVOID]
    security.GetSidSubAuthorityCount.restype = ctypes.POINTER(wt.BYTE)
    security.GetSidSubAuthority.argtypes = [wt.LPVOID, wt.DWORD]
    security.GetSidSubAuthority.restype = ctypes.POINTER(wt.DWORD)
    security.CreateRestrictedToken.argtypes = [wt.HANDLE, wt.DWORD, wt.DWORD, wt.LPVOID,
        wt.DWORD, wt.LPVOID, wt.DWORD, wt.LPVOID, ctypes.POINTER(wt.HANDLE)]
    security.ConvertStringSidToSidW.argtypes = [wt.LPCWSTR, ctypes.POINTER(wt.LPVOID)]
    security.GetLengthSid.argtypes = [wt.LPVOID]
    security.GetLengthSid.restype = wt.DWORD
    security.SetTokenInformation.argtypes = [wt.HANDLE, ctypes.c_int, wt.LPVOID, wt.DWORD]
    security.CreateProcessAsUserW.argtypes = [wt.HANDLE, wt.LPCWSTR, wt.LPWSTR,
        wt.LPVOID, wt.LPVOID, wt.BOOL, wt.DWORD, wt.LPVOID, wt.LPCWSTR,
        ctypes.POINTER(StartupInfo), ctypes.POINTER(ProcessInfo)]
    return kernel, security


def checked(success):
    if not success:
        raise ctypes.WinError(ctypes.get_last_error())


def integrity_level() -> int:
    kernel, security = windows_api()
    token = wt.HANDLE()
    checked(security.OpenProcessToken(kernel.GetCurrentProcess(), 0x0008, ctypes.byref(token)))
    try:
        needed = wt.DWORD()
        security.GetTokenInformation(token, 25, None, 0, ctypes.byref(needed))
        if not needed.value:
            raise ctypes.WinError(ctypes.get_last_error())
        buffer = ctypes.create_string_buffer(needed.value)
        checked(security.GetTokenInformation(token, 25, buffer, needed.value, ctypes.byref(needed)))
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
    command = [sys.executable, str(Path(__file__).resolve()), '--verify', str(script.resolve()), *arguments]
    level = integrity_level()
    admin = bool(ctypes.windll.shell32.IsUserAnAdmin())
    print(f'Windows GUI launcher: source_integrity={level}, admin={admin}', flush=True)
    if level == 0x2000 and not admin:
        return subprocess.call(command)
    kernel, security = windows_api()
    source, restricted = wt.HANDLE(), wt.HANDLE()
    sid, admin_sid = wt.LPVOID(), wt.LPVOID()
    child = ProcessInfo()
    logs = tempfile.TemporaryDirectory(prefix='LearnGraph GUI launcher ', dir=os.environ.get('RUNNER_TEMP'))
    output = Path(logs.name) / 'child.log'
    try:
        # TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT.
        checked(security.OpenProcessToken(kernel.GetCurrentProcess(), 0x008B, ctypes.byref(source)))
        # Keep the logon SID required by the runner's window station.
        # Disable the administrators group and all privileges except traverse.
        checked(security.ConvertStringSidToSidW('S-1-5-32-544', ctypes.byref(admin_sid)))
        disabled = SidAndAttributes(admin_sid, 0)
        checked(security.CreateRestrictedToken(source, 0x0001, 1, ctypes.byref(disabled),
            0, None, 0, None, ctypes.byref(restricted)))
        checked(security.ConvertStringSidToSidW('S-1-16-8192', ctypes.byref(sid)))
        label = SidAndAttributes(sid, 0x20)  # SE_GROUP_INTEGRITY
        checked(security.SetTokenInformation(restricted, 25, ctypes.byref(label),
            ctypes.sizeof(label) + security.GetLengthSid(sid)))
        startup = StartupInfo()
        startup.cb = ctypes.sizeof(startup)
        # Captured high-integrity stdio handles aren't a reliable child console.
        # Initialize Python without inherited handles and forward an owned log.
        command[2:2] = ['--stdio-log', str(output)]
        line = ctypes.create_unicode_buffer(subprocess.list2cmdline(command))
        checked(security.CreateProcessAsUserW(restricted, sys.executable, line, None, None,
            False, 0x08000000, None, os.getcwd(), ctypes.byref(startup), ctypes.byref(child)))
        checked(kernel.WaitForSingleObject(child.process, 0xFFFFFFFF) == 0)
        code = wt.DWORD()
        checked(kernel.GetExitCodeProcess(child.process, ctypes.byref(code)))
        if output.is_file():
            print(output.read_text(encoding='utf-8'), end='', flush=True)
        else:
            print(f'Ordinary-user Python exited before log initialization: {code.value}', file=sys.stderr)
        return code.value
    finally:
        for handle in (child.thread, child.process, restricted, source):
            if handle:
                kernel.CloseHandle(handle)
        if sid:
            kernel.LocalFree(sid)
        if admin_sid:
            kernel.LocalFree(admin_sid)
        logs.cleanup()


if __name__ == '__main__':
    if sys.argv[1:2] == ['--stdio-log']:
        sys.stdout = sys.stderr = open(sys.argv[2], 'w', encoding='utf-8', buffering=1)
        sys.argv[1:3] = []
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
