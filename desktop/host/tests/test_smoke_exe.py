"""Exercise Windows profile cleanup with real file sharing locks."""
import importlib.util
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location('exe_smoke', Path(__file__).resolve().parents[1] / 'smoke_exe.py')
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


@unittest.skipUnless(os.name == 'nt', 'Windows file sharing locks')
class ReleaseProfileTests(unittest.TestCase):
    def test_cleanup_waits_until_the_owned_file_lock_is_released(self):
        with tempfile.TemporaryDirectory(prefix='LearnGraphRelease-') as folder:
            root = Path(folder)
            locked = root / 'WebView2' / 'journal.baj'
            locked.parent.mkdir()
            ready, release = threading.Event(), threading.Event()

            def writer():
                with locked.open('wb') as handle:
                    handle.write(b'WebView2 fixture')
                    handle.flush()
                    ready.set()
                    release.wait(5)

            worker = threading.Thread(target=writer)
            worker.start()
            original = smoke.shutil.rmtree
            attempts = []

            def remove(path):
                attempts.append(path)
                try:
                    return original(path)
                except PermissionError:
                    release.set()
                    raise

            try:
                self.assertTrue(ready.wait(3))
                with patch.object(smoke.shutil, 'rmtree', side_effect=remove):
                    smoke.remove_release_profile(root, timeout=2)
                self.assertFalse(root.exists())
                self.assertGreaterEqual(len(attempts), 2)
            finally:
                release.set()
                worker.join(timeout=3)
                self.assertFalse(worker.is_alive())

    def test_a_permanent_lock_is_still_a_blocking_failure(self):
        with tempfile.TemporaryDirectory(prefix='LearnGraphRelease-') as folder:
            root = Path(folder)
            with (root / 'locked').open('wb'):
                started = time.monotonic()
                with self.assertRaises(PermissionError):
                    smoke.remove_release_profile(root, timeout=.15)
                self.assertLess(time.monotonic() - started, 2)
                self.assertTrue(root.exists())

    def test_cleanup_refuses_an_unowned_directory(self):
        with tempfile.TemporaryDirectory(prefix='unrelated-') as folder:
            root = Path(folder)
            with self.assertRaisesRegex(RuntimeError, 'owned release smoke profile'):
                smoke.remove_release_profile(root)
            self.assertTrue(root.is_dir())


if __name__ == '__main__':
    unittest.main()
