"""Exercise smoke cleanup with real, disposable POSIX process groups."""
import importlib.util
import itertools
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location('macos_smoke', Path(__file__).resolve().parents[1] / 'smoke_macos.py')
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)

WRITER = '''import os, signal, sys, time
from pathlib import Path
root = Path(sys.argv[1])
signal.signal(signal.SIGTERM, signal.SIG_IGN)
(root / 'child.pid').write_text(str(os.getpid()))
while True:
    (root / 'heartbeat').write_text(str(time.monotonic()))
    time.sleep(.005)
'''
PARENT = f'''import subprocess, sys, time
subprocess.Popen([sys.executable, '-c', {WRITER!r}, sys.argv[1]])
time.sleep(60)
'''


class LaunchTests(unittest.TestCase):
    def test_failed_startup_still_cleans_its_owned_session(self):
        process = MagicMock()
        with patch.object(smoke.subprocess, 'Popen') as launch, \
             patch.object(smoke, 'wait_for_workspace', side_effect=RuntimeError('startup failure')), \
             patch.object(smoke, 'stop_process_group') as stop:
            launch.return_value.__enter__.return_value = process
            with self.assertRaisesRegex(RuntimeError, 'startup failure'):
                smoke.smoke(Path('test-app'))
            self.assertTrue(launch.call_args.kwargs['start_new_session'])
            stop.assert_called_once_with(process)


class DeniedGroupTests(unittest.TestCase):
    def setUp(self):
        self.process = MagicMock(pid=812345)
        self.enterContext(patch.object(smoke.signal, 'SIGKILL', 9, create=True))
        self.enterContext(patch.object(smoke.os, 'getpgrp', return_value=123, create=True))
        self.enterContext(patch.object(smoke.os, 'getpgid', return_value=self.process.pid, create=True))
        self.enterContext(patch.object(smoke.os, 'killpg', side_effect=PermissionError('denied'), create=True))
        self.snapshot = self.enterContext(patch.object(smoke.subprocess, 'check_output'))
        self.enterContext(patch.object(smoke.time, 'sleep'))
        self.enterContext(patch.object(smoke.time, 'monotonic', side_effect=itertools.count()))

    def test_darwin_zombie_only_group_is_stopped(self):
        self.snapshot.return_value = '123 S\n812345 Z+\n812345 Z\n'
        smoke.stop_process_group(self.process, timeout=0)
        self.snapshot.assert_called_with(['/bin/ps', '-axo', 'pgid=,stat='], text=True, timeout=2)
        self.process.wait.assert_called_once_with(timeout=2)

    def test_denied_live_group_still_fails(self):
        self.snapshot.return_value = '812345 S\n812345 Z\n'
        with self.assertRaisesRegex(RuntimeError, 'process group did not exit'):
            smoke.stop_process_group(self.process, timeout=0)
        self.process.wait.assert_not_called()

    def test_denied_group_waits_for_live_descendant_to_exit(self):
        self.snapshot.side_effect = ['812345 S\n', '812345 Z\n']
        smoke.stop_process_group(self.process, timeout=0)
        self.assertEqual(self.snapshot.call_count, 2)
        self.process.wait.assert_called_once_with(timeout=2)

    def test_failed_membership_check_is_not_treated_as_exit(self):
        self.snapshot.side_effect = subprocess.CalledProcessError(1, '/bin/ps')
        with self.assertRaises(subprocess.CalledProcessError):
            smoke.stop_process_group(self.process, timeout=0)
        self.process.wait.assert_not_called()


@unittest.skipUnless(hasattr(os, 'killpg'), 'POSIX process groups')
class ProcessGroupTests(unittest.TestCase):
    def stop_writer_tree(self, *, reap_parent_first):
        with tempfile.TemporaryDirectory(prefix='LearnGraph smoke tree ') as folder:
            root = Path(folder)
            process = subprocess.Popen([sys.executable, '-c', PARENT, str(root)], start_new_session=True,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            stopped = False
            try:
                deadline = time.monotonic() + 5
                while not (root / 'child.pid').is_file():
                    self.assertIsNone(process.poll())
                    self.assertLess(time.monotonic(), deadline, 'Writer did not start')
                    time.sleep(.01)
                child = int((root / 'child.pid').read_text())
                self.assertEqual(os.getpgid(child), process.pid)
                if reap_parent_first:
                    process.terminate()
                    process.wait(timeout=2)
                    os.kill(child, 0)  # The writer outlived its parent.
                smoke.stop_process_group(process, timeout=.15)
                stopped = True
                self.assertIsNotNone(process.poll())
                with self.assertRaises(ProcessLookupError):
                    os.kill(child, 0)
            finally:
                if not stopped:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    process.wait(timeout=2)
                    deadline = time.monotonic() + 3
                    while time.monotonic() < deadline:
                        try:
                            os.killpg(process.pid, 0)
                        except ProcessLookupError:
                            break
                        time.sleep(.02)
        self.assertFalse(root.exists(), 'The isolated profile must be removable')

    def test_termination_stops_descendants_that_ignore_sigterm(self):
        self.stop_writer_tree(reap_parent_first=False)

    def test_cleanup_still_stops_children_after_parent_is_reaped(self):
        self.stop_writer_tree(reap_parent_first=True)

    def test_shared_process_group_is_never_signalled(self):
        process = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
        try:
            with self.assertRaisesRegex(RuntimeError, 'own process group'):
                smoke.stop_process_group(process, timeout=.1)
            self.assertIsNone(process.poll())
        finally:
            process.terminate()
            process.wait(timeout=2)


if __name__ == '__main__':
    unittest.main()
