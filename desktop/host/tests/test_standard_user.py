"""Verify the real Windows launch token, arguments and propagated failures."""
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest


LAUNCHER = Path(__file__).resolve().parents[1] / 'standard_user.py'
PROBE = Path(__file__).resolve().parent / 'fixtures' / 'standard user probe.py'


@unittest.skipUnless(os.name == 'nt', 'Windows process tokens')
class StandardUserTests(unittest.TestCase):
    def test_native_child_has_medium_integrity_and_preserves_unicode_arguments(self):
        env = dict(os.environ, PYTHONPATH=str(LAUNCHER.parent))
        result = subprocess.run([sys.executable, str(LAUNCHER), str(PROBE), '测试 with spaces', 'a"b'],
            capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        value = json.loads(result.stdout.splitlines()[-1])
        self.assertEqual(value, {'admin': False, 'integrity': 8192, 'args': ['测试 with spaces', 'a"b']})

    def test_child_failure_is_propagated(self):
        result = subprocess.run([sys.executable, str(LAUNCHER), str(PROBE), '--fail'],
            capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 19, result.stdout + result.stderr)


if __name__ == '__main__':
    unittest.main()
