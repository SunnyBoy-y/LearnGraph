"""Detached native updater, run with an isolated copy of bundled CPython."""
from contextlib import closing, contextmanager
from pathlib import Path
import hashlib
import os
import re
import shutil
import sqlite3
import stat
import signal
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
        seen = set()
        expanded = 0
        for entry in archive.infolist():
            relative = relative_name(entry)
            key = relative.as_posix().casefold()
            expanded += entry.file_size
            if key in seen or stat.S_ISLNK(entry.external_attr >> 16) or expanded > 4 * 1024**3:
                raise ValueError('Invalid bundle entries')
            seen.add(key)
            if relative.parts[0] in PORTABLE_FILES and not portable:
                continue
            if relative.parts[0] not in PROGRAM_FILES | PORTABLE_FILES:
                raise ValueError('Unrecognized program file')
            destination = stage / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(entry) as source, destination.open('xb') as target:
                shutil.copyfileobj(source, target)
    for name in ['learngraph.exe', 'desktop-host/python/python.exe', 'desktop-host/ui/index.html',
                 'desktop-host/desktop_host.py']:
        if not (stage / name).is_file():
            raise ValueError('Incomplete bundle')
    if (stage / 'learngraph.portable').is_file() != portable:
        raise ValueError('Wrong package')
    if (stage / 'desktop-host/VERSION').read_text().strip().lstrip('vV') != version.lstrip('vV'):
        raise ValueError('Wrong version')
    if (stage / 'flutter_windows.dll').is_file() and not (stage / 'data/app.so').is_file():
        raise ValueError('Missing Flutter application')


def _run(*args):
    return subprocess.run([str(arg) for arg in args], check=True, capture_output=True)


def verify_macos(app, current, version):
    import plistlib
    with (app / 'Contents/Info.plist').open('rb') as stream:
        info = plistlib.load(stream)
    if info.get('CFBundleIdentifier') != 'com.learngraph.desktop':
        raise ValueError('Wrong application identity')
    host = app / 'Contents/Resources/desktop-host'
    if (host / 'VERSION').read_text().strip().lstrip('vV') != version.lstrip('vV'):
        raise ValueError('Wrong application version')
    for name in ('desktop_host.py', 'ui/index.html', 'python/bin/python3'):
        if not (host / name).is_file():
            raise ValueError('Incomplete application')
    _run('/usr/bin/codesign', '--verify', '--deep', '--strict', app)
    # Keep the Developer ID trust boundary across updates. Ad-hoc builds remain
    # usable for local/CI testing, authenticated by the release's full SHA-256.
    def team(bundle):
        result = _run('/usr/bin/codesign', '-d', '--verbose=4', bundle)
        match = re.search(rb'^TeamIdentifier=(.+)$', result.stderr, re.M)
        return match[1] if match and match[1] != b'not set' else None
    existing = team(current)
    if existing and team(app) != existing:
        raise ValueError('Application signing team changed')
    if existing:
        _run('/usr/sbin/spctl', '--assess', '--type', 'execute', app)


def stage_macos(package, stage, current, version):
    mount = package.parent / 'mounted'
    mount.mkdir()
    try:
        _run('/usr/bin/hdiutil', 'attach', '-nobrowse', '-readonly', '-mountpoint', mount, package)
        source = mount / 'LearnGraph.app'
        verify_macos(source, current, version)
        _run('/usr/bin/ditto', source, stage)
        verify_macos(stage, current, version)
    finally:
        # An unsuccessful attach can still have mounted the image. Always try
        # detaching our private mount point; never use a shared /Volumes name.
        subprocess.run(['/usr/bin/hdiutil', 'detach', str(mount)], capture_output=True)
        try:
            mount.rmdir()
        except OSError:
            pass


def layout_published(profile):
    path = profile / 'learngraph.db'
    root = profile / 'learngraph.db.shards'
    if not path.is_file():
        return (root / 'original.db').exists()
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        return bool(db.execute("SELECT 1 FROM sqlite_master WHERE name='_lg_layout'").fetchone())


