"""Detached Windows installer. Runs with an isolated copy of bundled CPython."""
from contextlib import closing
from pathlib import Path
import hashlib
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
import zipfile


PORTABLE_FILES = {'learngraph.portable', 'Start-LearnGraph.bat', 'Uninstall.exe'}
PROGRAM_FILES = {'data', 'desktop-host', 'licenses', 'learngraph.exe', 'flutter_windows.dll',
                 'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'LICENSE',
                 'THIRD_PARTY_NOTICES.md', 'native_assets.json'}


def relative_name(entry):
    parts = entry.orig_filename.split('/')
    if (len(parts) < 2 or parts[0] != 'LearnGraph' or parts[1].lower() == 'learngraphdata'
            or any(not part or part.endswith((' ', '.')) or re.search(r'[\\:\x00-\x1f]', part)
                   or re.fullmatch(r'(con|aux|prn|nul|com\d|lpt\d)(\..*)?', part, re.I) for part in parts)):
        raise ValueError('Invalid bundle path')
    return Path(*parts[1:])


def extract(path, stage, version, portable):
    with zipfile.ZipFile(path) as archive:
        for entry in archive.infolist():
            relative = relative_name(entry)
            if relative.parts[0] in PORTABLE_FILES and not portable:
                continue
            if relative.parts[0] not in PROGRAM_FILES | PORTABLE_FILES:
                raise ValueError('Unrecognized program file')
            destination = stage / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(entry) as source, destination.open('xb') as target:
                shutil.copyfileobj(source, target)
    for name in ['learngraph.exe', 'desktop-host/python/python.exe', 'desktop-host/ui/index.html',
                 'desktop-host/desktop_host.py', 'data/app.so']:
        if not (stage / name).is_file():
            raise ValueError('Incomplete bundle')
    if (stage / 'learngraph.portable').is_file() != portable:
        raise ValueError('Wrong package')
    if (stage / 'desktop-host/VERSION').read_text().strip().lstrip('vV') != version.lstrip('vV'):
        raise ValueError('Wrong version')


def backup(profile, job):
    database = profile / 'learngraph.db'
    if database.exists():
        with closing(sqlite3.connect(database)) as src, closing(sqlite3.connect(job / 'before.db')) as dst:
            src.backup(dst)
            if dst.execute('PRAGMA quick_check').fetchone() != ('ok',):
                raise ValueError('Invalid backup')


def switch(root, stage, previous, portable):
    # Portable profiles live directly beside the EXE. Move only owned entries.
    previous.mkdir()
    moved = []
    try:
        if portable:
            for name in sorted(PROGRAM_FILES | PORTABLE_FILES):
                source = root / name
                if source.exists():
                    source.rename(previous / name)
                    moved.append((previous / name, source))
            for source in list(stage.iterdir()):
                source.rename(root / source.name)
                moved.append((root / source.name, source))
        else:
            root.rename(previous / 'program')
            moved.append((previous / 'program', root))
            stage.rename(root)
            moved.append((root, stage))
        process = subprocess.Popen([root / 'learngraph.exe'], cwd=root)
        return process, moved
    except Exception:
        restore(moved)
        raise


def restore(moved):
    for source, destination in reversed(moved):
        source.rename(destination)


def wait_for_exit(pid):
    import ctypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.restype = ctypes.c_void_p
    handle = kernel.OpenProcess(0x100000, False, pid)
    if handle:
        try:
            if kernel.WaitForSingleObject(ctypes.c_void_p(handle), 60000) != 0:
                raise TimeoutError('Close LearnGraph and retry')
        finally:
            kernel.CloseHandle(ctypes.c_void_p(handle))
    elif ctypes.get_last_error() != 87:
        raise OSError('Unable to wait for application')


def log_has_started(log, before):
    if not log.is_file():
        return False
    with log.open('rb') as stream:
        stream.seek(before if log.stat().st_size >= before else 0)
        return b'workspace visible' in stream.read()


def main():
    root, profile, package = map(Path, sys.argv[1:4])
    digest, version, parent, host = sys.argv[4:]
    job = package.parent
    portable = profile == root / 'LearnGraphData'
    wait_for_exit(int(parent))
    wait_for_exit(int(host))
    with package.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
            raise ValueError('Invalid package digest')
    backup(profile, job)
    if package.suffix == '.exe':
        os.startfile(package)
        return
    if portable != (root / 'learngraph.portable').is_file():
        raise ValueError('Profile changed')
    stage = job / 'staged'
    # Check staged bytes again at handoff, before moving any program files.
    with zipfile.ZipFile(package) as archive:
        expected = set()
        for entry in archive.infolist():
            relative = relative_name(entry)
            if not portable and relative.parts[0] in PORTABLE_FILES:
                continue
            target = stage / relative
            if target.resolve() != target:
                raise ValueError('Redirected staged file')
            with archive.open(entry) as original, target.open('rb') as staged:
                if hashlib.file_digest(original, 'sha256').digest() != hashlib.file_digest(staged, 'sha256').digest():
                    raise ValueError('Staged file changed')
            expected.add(relative)
        if expected != {p.relative_to(stage) for p in stage.rglob('*') if p.is_file()}:
            raise ValueError('Unexpected staged files')
    log = profile / 'startup.log'
    before = log.stat().st_size if log.exists() else 0
    process, moved = switch(root, stage, job / 'previous', portable)
    for _ in range(500):
        if process.poll() is not None and not log_has_started(log, before):
            restore(moved)
            subprocess.Popen([root / 'learngraph.exe'], cwd=root)
            raise RuntimeError('Startup failed, restored previous program')
        if log_has_started(log, before):
            if not portable:
                update_registry(root, version)
            (job / 'completed').touch()
            package.unlink(missing_ok=True)
            shutil.rmtree(job / 'previous', ignore_errors=True)
            return
        time.sleep(.5)
    raise TimeoutError('Check startup.log before restoring previous program')


def update_registry(root, version):
    import winreg
    key = r'Software\Microsoft\Windows\CurrentVersion\Uninstall\LearnGraphDesktop'
    for view in (winreg.KEY_WOW64_32KEY, winreg.KEY_WOW64_64KEY):
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key, 0, winreg.KEY_READ | winreg.KEY_WRITE | view) as reg:
                if Path(winreg.QueryValueEx(reg, 'InstallLocation')[0]) == root.parent:
                    winreg.SetValueEx(reg, 'DisplayVersion', 0, winreg.REG_SZ, version)
        except FileNotFoundError:
            continue


if __name__ == '__main__':
    try:
        main()
    except Exception:
        import traceback
        import ctypes
        folder = Path(sys.argv[3]).parent
        (folder / 'error.log').write_text(traceback.format_exc(), encoding='utf8')
        ctypes.windll.user32.MessageBoxW(None, f'更新未完成，请查看 {folder}', 'LearnGraph', 16)
