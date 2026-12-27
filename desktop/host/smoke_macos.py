"""Launch the packaged Flutter runner with a fresh profile and wait for WebKit."""
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time


def wait_for_workspace(process: subprocess.Popen, log: Path) -> None:
    deadline = time.monotonic() + 250  # Flutter allows four minutes for cold startup.
    required = ('WKWebView ready', 'backend ready', 'workspace visible')
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f'LearnGraph exited during startup ({process.returncode})')
        if log.is_file():
            events = [line for line in log.read_text(encoding='utf-8', errors='replace').splitlines()
                      if line.startswith('[boot] ')]
            if any('failed:' in line or 'backend exited:' in line for line in events):
                raise RuntimeError('\n'.join(events))
            if all(any(line.endswith('  ' + stage) for line in events) for stage in required):
                print('\n'.join(events))
                return
        time.sleep(0.5)
    details = log.read_text(encoding='utf-8', errors='replace') if log.is_file() else 'No startup log was created'
    raise TimeoutError('The macOS app did not finish loading the workspace\n' + details)


def stop_process_group(process: subprocess.Popen, timeout: float = 10) -> None:
    """Stop only the session created for this smoke, including its backend."""
    group = process.pid
    if group <= 1 or group == os.getpgrp():
        raise RuntimeError('Refusing to signal the smoke runner process group')
    try:
        if os.getpgid(process.pid) != group:
            raise RuntimeError('The smoke app must have its own process group')
    except ProcessLookupError:
        pass  # Its owned backend can outlive an already reaped app process.

    def running():
        process.poll()  # Reap the parent even while descendants are stopping.
        try:
            os.killpg(group, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            # Darwin can deny a group probe during process teardown. Verify
            # membership independently; zombies cannot write to the profile.
            snapshot = subprocess.check_output(['/bin/ps', '-axo', 'pgid=,stat='], text=True, timeout=2)
            return any(int(pgid) == group and not state.startswith('Z')
                       for pgid, state in (line.split() for line in snapshot.splitlines() if line.strip()))
        return True

    denied = None
    for stop_signal, grace in ((signal.SIGTERM, timeout), (signal.SIGKILL, 3)):
        try:
            os.killpg(group, stop_signal)
        except ProcessLookupError:
            process.wait(timeout=2)
            return
        except PermissionError as error:
            denied = error  # Success still requires proving no live members remain.
        deadline = time.monotonic() + grace
        while running() and time.monotonic() < deadline:
            time.sleep(0.05)
        if not running():
            process.wait(timeout=2)
            return
    raise RuntimeError('The isolated macOS app process group did not exit') from denied


def smoke(app: Path) -> None:
    executable = app.resolve() / 'Contents/MacOS/LearnGraph'
    with tempfile.TemporaryDirectory(prefix='LearnGraph macOS ') as home:
        log = Path(home) / 'Library/Application Support/LearnGraphDesktop/startup.log'
        with subprocess.Popen([executable], cwd=home, env=dict(os.environ, HOME=home),
                              start_new_session=True) as process:
            try:
                wait_for_workspace(process, log)
            finally:
                stop_process_group(process)


if __name__ == '__main__':
    smoke(Path(sys.argv[1]))
