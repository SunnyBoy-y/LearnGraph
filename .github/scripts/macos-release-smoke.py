"""Launch a release app through Launch Services, with bounded runner cleanup."""
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time


def app_processes(executable):
    listing = subprocess.run(
        ['ps', '-ax', '-o', 'pid=,command='], capture_output=True, text=True, timeout=10,
    )
    found = []
    for row in listing.stdout.splitlines():
        fields = row.strip().split(None, 1)
        if len(fields) == 2 and (fields[1] == str(executable) or fields[1].startswith(str(executable) + ' ')):
            found.append(int(fields[0]))
    return found


def smoke(app):
    app = app.resolve()
    executable = app / 'Contents/MacOS/LearnGraph'
    if not executable.is_file():
        raise RuntimeError('Built application executable is missing')
    diagnostics = Path('desktop/build/release/diagnostics').resolve()
    diagnostics.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='LearnGraph-release-smoke-') as home:
        log = Path(home) / 'Library/Application Support/LearnGraphDesktop/startup.log'
        console = diagnostics / 'app-console.log'
        command = ['/usr/bin/open', '-n', '-W', '--env', 'HOME=' + home,
                   '--stdout', str(console), '--stderr', str(console), str(app)]
        # No pipes are inherited by WebKit/Python descendants; timeout cleanup
        # cannot wait forever for an orphaned process to close an output pipe.
        process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 250
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    raise RuntimeError('Launch Services exited before the workspace was ready: ' + str(process.returncode))
                if log.is_file():
                    events = [line for line in log.read_text(errors='replace').splitlines()
                              if line.startswith('[boot] ')]
                    if any('failed:' in line or 'backend exited:' in line for line in events):
                        raise RuntimeError('\n'.join(events))
                    required = ('WKWebView ready', 'backend ready', 'workspace visible')
                    if all(any(line.endswith('  ' + stage) for line in events) for stage in required):
                        print('\n'.join(events), flush=True)
                        print('PASS: tagged Intel app started through Launch Services and rendered its workspace', flush=True)
                        return
                time.sleep(0.5)
            raise TimeoutError('Intel workspace did not become visible within 250 seconds')
        finally:
            if log.is_file():
                (diagnostics / 'startup.log').write_bytes(log.read_bytes())
                print(log.read_text(errors='replace'), flush=True)
            if console.is_file():
                print(console.read_text(errors='replace')[-10000:], flush=True)
            for pid in app_processes(executable):
                try:
                    os.kill(pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                for pid in app_processes(executable):
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                process.kill()
                process.wait(timeout=10)


if __name__ == '__main__':
    smoke(Path(sys.argv[1]))
