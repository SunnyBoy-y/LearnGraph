"""Check the source deployment template without reading the operator's .env."""
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import unittest


ROOT = Path(__file__).resolve().parents[2]
TEMPLATE = (ROOT / '.env.example').read_text(encoding='utf-8')
OPTIONS = re.findall(r'^(?:# )?([A-Z][A-Z0-9_]+)=(.*)$', TEMPLATE, re.MULTILINE)


def configured_options():
    # Use non-default values so a hardcoded Compose fallback cannot pass as a working override.
    values = dict(OPTIONS)
    for key, raw in values.items():
        if raw in ('true', 'false'):
            values[key] = 'false' if raw == 'true' else 'true'
    values.update(
        LEARNGRAPH_LISTEN_HOST='0.0.0.0', LEARNGRAPH_PORT='28500', LEARNGRAPH_PREVIEW_PORT='28501',
        FORWARDED_ALLOW_IPS='127.0.0.1,10.0.0.1', LEARNGRAPH_CONTAINER_STARTUP_TIMEOUT='900',
        LEARNGRAPH_DEPLOYMENT_PROFILE='cloud_saas', LEARNGRAPH_ENV='local',
        LEARNGRAPH_ENABLE_DEMO_LOGIN='true', LEARNGRAPH_ENABLE_DEMO_SEED='false',
        LEARNGRAPH_DEMO_USERNAME='demo-test', LEARNGRAPH_DEMO_PASSWORD='example-only',
        LEARNGRAPH_MASTER_KEY='example-only', LEARNGRAPH_UPDATE_GITHUB_TOKEN='example-only',
        LEARNGRAPH_MAX_UPLOAD_BYTES='16777216', LEARNGRAPH_WORKSPACE_STORAGE_QUOTA_BYTES='0',
        LEARNGRAPH_MAX_DOCUMENT_PARSE_BYTES='10485760', LEARNGRAPH_SANDBOX_AGENT_FILE_BYTES='8388608',
        LEARNGRAPH_IP2REGION_V4_XDB='/data/v4.xdb', LEARNGRAPH_IP2REGION_V6_XDB='/data/v6.xdb',
        LEARNGRAPH_FEISHU_APP_ID='example-id', LEARNGRAPH_FEISHU_APP_SECRET='example-only',
        OPEN_METEO_API_KEY='example-only', LEARNGRAPH_IMAGE='learngraph:test',
        LEARNGRAPH_UPDATER_IMAGE='learngraph-updater:test', LEARNGRAPH_SANDBOXD_IMAGE='learngraph-sandboxd:test',
        LEARNGRAPH_AUTH_SESSION_HOURS='24', LEARNGRAPH_HOST_ACCESS_MODE='bridge',
        LEARNGRAPH_HOST_BRIDGE_URL='http://host.docker.internal:34117', LEARNGRAPH_ALLOW_PRIVATE_BRIDGE_URLS='false',
        LEARNGRAPH_SKILL_LOCAL_PROBE_MODE='local', LEARNGRAPH_SANDBOXD_DEPLOYMENT_ID='test-deployment',
        LEARNGRAPH_SANDBOXD_URL='https://sandbox.example.com', LEARNGRAPH_SANDBOXD_TOKEN_FILE='./secrets/service',
        LEARNGRAPH_SANDBOXD_ADMIN_TOKEN_FILE='./secrets/admin', LEARNGRAPH_SANDBOX_SCHEDULER_WORKERS='4',
        LEARNGRAPH_SANDBOX_HOST_MAX_ACTIVE='10', LEARNGRAPH_SANDBOXD_CPU_BUDGET_PERCENT='51',
        LEARNGRAPH_SANDBOXD_MEMORY_BUDGET_PERCENT='53', LEARNGRAPH_SANDBOX_CONTAINER_IDLE_TTL_SECONDS='150',
        LEARNGRAPH_SANDBOX_MAX_KEEPALIVE_SECONDS='600', LEARNGRAPH_SANDBOXD_WARM_POOL_SIZE='0',
        LEARNGRAPH_SANDBOXD_SCALE_IDLE_SECONDS='450', LEARNGRAPH_AGENT_PARALLEL_TOOLS_MAX_WORKERS='3',
        LEARNGRAPH_AGENT_STREAM_MAX_CONCURRENT='2', LEARNGRAPH_AGENT_STREAM_QUEUE_SECONDS='20',
        LEARNGRAPH_SANDBOX_PREBUILT_IMAGE='registry.example.com/runner:test',
        LEARNGRAPH_SANDBOX_IMAGE='sha256:' + 'a' * 64, LEARNGRAPH_STREAM_CHECKPOINT_BYTES='65536',
        LEARNGRAPH_SANDBOXD_MAX_ACTIVE='11', LEARNGRAPH_SANDBOX_DELETE_APPROVAL_MODE='on',
        LEARNGRAPH_SANDBOXD_CGROUP_PARENT='test.slice', LEARNGRAPH_SANDBOXD_SCALE_URL='https://scale.example.com',
        LEARNGRAPH_SQLITE_SYNCHRONOUS='NORMAL', LEARNGRAPH_SQLITE_ROLLBACK_DAYS='0',
        LEARNGRAPH_STREAM_DELTA_WINDOW_MS='0', LEARNGRAPH_STREAM_DELTA_BATCH_COUNT='1', DOCKER_GID='1234',
    )
    return values