@contextmanager
def update_lock(root):
    """Use NSIS's mutex for installed Windows updates, including ZIP updates."""
    if sys.platform != 'win32':
        yield
        return
    import ctypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateMutexW.restype = ctypes.c_void_p
    identity = ('LearnGraphDesktop-Setup' if root.name == 'program' else
                'LearnGraphPortable-' + hashlib.sha256(str(root).casefold().encode()).hexdigest()[:32])
    handle = kernel.CreateMutexW(None, False, 'Local\\' + identity)
    if not handle:
        raise OSError('Could not acquire update mutex')
    try:
        if ctypes.get_last_error() == 183:
            raise RuntimeError('Another installer or updater is already running')
        yield
    finally:
        kernel.CloseHandle(ctypes.c_void_p(handle))


@contextmanager
def native_progress(job):
    """Keep an OS-native progress window visible after the main app exits."""
    mac = sys.platform == 'darwin'
    helper = job / ('LearnGraphProgress' if mac else 'update-progress.exe')
    process = None
    done = job / 'progress.done'
    if helper.is_file():
        try:
            done.unlink(missing_ok=True)
            args = [helper, '--progress', str(os.getpid()), str(done)] if mac else [helper, str(os.getpid()), str(done)]
            options = {} if mac else {'creationflags': subprocess.CREATE_NO_WINDOW}
            process = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL, **options)
        except OSError:
            pass
    try:
        yield
    finally:
        if process is not None:
            try:
                done.touch()
                process.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=5)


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
        process = launch(root)
        return process, moved
    except Exception:
        restore(moved)
        raise


def restore(moved):
    for source, destination in reversed(moved):
        source.rename(destination)


def launch(root):
    if root.suffix == '.app':
        return subprocess.Popen(['/usr/bin/open', '-W', '-n', str(root)])
    return subprocess.Popen([root / 'learngraph.exe'], cwd=root)


def wait_for_exit(pid):
    if sys.platform == 'darwin':
        for _ in range(600):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return
            time.sleep(.1)
        raise TimeoutError('Application did not exit')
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


def wait_for_profile(profile):
    lock = profile / 'desktop.lock'
    if not lock.exists():
        return
    for _ in range(300):
        try:
            with lock.open('r+b') as stream:
                if os.name == 'nt':
                    import msvcrt
                    msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                    msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except OSError:
            time.sleep(.1)
    raise TimeoutError('The workspace is still open in another process')


def main():
    root, profile, package = map(Path, sys.argv[1:4])
    digest, version, parent, host = sys.argv[4:]
    job = package.parent
    portable = profile == root / 'LearnGraphData'
    wait_for_exit(int(parent))
    wait_for_exit(int(host))
    wait_for_profile(profile)
    with package.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
            raise ValueError('Invalid package digest')
    # Only the backend can safely migrate a catalogue and its payload stores.
    # A stale single-file job must never overwrite a live generation.
    if (job / 'before.db').exists():
        raise RuntimeError('An older update transaction needs recovery')
    was_sharded = layout_published(profile)
    previous_version = (root / ('Contents/Resources/desktop-host/VERSION' if package.suffix == '.dmg' else 'desktop-host/VERSION')).read_text().strip().lstrip('vV')
    log = profile / 'startup.log'
    before = log.stat().st_size if log.exists() else 0
    if package.suffix == '.exe':
        # NSIS also supports manual installation. Keep our own rollback copy
        # until the updated workspace is ready, even if its wizard succeeds.
        previous = job / 'previous'
        previous.mkdir()
        shutil.copytree(root, previous / 'program', symlinks=True)
        try:
            # NSIS consumes /D= through the end of the command line and does
            # not accept quoting the whole /D argument. No shell is involved.
            command = subprocess.list2cmdline([str(package), '/UPDATE']) + ' /D=' + str(root.parent)
            subprocess.run(command, executable=str(package), check=True)
            process = launch(root)
        except Exception:
            if root.exists():
                root.rename(job / 'failed-program')
            (previous / 'program').rename(root)
            update_registry(root, previous_version)
            launch(root)
            raise
        moved = [(previous / 'program', root), (root, job / 'failed-program')]
    mac = package.suffix == '.dmg'
    if mac:
        stage = job / 'staged.app'
        verify_macos(stage, root, version)
    elif package.suffix != '.exe':
        stage = job / 'staged'
        verify_stage(package, stage, version, portable, root)
    if mac:
        previous = job / 'previous.app'
        moved = []
        try:
            root.rename(previous)
            moved.append((previous, root))
            stage.rename(root)
            moved.append((root, stage))
            process = launch(root)
        except Exception:
            restore(moved)
            raise
    elif package.suffix != '.exe':
        process, moved = switch(root, stage, job / 'previous', portable)
    try:
        progress = profile / 'learngraph.db.shards' / 'progress'
        last = 0
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline:
            if log_has_started(log, before):
                if not portable and not mac:
                    update_registry(root, version)
                (job / 'completed').touch()
                package.unlink(missing_ok=True)
                shutil.rmtree(job / ('previous.app' if mac else 'previous'), ignore_errors=True)
                return
            if process.poll() is not None:
                raise RuntimeError('Updated application failed to start')
            if progress.is_file() and (stamp := progress.stat().st_mtime_ns) > last:
                last = stamp
                deadline = time.monotonic() + 300
            time.sleep(.5)
        raise TimeoutError('Updated application did not become ready')
    except Exception:
        stop_application(root, process)
        wait_for_profile(profile)
        if not was_sharded and layout_published(profile):
            # The new generation may already have accepted writes. Launching a
            # legacy binary or restoring an old snapshot would fork the profile.
            raise RuntimeError('Database upgraded; restart the new application to recover')
        restore(moved)
        if package.suffix == '.exe':
            update_registry(root, previous_version)
        launch(root)
        raise


