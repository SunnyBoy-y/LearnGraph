"""Launch the packaged Flutter runner with a fresh profile and wait for WebKit."""
import os
from pathlib import Path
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


def smoke(app: Path) -> None:
    executable = app.resolve() / 'Contents/MacOS/LearnGraph'
    with tempfile.TemporaryDirectory(prefix='LearnGraph macOS ') as home:
        log = Path(home) / 'Library/Application Support/LearnGraphDesktop/startup.log'
        with subprocess.Popen([executable], cwd=home, env=dict(os.environ, HOME=home)) as process:
            try:
                wait_for_workspace(process, log)
            finally:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()


if __name__ == '__main__':
    smoke(Path(sys.argv[1]))
