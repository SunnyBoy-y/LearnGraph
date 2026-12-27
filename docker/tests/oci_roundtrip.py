"""Opt-in OCI/updater integration against disposable local Docker resources.

Uses a loopback registry, unique project/volumes/images, and no production data.
The HTTP/SQLite business service is a fixture; the updater and Compose are real.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import uuid

from docker.tests.test_release import release, ROOT

SERVER = '''import sqlite3
from http.server import HTTPServer, BaseHTTPRequestHandler
db = sqlite3.connect('/data/learngraph.db')
db.execute('CREATE TABLE IF NOT EXISTS messages (value TEXT)'); db.commit(); db.close()
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b'{"status":"ok"}')
    def log_message(self, *args): pass
HTTPServer(('0.0.0.0', 8000), Handler).serve_forever()
'''

EXERCISE = '''import os, sys, uuid
from pathlib import Path
from unittest.mock import patch
from updater.agent import Agent, UpdateError
class LocalReleases(Agent):
    def command_failed(self, result):
        # This owned fixture contains no operator credentials; retain Docker's
        # diagnostics here while production jobs keep their existing redaction.
        print(result.stderr, file=sys.stderr)

    def prepare_image(self, job):
        # Only release discovery/download is a fixture. Run the real journal,
        # version/source checks, preflight, switch, health checks and recovery.
        return self.image_info(self.image + ':' + job['target_version'])
agent = LocalReleases(Path.cwd(), 'LearnGraph/OCIFixture', sys.argv[1],
              ['/opt/learngraph/deployment/docker-compose.oci.yml'], timeout=20)
agent.configure_sidecar()
agent.verify_configuration(agent.containers())
agent.state['service_enabled'] = True
agent.state['releases'] = [{'version': 'v1.1.0'}, {'version': 'v1.2.0'}]
with patch('updater.agent.threading.Thread'):
    if sys.argv[3] == 'rollback':
        previous = next(job for job in agent.state['jobs'] if job['kind']=='update' and job['status']=='succeeded')
        job = agent.submit(rollback_id=previous['id'], request_id=uuid.uuid4().hex)
    else:
        job = agent.submit(target=sys.argv[2], request_id=uuid.uuid4().hex)
agent.execute(job['id'])
expected = 'rolled_back' if sys.argv[3]=='failed' else 'succeeded'
if agent.state['jobs'][-1]['status'] != expected:
    raise RuntimeError('Unexpected job result: ' + str(agent.state['jobs'][-1]))
agent.verify_configuration(agent.containers())
if sys.argv[3] == 'write':
    agent.command(['exec', agent.containers()['app']['Id'], 'python', '-c',
        "import sqlite3; db=sqlite3.connect('/data/learngraph.db'); db.execute(\\\"INSERT INTO messages VALUES ('after update')\\\"); db.commit()"])
else:
    count = agent.command(['exec', agent.containers()['app']['Id'], 'python', '-c',
        "import sqlite3; print(sqlite3.connect('/data/learngraph.db').execute('SELECT COUNT(*) FROM messages').fetchone()[0])"])
    if count != '1': raise RuntimeError('Rollback lost writes: ' + count)
os.environ['LEARNGRAPH_AUTH_SESSION_HOURS'] = '24'
try:
    agent.verify_configuration(agent.containers())
except UpdateError:
    pass
else:
    raise RuntimeError('Configuration drift was accepted')
print('OCI container update/rollback and configuration validation passed')
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', required=True, help='Existing local LearnGraph application image')
    parser.add_argument('--updater-base', required=True, help='Existing local updater image with Docker/Compose')
    args = parser.parse_args()
    owner = uuid.uuid4().hex[:12]
    project = 'lg-oci-test-' + owner
    registry = project + '-registry'
    label = 'io.learngraph.oci-test=' + owner
    env = {k: v for k, v in os.environ.items() if not k.startswith(('LEARNGRAPH_', 'COMPOSE_', 'LG_'))}
    env.update(COMPOSE_PROJECT_NAME=project, LEARNGRAPH_AUTH_SESSION_HOURS='361',
               LEARNGRAPH_UPDATE_SERVICE_ENABLED='false')
    images = []

    def docker(*command, check=True):
        if command[0] == 'compose':
            command = ('compose', '--env-file', os.devnull, *command[1:])
        result = subprocess.run(['docker', *command], env=env, check=False,
                                capture_output=True, text=True, encoding='utf-8', errors='replace')
        if result.stderr and (check or command[0] == 'logs'):
            print(result.stderr, end='', flush=True)
        if check:
            result.check_returncode()
        return result.stdout.strip()

    for base in (args.base, args.updater_base):
        docker('image', 'inspect', base)
    if docker('ps', '-aq', '--filter', 'label=com.docker.compose.project=' + project):
        raise RuntimeError('Fixture project is already in use')
    with tempfile.TemporaryDirectory(prefix='lg-oci-test-') as folder:
        root = Path(folder)
        compose = root / 'docker-compose.oci.yml'
        try:
            docker('run', '-d', '--name', registry, '--label', label,
                   '-p', '127.0.0.1::5000', 'registry:3')
            port = json.loads(docker('inspect', registry))[0]['NetworkSettings']['Ports']['5000/tcp'][0]['HostPort']
            image = f'localhost:{port}/learngraph-{owner}'
            (root / 'VERSION').write_text('v1.0.0\n', encoding='utf-8')
            (root / 'server.py').write_text(SERVER, encoding='utf-8')
            health = {'test': ['CMD', 'python', '-c',
                       "import os,urllib.request; assert os.environ.get('OCI_FIXTURE_BROKEN','0')=='0'; urllib.request.urlopen('http://127.0.0.1:8000/api/v1/health',timeout=2)"],
                      'interval': '1s', 'timeout': '3s', 'retries': 15}
            app = {'image': 'placeholder', 'volumes': ['data:/data'], 'network_mode': 'none',
                   'environment': {'LEARNGRAPH_AUTH_SESSION_HOURS': '${LEARNGRAPH_AUTH_SESSION_HOURS:-720}'},
                   'healthcheck': health, 'labels': {label.split('=')[0]: owner}}
            canonical = {'name': project, 'services': {'app': app, 'egress-proxy': app,
                'release-updater': {'image': 'placeholder', 'environment': {
                    'LEARNGRAPH_CONTAINER_STARTUP_TIMEOUT': '20'}, 'network_mode': 'none',
                    'volumes': ['/var/run/docker.sock:/var/run/docker.sock'],
                    'labels': {label.split('=')[0]: owner}}},
                'volumes': {name: {'labels': {label.split('=')[0]: owner}} for name in ('data', 'updater-state')}}
            (root / 'docker-compose.yml').write_text(json.dumps(canonical), encoding='utf-8')
            model = release.oci_model(root, 'v1.0.0', image, 'LearnGraph/OCIFixture')
            compose.write_text(json.dumps(model), encoding='utf-8')
            (root / 'App.Dockerfile').write_text(
                f'FROM {args.base}\nUSER root\nLABEL io.learngraph.oci-test={owner}\n'
                'ARG VERSION\nARG BROKEN=0\n'
                'ENV OCI_FIXTURE_BROKEN=$BROKEN LEARNGRAPH_APP_VERSION=$VERSION\n'
                'LABEL org.opencontainers.image.version=$VERSION\n'
                'LABEL org.opencontainers.image.source=https://github.com/LearnGraph/OCIFixture\n'
                'LABEL io.learngraph.primary-database=sqlite-only\n'
                'LABEL io.learngraph.app-topology=combined-preview-v1\n'
                'RUN printf "%s" "$VERSION" > /app/VERSION\n'
                'COPY server.py /fixture-server.py\nENTRYPOINT ["python", "/fixture-server.py"]\n', encoding='utf-8')
            for version in ('v1.0.0', 'v1.1.0', 'v1.2.0'):
                print('Building isolated application fixture ' + version, flush=True)
                tag = image + ':' + version
                images.append(tag)
                docker('build', '--quiet', '-f', str(root / 'App.Dockerfile'), '-t', tag,
                       '--build-arg', 'VERSION=' + version, '--build-arg',
                       'BROKEN=' + ('1' if version == 'v1.2.0' else '0'), str(root))
            (root / 'Updater.Dockerfile').write_text(
                f'FROM {args.updater_base}\nLABEL io.learngraph.oci-test={owner}\n'
                'LABEL org.opencontainers.image.version=v1.0.0\n'
                'COPY agent.py /opt/learngraph/updater/agent.py\n'
                'COPY docker-compose.oci.yml /opt/learngraph/deployment/docker-compose.oci.yml\n'
                'ENTRYPOINT ["python3", "-c", "import time; time.sleep(3600)"]\n', encoding='utf-8')
            (root / 'agent.py').write_bytes((ROOT / 'updater/agent.py').read_bytes())
            updater = image + ':v1.0.0-updater'
            images.append(updater)
            docker('build', '--quiet', '-f', str(root / 'Updater.Dockerfile'), '-t', updater, str(root))
            reference = 'oci://' + image + ':v1.0.0-compose'
            def publish(file, target):
                subprocess.run([sys.executable, str(ROOT / 'scripts/publish-compose.py'),
                                '--file', str(file), '--reference', target, '--plain-http'],
                               env=env, check=True)
            # Exercise the entire real template, including interpolated sizes,
            # durations and ports that break Compose's own publish scanner.
            full = root / 'full-compose.json'
            full.write_text(json.dumps(release.oci_model(ROOT, (ROOT / 'VERSION').read_text().strip(),
                                                       image, 'LearnGraph/OCIFixture')), encoding='utf-8')
            publish(full, image + ':full-template')
            full_model = json.loads(docker('compose', '--insecure-registry', f'localhost:{port}',
                                          '-f', 'oci://' + image + ':full-template', 'config', '--format', 'json'))
            baseline = json.loads(docker('compose', '-f', str(full), 'config', '--format', 'json'))
            if full_model != baseline:
                raise RuntimeError('OCI loading changed the full resolved Compose configuration')
            if int(full_model['services']['app']['mem_limit']) != 4 * 1024**3:
                raise RuntimeError('The full OCI template lost its interpolated memory limit')
            if full_model['services']['app']['ports'][0]['published'] != '18000':
                raise RuntimeError('The full OCI template lost its interpolated port')
            publish(compose, reference[6:])
            remote = ('compose', '--insecure-registry', f'localhost:{port}', '-f', reference)
            docker(*remote, 'up', '--yes', '-d', '--no-build', '--pull', 'never',
                   '--wait', '--wait-timeout', '60')
            updater_id = docker(*remote, 'ps', '-q', 'release-updater')
            # Neither registry, host source files nor the host's OCI cache are
            # available inside this network-disabled updater container.
            docker('stop', registry)
            print('Registry stopped; exercising the offline updater', flush=True)
            docker('exec', updater_id, 'python3', '-c', EXERCISE, image, 'v1.1.0', 'write')
            docker('exec', updater_id, 'python3', '-c', EXERCISE, image, 'v1.2.0', 'failed')
            docker('restart', updater_id)
            docker('exec', updater_id, 'python3', '-c', EXERCISE, image, 'v1.0.0', 'rollback')
            print('Passed: OCI pull/start, offline in-container update, failed-update recovery, updater restart, history rollback preserving writes, drift rejection.', flush=True)
        finally:
            containers = docker('ps', '-aq', '--filter', 'label=com.docker.compose.project=' + project).splitlines()
            for container in containers:
                info = json.loads(docker('inspect', container))[0]
                if info['Config']['Labels'].get('com.docker.compose.project') != project:
                    raise RuntimeError('Refusing foreign container cleanup')
                if info['State'].get('ExitCode') or info['State'].get('Health', {}).get('Status') == 'unhealthy':
                    print(docker('logs', '--tail', '40', container, check=False), flush=True)
                docker('rm', '-f', container)
            for kind in ('volume', 'network'):
                owned = docker(kind, 'ls', '-q', '--filter', 'label=' + label).splitlines()
                for resource in owned:
                    info = json.loads(docker(kind, 'inspect', resource))[0]
                    if (info.get('Labels') or {}).get(label.split('=')[0]) != owner:
                        raise RuntimeError('Refusing foreign resource cleanup')
                    docker(kind, 'rm', resource)
            info = docker('inspect', registry, check=False)
            if info and json.loads(info)[0]['Config']['Labels'].get(label.split('=')[0]) == owner:
                docker('rm', '-f', '-v', registry)
            images += docker('image', 'ls', '--filter', 'label=' + label,
                             '--format', '{{.Repository}}:{{.Tag}}').splitlines()
            for tag in dict.fromkeys(images):
                docker('image', 'rm', tag, check=False)


if __name__ == '__main__':
    main()