def verify_stage(package, stage, version, portable, root):
    if portable != (root / 'learngraph.portable').is_file():
        raise ValueError('Profile changed')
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
    if (stage / 'desktop-host/VERSION').read_text().strip().lstrip('vV') != version.lstrip('vV'):
        raise ValueError('Wrong staged version')
    for binary in ('learngraph.exe', 'desktop-host/python/python.exe'):
        if pe_machine(stage / binary) != pe_machine(root / binary):
            raise ValueError('Update architecture differs from installed application')


def pe_machine(path):
    with path.open('rb') as stream:
        if stream.read(2) != b'MZ':
            raise ValueError('Not a Windows executable')
        stream.seek(0x3c)
        offset = int.from_bytes(stream.read(4), 'little')
        stream.seek(offset)
        if stream.read(4) != b'PE\0\0':
            raise ValueError('Invalid PE header')
        machine = int.from_bytes(stream.read(2), 'little')
        if machine not in (0x14c, 0x8664, 0xaa64):
            raise ValueError('Unsupported executable architecture')
        return machine


def stop_application(root, process):
    if root.suffix == '.app':
        # proc_pidpath avoids pgrep patterns, Apple Events permission prompts,
        # and terminating unrelated applications with a similar process name.
        import ctypes
        library = ctypes.CDLL('/usr/lib/libproc.dylib')
        def owned():
            result = []
            for raw in _run('/bin/ps', '-axo', 'pid=').stdout.split():
                pid = int(raw)
                buffer = ctypes.create_string_buffer(4096)
                if library.proc_pidpath(pid, buffer, len(buffer)) > 0:
                    executable = Path(os.fsdecode(buffer.value))
                    if executable.is_relative_to(root):
                        result.append(pid)
            return result
        for termination in (signal.SIGTERM, signal.SIGKILL):
            for pid in owned():
                try:
                    os.kill(pid, termination)
                except ProcessLookupError:
                    pass
            for _ in range(100):
                if not owned():
                    return
                time.sleep(.1)
        raise RuntimeError('Could not stop the updated application for rollback')
    elif process.poll() is None:
        subprocess.run(['taskkill.exe', '/PID', str(process.pid), '/T', '/F'], capture_output=True)
        process.wait(timeout=30)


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
        with native_progress(Path(sys.argv[3]).parent):
            if Path(sys.argv[3]).suffix == '.exe':
                main()
            else:
                with update_lock(Path(sys.argv[1])):
                    main()
    except Exception:
        import traceback
        folder = Path(sys.argv[3]).parent
        (folder / 'error.log').write_text(traceback.format_exc(), encoding='utf8')
        message = f'更新未完成，程序备份及用户数据已保留。错误详情：{folder / "error.log"}'
        if sys.platform == 'darwin':
            script = 'on run argv\ndisplay alert "LearnGraph 更新未完成" message (item 1 of argv) as critical\nend run'
            subprocess.run(['/usr/bin/osascript', '-e', script, message], capture_output=True)
        else:
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, message, 'LearnGraph', 16)
        sys.exit(1)
