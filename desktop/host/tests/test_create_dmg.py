"""Exercise the release DMG command with a controlled native-tool failure."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[2] / 'create-dmg.sh'
FAKE = r'''#!/usr/bin/env python3
import json, os, pathlib, sys
log = pathlib.Path(os.environ['DMG_TEST_CALLS'])
calls = log.read_text().splitlines() if log.exists() else []
with log.open('a') as output: output.write(json.dumps(sys.argv[1:]) + '\n')
result = os.environ['DMG_TEST_RESULTS'].split(',')[len(calls)]
if result == 'ok':
    pathlib.Path(sys.argv[-1]).write_bytes(b'completed test image')
elif result == 'busy':
    pathlib.Path(sys.argv[-1]).write_bytes(b'partial')
    print('hdiutil: create failed - Resource busy', file=sys.stderr)
    sys.exit(16)
else:
    print('hdiutil: create failed - Permission denied', file=sys.stderr)
    sys.exit(5)
'''


@unittest.skipIf(os.name == 'nt', 'POSIX release tooling')
class CreateDmgTests(unittest.TestCase):
    def invoke(self, results):
        with tempfile.TemporaryDirectory(prefix='LearnGraph DMG fixture ') as folder:
            root = Path(folder)
            source = root / 'source with spaces'
            source.mkdir()
            image = root / 'output with spaces.dmg'
            native = root / 'hdiutil'
            native.write_text(FAKE, encoding='utf-8')
            native.chmod(0o755)
            sleeper = root / 'sleep'
            sleeper.write_text('#!/bin/sh\nexit 0\n', encoding='utf-8')
            sleeper.chmod(0o755)
            calls = root / 'calls.jsonl'
            env = dict(os.environ, PATH=str(root) + os.pathsep + os.environ['PATH'],
                       DMG_TEST_CALLS=str(calls), DMG_TEST_RESULTS=results)
            process = subprocess.run(['bash', str(SCRIPT), str(source), str(image), 'LearnGraph QA'],
                                     capture_output=True, text=True, env=env, timeout=10)
            self.assertTrue(calls.is_file(), process.stderr)
            commands = [json.loads(line) for line in calls.read_text().splitlines()]
            self.assertTrue(all(command[-1] == str(image) for command in commands))
            self.assertEqual(list(source.iterdir()), [], 'Logs must stay outside the DMG source')
            return process, commands, image.read_bytes() if image.exists() else None

    def test_transient_busy_retries_and_creates_complete_image(self):
        result, calls, content = self.invoke('busy,ok')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(calls), 2)
        self.assertEqual(content, b'completed test image')

    def test_busy_retry_exhaustion_keeps_the_failure_blocking(self):
        result, calls, _ = self.invoke('busy,busy,busy')
        self.assertEqual(result.returncode, 16, result.stderr)
        self.assertEqual(len(calls), 3)

    def test_other_failures_are_not_retried(self):
        result, calls, _ = self.invoke('denied')
        self.assertEqual(result.returncode, 5, result.stderr)
        self.assertEqual(len(calls), 1)


if __name__ == '__main__':
    unittest.main()
