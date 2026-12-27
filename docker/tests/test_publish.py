"""The OCI uploader must preserve configuration placeholders and reject builds."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('publish_compose', ROOT / 'scripts/publish-compose.py')
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)


class PublishTests(unittest.TestCase):
    def test_oci_upload_keeps_original_bytes_instead_of_resolving_secrets(self):
        payload = json.dumps({'services': {'app': {
            'image': '${LEARNGRAPH_IMAGE:-ghcr.io/example/app:v1.0.0}',
            'mem_limit': '${LEARNGRAPH_APP_MEM_LIMIT:-4g}',
            'ports': ['${LEARNGRAPH_PORT:-18000}:8000'],
            'environment': {'LEARNGRAPH_MASTER_KEY': '${LEARNGRAPH_MASTER_KEY:-}'},
        }}}, indent=2).encode()
        uploads = []

        def run(command, **kwargs):
            if command[0] == 'docker':
                self.assertIn('--env-file', command)
                self.assertEqual(command[-2:], ['config', '--quiet'])
            else:
                stage = Path(kwargs['cwd'])
                self.assertEqual((stage / 'compose.yaml').read_bytes(), payload)
                self.assertEqual((stage / 'config.json').read_bytes(), b'{}')
                self.assertIn(publisher.COMPOSE_ARTIFACT, command)
                self.assertEqual(command[-1], 'compose.yaml:' + publisher.COMPOSE_LAYER)
                annotations = json.loads((stage / 'annotations.json').read_text())
                self.assertEqual(annotations['compose.yaml']['com.docker.compose.version'], '5.5.1')
                uploads.append(command)

        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / 'docker-compose.oci.yml'
            file.write_bytes(payload)
            with patch.object(publisher.subprocess, 'run', side_effect=run), \
                 patch.object(publisher.subprocess, 'check_output', return_value='5.5.1\n'):
                publisher.publish(file, 'ghcr.io/example/app:v1.0.0-compose')
        self.assertEqual(len(uploads), 1)

    def test_source_builds_and_env_files_are_not_published(self):
        for field, value in [('build', '.'), ('env_file', '.env')]:
            with self.subTest(field=field), tempfile.TemporaryDirectory() as directory:
                file = Path(directory) / 'compose.json'
                file.write_text(json.dumps({'services': {'app': {field: value}}}))
                with patch.object(publisher.subprocess, 'run') as run:
                    with self.assertRaises(ValueError):
                        publisher.publish(file, 'ghcr.io/example/app:v1.0.0-compose')
                    run.assert_not_called()

    def test_plain_http_is_only_available_to_loopback_fixtures(self):
        with self.assertRaises(ValueError):
            publisher.publish(Path('unused'), 'registry.example:5000/app:test', plain_http=True)
