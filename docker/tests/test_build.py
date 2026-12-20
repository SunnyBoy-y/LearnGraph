"""Regression checks for Docker context filtering and incremental build layers.

Run with: python -m unittest discover -s docker/tests -v
Set LEARNGRAPH_TEST_DOCKER_BUILD=1 to exercise BuildKit's real context filter.
"""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest


ROOT = Path(__file__).resolve().parents[2]
DOCKERFILE = (ROOT / 'Dockerfile').read_text(encoding='utf-8')
IGNORE = (ROOT / '.dockerignore').read_text(encoding='utf-8')


class BuildCacheTests(unittest.TestCase):
    def test_context_defaults_to_excluding_new_directories(self):
        rules = [line.strip() for line in IGNORE.splitlines()
                 if line.strip() and not line.startswith('#')]
        self.assertEqual(rules[0], '**')
        allowed_roots = {'Dockerfile', '.dockerignore', 'VERSION', 'README.md',
                         'backend', 'frontend', 'runtime-libs', 'scripts',
                         'docker', 'sandboxd'}
        for rule in rules:
            if rule.startswith('!'):
                self.assertIn(rule[1:].split('/')[0], allowed_roots, rule)
        for directory in ('backend', 'frontend', 'frontend/scripts', 'runtime-libs',
                          'scripts', 'docker', 'docker/sqlite', 'sandboxd'):
            self.assertIn(f'!{directory}/\n{directory}/*\n', IGNORE)

    def test_large_runtime_copies_have_independent_layers(self):
        for source in ('/app/.venv', '/app/app', '/app/sandbox'):
            self.assertRegex(DOCKERFILE, re.compile(
                rf'^COPY --link --from=backend --chown=1000:1000 {re.escape(source)} ',
                re.MULTILINE))
        self.assertIn('COPY --link --from=sqlite-runtime ', DOCKERFILE)

    def test_sqlite_does_not_wait_for_the_runtime_apt_cache(self):
        sqlite = DOCKERFILE.split(' AS sqlite-runtime', 1)[1].split(' AS runtime', 1)[0]
        runtime = DOCKERFILE.split(' AS runtime\n', 1)[1]
        self.assertIn('id=learngraph-sqlite-apt,', sqlite)
        self.assertNotIn('id=learngraph-sqlite-apt,', runtime)
        self.assertIn('/sqlite/runtime.py verify', runtime)
        self.assertIn('--require-hashes requirements.txt', DOCKERFILE)

    @unittest.skipUnless(os.environ.get('LEARNGRAPH_TEST_DOCKER_BUILD') == '1'
                         and shutil.which('docker'), 'opt-in BuildKit integration test')
    def test_buildkit_context_keeps_inputs_and_excludes_local_files(self):
        required = [
            'VERSION', 'backend/pyproject.toml', 'backend/uv.lock', 'backend/app/__init__.py',
            'backend/sandbox/Dockerfile', 'frontend/package.json', 'frontend/package-lock.json',
            'frontend/index.html', 'frontend/vite.config.ts', 'frontend/tsconfig.json',
            'frontend/scripts/build-code-trainer.mjs',
            'frontend/scripts/fluent-emoji-assets.ts', 'frontend/licenses/NOTICE',
            'frontend/public/favicon.svg', 'frontend/src/main.tsx', 'runtime-libs/package.json',
            'runtime-libs/package-lock.json', 'scripts/sync-runtime-libs.mjs',
            'docker/entrypoint.sh', 'docker/nltk_data/tokenizers/example.txt', 'docker/sqlite/runtime.py',
            'docker/sqlite/runtime.json', 'sandboxd/Dockerfile',
            'sandboxd/pyproject.toml', 'sandboxd/uv.lock', 'sandboxd/entrypoint.sh',
            'sandboxd/sandboxd/__init__.py',
        ]
        excluded = [
            '.git', '.worktrees', 'Learn', 'artifacts', 'desktop', 'data', 'docs',
            '.env', '.env.example', 'backend/.env', 'backend/.env.example',
            'backend/.venv', 'backend/tests', 'backend/terminal-workspace',
            'frontend/node_modules', 'frontend/dist', 'frontend/public/code-trainer',
            'frontend/.env', 'frontend/.env.example', 'docker/tests',
            'backend/app/.env', 'backend/app/__pycache__/cached.pyc',
            'frontend/src/auth.json', 'scripts/unrelated.mjs',
            'frontend/scripts/unrelated.mjs', 'sandboxd/unrelated.txt',
            'runtime-libs/unrelated.txt', 'docker/sqlite/unrelated.txt',
        ]
        checks = (
            'from pathlib import Path; root=Path("/context"); '
            f'missing=[p for p in {required!r} if not (root/p).exists()]; '
            f'leaked=[p for p in {excluded!r} if (root/p).exists()]; '
            'assert not missing, ("Missing image inputs", missing); '
            'assert not leaked, ("Unexpected context entries", leaked); '
            'print("Docker build context verified")'
        )
        dockerfile = (
            'ARG PYTHON_IMAGE=python:3.12-slim-bookworm\n'
            'FROM ${PYTHON_IMAGE}\n'
            'RUN --mount=type=bind,source=.,target=/context '
            f'python -c {json.dumps(checks)}\n'
        )
        # Use an isolated fixture so the test never uploads local user data.
        with TemporaryDirectory() as folder:
            context = Path(folder)
            names = required + excluded
            for name in names:
                target = context / name
                if any(other.startswith(name + '/') for other in names):
                    target.mkdir(parents=True, exist_ok=True)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text('fixture', encoding='utf-8')
            (context / 'Dockerfile').write_text(dockerfile, encoding='utf-8')
            (context / '.dockerignore').write_text(IGNORE, encoding='utf-8')
            result = subprocess.run(
                ['docker', 'buildx', 'build', '--progress=plain', '--no-cache',
                 '--output=type=cacheonly', str(context)],
                text=True, encoding='utf-8',
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=180,
            )
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn('Docker build context verified', result.stdout)


if __name__ == '__main__':
    unittest.main()
