"""Validate the packaged UI in the runner's normal macOS login session."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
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
    home = Path.home()
    log = home / 'Library/Application Support/LearnGraphDesktop/startup.log'
    if log.exists():
        raise RuntimeError('Expected a clean GitHub runner profile')
    console = diagnostics / 'app-console.log'
    done = threading.Event()

    def read_tail(path):
        if not path.is_file():
            return ''
        with path.open('rb') as stream:
            stream.seek(max(0, path.stat().st_size - 128_000))
            return stream.read().decode('utf-8', errors='replace')

    def persist():
        text = read_tail(log)
        (diagnostics / 'startup.log').write_text(text)
        (diagnostics / 'console-tail.log').write_text(read_tail(console))
        return text

    def watchdog():
        if not done.wait(230):
            print('FAIL: independent 230-second UI watchdog expired', flush=True)
            try:
                print(persist(), flush=True)
            finally:
                os._exit(124)

    threading.Thread(target=watchdog, daemon=True).start()
    print('Launching in normal macOS login session: ' + str(home), flush=True)
    try:
        with console.open('wb') as output:
            process = subprocess.Popen(
                ['/usr/bin/open', '-n', '-F', '--stdout', str(console),
                 '--stderr', str(console), '-a', str(app)],
                stdin=subprocess.DEVNULL, stdout=output, stderr=output,
                start_new_session=True, close_fds=True,
            )
            code = process.wait(timeout=20)
            if code:
                raise RuntimeError('Launch Services failed: ' + read_tail(console))
            previous = ''
            deadline = time.monotonic() + 180
            while time.monotonic() < deadline:
                text = persist()
                events = [line for line in text.splitlines() if line.startswith('[boot] ')]
                latest = '\n'.join(events)
                if latest != previous:
                    print(latest, flush=True)
                    previous = latest
                if any('failed:' in line or 'backend exited:' in line for line in events):
                    raise RuntimeError('Application reported startup failure')
                required = ('WKWebView ready', 'backend ready', 'workspace visible')
                if all(any(line.endswith('  ' + stage) for line in events) for stage in required):
                    version = (app / 'Contents/Resources/desktop-host/VERSION').read_text().strip()
                    assert version == 'v0.8.5', version
                    receipt = dict(result='passed', version=version, architecture=os.uname().machine,
                                   source_revision='4c81fac449ca74d8d0e5dfb145374b9a1fd894cd',
                                   checks=list(required), launch='Launch Services, normal login HOME')
                    (diagnostics / 'validation.json').write_text(json.dumps(receipt, indent=2))
                    print('PASS: Intel v0.8.5 workspace is visible', flush=True)
                    return
                time.sleep(2)
            raise TimeoutError('Intel workspace did not become visible within 180 seconds')
    finally:
        try:
            print(persist(), flush=True)
            print(read_tail(console)[-8000:], flush=True)
            for pid in app_processes(executable):
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        finally:
            done.set()


if __name__ == '__main__':
    smoke(Path(sys.argv[1]))
