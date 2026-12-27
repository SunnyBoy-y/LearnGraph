"""Real application API -> sidecar -> OCI container replacement and rollback.

Only release discovery and remote image acquisition use local version fixtures.
Run exclusively on disposable GitHub-hosted runners, never a developer daemon.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener
import uuid

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('release', ROOT / 'scripts/docker-release.py')
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


FEED = '''import updater.agent as product
class LocalReleases(product.Agent):
    def check(self):
        with self.lock:
            self.state.update(releases=[{'version': 'v99.0.0'}], checked_at=product.now(),
                              check_error=None, pending_image=None)
            self.save()
    def prepare_image(self, job):
        return self.image_info(self.image + ':' + job['target_version'])
    def command_failed(self, result):
        print(result.stderr, flush=True)
product.Agent = LocalReleases
product.main()
'''


def published_port(info):
    # A running container can briefly have no published binding during recreate.
    bindings = (info.get('NetworkSettings', {}).get('Ports') or {}).get('8000/tcp')
    if not bindings or not bindings[0].get('HostPort'):
        raise ConnectionError('Application port is not published yet')
    return bindings[0]['HostPort']


def main():
    if (os.environ.get('GITHUB_ACTIONS') != 'true'
            or os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted'
            or os.environ.get('ACT')):
        raise SystemExit('Application update acceptance requires a disposable GitHub-hosted runner')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', required=True)
    parser.add_argument('--updater-base', required=True)
    parser.add_argument('--sandboxd-base', required=True)
    args = parser.parse_args()
    owner = uuid.uuid4().hex[:12]
    project = 'lg-inapp-' + owner
    registry = project + '-registry'
    label_key = 'io.learngraph.inapp-test'
    env = {k: v for k, v in os.environ.items() if not k.startswith(('LEARNGRAPH_', 'COMPOSE_', 'LG_'))}
    env.update(COMPOSE_PROJECT_NAME=project)
    opener = build_opener(ProxyHandler({}))

    def docker(*command, check=True):
        if command[0] == 'compose':
            command = ('compose', '--env-file', os.devnull, *command[1:])
        result = subprocess.run(['docker', *command], env=env, capture_output=True,
                                text=True, encoding='utf-8', errors='replace', timeout=420)
        if check and result.returncode:
            raise RuntimeError(f'Docker {command[0]} failed: {result.stderr[-5000:]}')
        return result.stdout.strip()

    def container(service):
        result = docker('ps', '-q', '--filter', 'label=com.docker.compose.project=' + project,
                        '--filter', 'label=com.docker.compose.service=' + service).splitlines()
        if len(result) != 1:
            raise ConnectionError('Service is restarting: ' + service)
        return result[0]

    def wait_for(probe, message):
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline:
            try:
                value = probe()
                if value:
                    return value
            except (URLError, ConnectionError, TimeoutError):
                pass
            time.sleep(1)
        raise TimeoutError(message)

    auth = {}

    def api(method, path, data=None, *, authenticated=True):
        snapshot = docker('inspect', container('app'), check=False)
        if not snapshot:
            raise ConnectionError('Application container was replaced during inspection')
        port = published_port(json.loads(snapshot)[0])
        headers = {'Content-Type': 'application/json'}
        if authenticated and auth:
            headers['Authorization'] = 'Bearer ' + auth['access_token']
            headers['X-Workspace-Id'] = auth['default_workspace_id']
        request = Request('http://127.0.0.1:' + port + '/api/v1/' + path,
                          data=None if data is None else json.dumps(data).encode(),
                          headers=headers, method=method)
        try:
            with opener.open(request, timeout=30) as response:
                return json.load(response)
        except HTTPError as error:
            if error.code in (502, 503, 504):
                raise ConnectionError('Application is restarting') from error
            raise

    with tempfile.TemporaryDirectory(prefix=project) as temporary:
        root = Path(temporary)
        try:
            for base in (args.base, args.updater_base, args.sandboxd_base):
                docker('image', 'inspect', base)
            docker('run', '-d', '--name', registry, '--label', label_key + '=' + owner,
                   '-p', '127.0.0.1::5000', 'registry:3')
            port = json.loads(docker('inspect', registry))[0]['NetworkSettings']['Ports']['5000/tcp'][0]['HostPort']
            image = f'localhost:{port}/learngraph-{owner}'
            version = (ROOT / 'VERSION').read_text().strip()
            model = release.oci_model(ROOT, version, image, 'LearnGraph/InAppFixture')
            model['name'] = project
            for name, service in model['services'].items():
                service.setdefault('labels', {})[label_key] = owner
                service['restart'] = 'no'
                if name == 'sandboxd':
                    service['image'] = args.sandboxd_base
            for name, network in model.setdefault('networks', {}).items():
                network['name'] = project + '-' + name
                network['labels'] = {label_key: owner}
            model['networks']['default'] = {'labels': {label_key: owner}}
            for name in model['volumes']:
                model['volumes'][name] = {'labels': {label_key: owner}}
            app = model['services']['app']
            app['ports'] = [{'target': 8000, 'published': '0', 'host_ip': '127.0.0.1', 'protocol': 'tcp'}]
            app['environment']['LEARNGRAPH_ENABLE_DEMO_SEED'] = 'false'
            app['environment']['LEARNGRAPH_SANDBOX_EGRESS_NETWORK'] = project + '-learngraph-egress'
            compose = root / 'docker-compose.oci.yml'
            compose.write_text(json.dumps(model), encoding='utf-8')
            (root / 'App.Dockerfile').write_text(
                f'FROM {args.base}\nARG VERSION\nENV LEARNGRAPH_APP_VERSION=$VERSION\n'
                f'LABEL {label_key}={owner}\nLABEL org.opencontainers.image.version=$VERSION\n'
                'LABEL org.opencontainers.image.source=https://github.com/LearnGraph/InAppFixture\n'
                'RUN printf "%s" "$VERSION" > /app/VERSION\n', encoding='utf-8')
            for target in (version, 'v99.0.0'):
                docker('build', '--quiet', '-f', str(root / 'App.Dockerfile'), '-t', image + ':' + target,
                       '--build-arg', 'VERSION=' + target, str(root))
            (root / 'feed.py').write_text(FEED, encoding='utf-8')
            (root / 'Updater.Dockerfile').write_text(
                f'FROM {args.updater_base}\nLABEL {label_key}={owner}\n'
                f'LABEL org.opencontainers.image.version={version}\n'
                'COPY feed.py /opt/learngraph/acceptance_feed.py\n'
                'COPY docker-compose.oci.yml /opt/learngraph/deployment/docker-compose.oci.yml\n'
                'ENTRYPOINT ["python3", "-P", "/opt/learngraph/acceptance_feed.py"]\n', encoding='utf-8')
            docker('build', '--quiet', '-f', str(root / 'Updater.Dockerfile'),
                   '-t', image + ':' + version + '-updater', str(root))
            reference = image + ':' + version + '-compose'
            subprocess.run([sys.executable, str(ROOT / 'scripts/publish-compose.py'), '--file', str(compose),
                            '--reference', reference, '--plain-http'], env=env, check=True)
            docker('compose', '--insecure-registry', f'localhost:{port}', '-f', 'oci://' + reference,
                   'up', '--yes', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '300')
            docker('stop', registry)
            wait_for(lambda: api('GET', 'health'), 'Real application did not become healthy')
            auth.update(api('POST', 'auth/register', {'username': 'update_acceptance',
                            'display_name': 'Update acceptance', 'password': secrets.token_urlsafe(32)}))
            try:
                api('GET', 'updates/status', authenticated=False)
            except HTTPError as error:
                assert error.code == 401
            else:
                raise AssertionError('Update API accepted an unauthenticated caller')
            api('POST', 'updates/policy', {'service_enabled': True, 'auto_install': False})
            status = api('POST', 'updates/check', {})
            assert status['has_update'] and not status['deployment_error'], status
            initial = container('app')
            for service in ('app', 'egress-proxy'):
                mounts = json.loads(docker('inspect', container(service)))[0]['Mounts']
                assert all(m['Destination'] != '/var/run/docker.sock' for m in mounts)

            def write_proof(value):
                script = ("import sqlite3; from pathlib import Path; db=sqlite3.connect('/data/learngraph.db'); "
                          "db.execute('CREATE TABLE IF NOT EXISTS update_acceptance(value TEXT)'); "
                          f"db.execute('INSERT INTO update_acceptance VALUES (?)', ({value!r},)); db.commit(); "
                          "Path('/data/attachment-proof.txt').write_text('attachment retained')")
                docker('exec', container('app'), 'python', '-c', script)

            def finished(job_id, expected_version):
                status = api('GET', 'updates/status')
                job = next(j for j in status['jobs'] if j['id'] == job_id)
                if job['status'] in ('failed', 'rolled_back', 'rollback_failed'):
                    raise AssertionError(job)
                if job['status'] != 'succeeded' or job.get('maintenance_reserved'):
                    return False
                assert api('GET', 'version')['version'] == expected_version
                assert api('GET', 'health')['status'] == 'ok'
                return True

            write_proof('before update')
            job = api('POST', 'updates/jobs', {'request_id': uuid.uuid4().hex, 'version': 'v99.0.0'})
            wait_for(lambda: finished(job['id'], 'v99.0.0'), 'Application API update did not complete')
            assert container('app') != initial
            write_proof('after update')
            rollback = api('POST', 'updates/jobs', {'request_id': uuid.uuid4().hex, 'rollback_id': job['id']})
            wait_for(lambda: finished(rollback['id'], version), 'Application API rollback did not complete')
            docker('exec', container('app'), 'python', '-c',
                "import sqlite3; from pathlib import Path; "
                "assert sqlite3.connect('/data/learngraph.db').execute('SELECT value FROM update_acceptance ORDER BY rowid').fetchall() "
                "== [('before update',), ('after update',)]; "
                "assert Path('/data/attachment-proof.txt').read_text() == 'attachment retained'")
            print('PASS: real authenticated app API -> OCI sidecar update/restart/history rollback; session, database writes and attachment retained (local release images)', flush=True)
        finally:
            # Stop the producer first so a failing probe cannot race the real
            # updater recreating application containers during fixture cleanup.
            for cid in docker('ps', '-aq', '--filter', 'label=com.docker.compose.project=' + project,
                              '--filter', 'label=com.docker.compose.service=release-updater').splitlines():
                info = json.loads(docker('inspect', cid))[0]
                assert info['Config']['Labels'].get(label_key) == owner
                docker('rm', '-f', cid)
            for _ in range(10):
                owned = docker('ps', '-aq', '--filter', 'label=com.docker.compose.project=' + project).splitlines()
                if not owned:
                    break
                for cid in owned:
                    snapshot = docker('inspect', cid, check=False)
                    if not snapshot:
                        continue
                    info = json.loads(snapshot)[0]
                    assert info['Config']['Labels'].get(label_key) == owner
                    if info['State'].get('ExitCode') or info['State'].get('Health', {}).get('Status') == 'unhealthy':
                        print(docker('logs', '--tail', '50', cid, check=False), flush=True)
                    docker('rm', '-f', cid)
                time.sleep(.2)
            else:
                raise RuntimeError('Owned containers did not finish stopping')
            for kind in ('volume', 'network'):
                for name in docker(kind, 'ls', '-q', '--filter', f'label={label_key}={owner}').splitlines():
                    assert json.loads(docker(kind, 'inspect', name))[0]['Labels'].get(label_key) == owner
                    docker(kind, 'rm', name)
            info = docker('inspect', registry, check=False)
            if info and json.loads(info)[0]['Config']['Labels'].get(label_key) == owner:
                docker('rm', '-fv', registry)
            for tag in docker('image', 'ls', '--filter', f'label={label_key}={owner}',
                              '--format', '{{.Repository}}:{{.Tag}}').splitlines():
                docker('image', 'rm', tag, check=False)


if __name__ == '__main__':
    main()
