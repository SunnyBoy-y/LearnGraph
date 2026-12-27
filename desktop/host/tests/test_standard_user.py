"""Verify the real Windows launch token, arguments and propagated failures."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


LAUNCHER = Path(__file__).resolve().parents[1] / 'standard_user.py'


@unittest.skipUnless(os.name == 'nt', 'Windows process tokens')
class StandardUserTests(unittest.TestCase):
    def test_native_child_has_medium_integrity_and_preserves_unicode_arguments(self):
        with tempfile.TemporaryDirectory(prefix='LearnGraph ordinary user ') as folder:
            script = Path(folder) / 'probe with spaces.py'
            script.write_text(
                'import ctypes,json,sys\n'
                'from standard_user import integrity_level,verify_standard_user\n'
                'verify_standard_user()\n'
                'print(json.dumps({"admin":bool(ctypes.windll.shell32.IsUserAnAdmin()),'
                '"integrity":integrity_level(),"args":sys.argv[1:]}))\n', encoding='utf-8')
            env = dict(os.environ, PYTHONPATH=str(LAUNCHER.parent))
            result = subprocess.run([sys.executable, str(LAUNCHER), str(script), '测试 with spaces', 'a"b'],
                capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            value = json.loads(result.stdout.splitlines()[-1])
            self.assertEqual(value, {'admin': False, 'integrity': 8192, 'args': ['测试 with spaces', 'a"b']})

    def test_child_failure_is_propagated(self):
        with tempfile.TemporaryDirectory(prefix='LearnGraph ordinary user ') as folder:
            script = Path(folder) / 'failure.py'
            script.write_text('raise SystemExit(19)\n', encoding='utf-8')
            result = subprocess.run([sys.executable, str(LAUNCHER), str(script)],
                capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 19, result.stdout + result.stderr)


if __name__ == '__main__':
    unittest.main()