def render(dotenv=None, *, hardened=False):
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(('LEARNGRAPH_', 'COMPOSE_', 'LG_'))
           and k not in {'DOCKER_GID', 'OPEN_METEO_API_KEY', 'FORWARDED_ALLOW_IPS'}}
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        command = ['docker', 'compose', '--profile', '*']
        files = ['docker-compose.yml']
        if hardened:
            files.append('docker-compose.sandbox.yml')
        for name in files:
            (root / name).write_bytes((ROOT / name).read_bytes())
            command.extend(['-f', name])
        if dotenv is not None:
            (root / '.env').write_text(dotenv, encoding='utf-8')
        return json.loads(subprocess.check_output(
            [*command, 'config', '--format', 'json', '--no-path-resolution'], cwd=root, env=env))


class EnvExampleTests(unittest.TestCase):
    def test_copying_template_preserves_fresh_install_defaults(self):
        defaults = render()['services']
        services = render(TEMPLATE)['services']
        for name, service in defaults.items():
            # The updater also receives the entire .env to reproduce host interpolation.
            actual = services[name]['environment']
            self.assertEqual({k: actual[k] for k in service['environment']}, service['environment'], name)
            self.assertEqual(services[name]['image'], service['image'])
        app = services['app']
        self.assertEqual([(p['host_ip'], p['published'], p['target']) for p in app['ports']],
                         [('127.0.0.1', '18000', 8000), ('127.0.0.1', '18001', 8001)])
        values = app['environment']
        self.assertEqual(values['LEARNGRAPH_ENABLE_DEMO_LOGIN'], 'false')
        self.assertEqual(values['LEARNGRAPH_ENABLE_DEMO_SEED'], 'false')
        self.assertEqual(values['LEARNGRAPH_MEMORY_EVAL_ENABLED'], 'false')
        self.assertTrue(values['LEARNGRAPH_DEMO_PASSWORD'])
        self.assertEqual(values['LEARNGRAPH_SANDBOX_DELETE_APPROVAL_MODE'], 'off')
        self.assertEqual(values['LEARNGRAPH_SANDBOX_WEB_FETCH_ENABLED'], 'true')
        self.assertNotIn('LEARNGRAPH_SANDBOX_AGENT_ARCHIVE_BYTES', values)
        self.assertIsNone(values['LEARNGRAPH_MAX_UPLOAD_BYTES'])
        self.assertIsNone(values['LEARNGRAPH_WORKSPACE_STORAGE_QUOTA_BYTES'])

    def test_derived_defaults_follow_their_inputs(self):
        changed = (TEMPLATE.replace('LEARNGRAPH_PORT=18000', 'LEARNGRAPH_PORT=28000')
                   .replace('LEARNGRAPH_PREVIEW_PORT=18001', 'LEARNGRAPH_PREVIEW_PORT=28001')
                   .replace('LEARNGRAPH_ENABLE_DEMO_LOGIN=false', 'LEARNGRAPH_ENABLE_DEMO_LOGIN=true')
                   .replace('# LEARNGRAPH_MAX_UPLOAD_BYTES=536870912', 'LEARNGRAPH_MAX_UPLOAD_BYTES=1048576'))
        services = render(changed)['services']
        app = services['app']['environment']
        self.assertEqual(app['LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN'], 'http://127.0.0.1:28001')
        self.assertEqual(json.loads(app['LEARNGRAPH_CORS_ORIGINS']),
                         ['http://127.0.0.1:28000', 'http://localhost:28000'])
        self.assertEqual(app['LEARNGRAPH_ENABLE_DEMO_SEED'], 'true')
        self.assertEqual(app['LEARNGRAPH_SANDBOX_AGENT_FILE_BYTES'], '1048576')
        self.assertEqual(services['sandboxd']['environment']['SANDBOXD_MAX_FILE_BYTES'], '1048576')

    def test_every_example_reaches_its_consumer(self):
        values = configured_options()
        self.assertCountEqual([name for name, _ in OPTIONS], values.keys())
        dotenv = ''.join(f'{k}={v}\n' for k, v in values.items())
        services = render(dotenv)['services']
        app = services['app']
        daemon = services['sandboxd']
        hardened = render(dotenv, hardened=True)
        self.assertEqual(hardened['services']['sandboxd']['group_add'], [values.pop('DOCKER_GID')])
        for kind in ('TOKEN', 'ADMIN_TOKEN'):
            name = 'sandboxd-' + kind.lower().replace('_', '-')
            path = values['LEARNGRAPH_SANDBOXD_' + kind + '_FILE']
            self.assertEqual(Path(hardened['secrets'][name]['file']), Path(path))
            self.assertEqual(hardened['services']['app']['environment']['LEARNGRAPH_SANDBOXD_' + kind + '_FILE'],
                             '/run/secrets/' + name)
        for port, key in zip(app['ports'], ('LEARNGRAPH_PORT', 'LEARNGRAPH_PREVIEW_PORT'), strict=True):
            self.assertEqual(port['published'], values.pop(key))
            self.assertEqual(port['host_ip'], values['LEARNGRAPH_LISTEN_HOST'])
        values.pop('LEARNGRAPH_LISTEN_HOST')
        self.assertEqual(next(v['source'] for v in app['volumes'] if v['target'] == '/data'),
                         values.pop('LEARNGRAPH_DATA_DIR'))
        self.assertEqual(app['image'], values.pop('LEARNGRAPH_IMAGE'))
        self.assertEqual(daemon['image'], values.pop('LEARNGRAPH_SANDBOXD_IMAGE'))
        self.assertEqual(services['release-updater']['image'], values.pop('LEARNGRAPH_UPDATER_IMAGE'))
        for arg in ('PYTHON_IMAGE', 'DEBIAN_MIRROR'):
            self.assertEqual(daemon['build']['args'][arg], values['LEARNGRAPH_' + arg])
        for arg in ('NODE_IMAGE', 'PYTHON_IMAGE', 'NPM_REGISTRY', 'DEBIAN_MIRROR'):
            self.assertEqual(app['build']['args'][arg], values.pop('LEARNGRAPH_' + arg))
        for key in ('LEARNGRAPH_UPDATE_SERVICE_ENABLED', 'LEARNGRAPH_UPDATE_GITHUB_TOKEN'):
            self.assertEqual(services['release-updater']['environment'][key], values.pop(key))
            self.assertNotIn(key, app['environment'])
        for key in ('LEARNGRAPH_FEISHU_APP_ID', 'LEARNGRAPH_FEISHU_APP_SECRET'):
            self.assertEqual(services['feishu-listener']['environment'][key], values[key])
        self.assertEqual(daemon['environment']['SANDBOXD_RUNTIME_IMAGE'], values['LEARNGRAPH_SANDBOX_IMAGE'])
        self.assertEqual(daemon['environment']['SANDBOXD_MAX_FILE_BYTES'], values['LEARNGRAPH_SANDBOX_AGENT_FILE_BYTES'])
        self.assertEqual(daemon['environment']['SANDBOXD_DEPLOYMENT_ID'], values['LEARNGRAPH_SANDBOXD_DEPLOYMENT_ID'])
        self.assertEqual(services['egress-proxy']['environment']['LEARNGRAPH_SSRF_FAKE_IP_RANGES'],
                         values['LEARNGRAPH_SSRF_FAKE_IP_RANGES'])
        # Do not count the updater's env_file as proof that a business service consumes a key.
        for key, raw in values.items():
            with self.subTest(key=key):
                if key in app['environment']:
                    self.assertEqual(app['environment'][key], json.loads(raw) if raw.startswith('"') else raw)
                else:
                    self.assertEqual(daemon['environment'][key.removeprefix('LEARNGRAPH_')], raw)
