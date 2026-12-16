"""Exercise the same framed worker program as Docker, with a local pipe on Linux."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid

import pytest

from sandboxd.runtime.resident import PROGRAM, ResidentRunner

pytestmark = pytest.mark.skipif(os.name != 'posix', reason='Linux runner process groups')


@pytest.fixture
def runner():
    process = subprocess.Popen([sys.executable, '-I', '-u', '-c', PROGRAM], stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, bufsize=0)

    class Pipe:
        def sendall(self, message):
            process.stdin.write(message)

        def close(self):
            process.stdin.close()

    def read(_):
        line = process.stdout.readline()
        return (1, line) if line else None

    worker = ResidentRunner(Pipe(), read)
    try:
        yield worker
    finally:
        worker.close()
        process.wait(timeout=5)
        process.stdout.close()
        assert process.returncode == 0


def launch(worker, root, code, timeout=5):
    key = 'ex_' + uuid.uuid4().hex
    spec = dict(id=key, argv=[sys.executable, '-c', code], cwd=str(root), timeout=timeout, limit=4096)
    worker.call('start', spec=spec)
    return spec


def test_events_cancellation_timeout_and_replay(runner, tmp_path):
    slow = launch(runner, tmp_path, 'import time; time.sleep(10)')
    timed = launch(runner, tmp_path, 'import time; time.sleep(10)', .25)
    once = launch(runner, tmp_path, "from pathlib import Path; Path('mark').open('a').write('x'); print('done')")
    runner.call('start', spec=once)
    runner.call('cancel', id=slow['id'])
    for spec, status in [(slow, 'cancelled'), (timed, 'timeout'), (once, 'succeeded')]:
        key = spec['id']
        runner.wait(key, 4)
        assert runner.events[key].is_set()
        assert runner.call('read', id=key)['status'] == status
        runner.call('forget', id=key, retain=True)
        runner.forget(key)
    runner.call('start', spec=once)
    runner.wait(once['id'], 4)
    assert runner.call('read', id=once['id']) is None
    assert (tmp_path / 'mark').read_text() == 'x'


def test_worker_disconnect_preserves_watchdog_result(runner, tmp_path):
    spec = launch(runner, tmp_path, "import time; time.sleep(.3); print('restored')")
    runner.close()
    result = Path('/tmp/learngraph-exec-' + spec['id']) / 'result.json'
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if result.exists() and json.loads(result.read_text()).get('status') == 'succeeded':
            break
        time.sleep(.05)
    assert json.loads(result.read_text())['stdout'].strip() == 'restored'
    result.unlink()
    result.parent.rmdir()
