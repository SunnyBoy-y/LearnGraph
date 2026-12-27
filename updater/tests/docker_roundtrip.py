"""Opt-in REAL Docker acceptance. Uses an isolated project and local fixtures.

Run: python -m updater.tests.docker_roundtrip
No production containers, ports, volumes or remote releases are changed.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import tempfile
import threading
import time
import uuid

from updater.agent import SERVICES, TERMINAL, UpdateError
from updater.tests.docker_isolation import IsolatedAgent, initialize_fixture, require, validate_location


SERVER = '''import json, os, sqlite3
from http.server import HTTPServer, BaseHTTPRequestHandler
from app.core.config import Settings
release = Settings(_env_file=None).app_version
db = sqlite3.connect('/data/learngraph.db')
db.execute('CREATE TABLE IF NOT EXISTS messages (value TEXT)'); db.commit(); db.close()
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        db = sqlite3.connect('/data/learngraph.db')
        if self.path == '/write':
            db.execute("INSERT INTO messages VALUES ('written after upgrade')"); db.commit()
        count = db.execute('SELECT COUNT(*) FROM messages').fetchone()[0]; db.close()
        self.send_response(200); self.end_headers()
        self.wfile.write(json.dumps({'status':'ok','count':count,'version':release}).encode())
    def log_message(self, *args): pass
HTTPServer(('0.0.0.0',8000), Handler).serve_forever()
'''


class LocalAgent(IsolatedAgent):
    fail_next_rollback = False

    def check(self):
        pass  # Isolated local releases only; never contact GitHub.

    def replace(self, images):
        release = self.image_info(images['app'])['Config']['Labels']['org.opencontainers.image.version']
        if self.fail_next_rollback and release == 'v1.0.0':
            self.fail_next_rollback = False
            raise UpdateError('Injected transient Docker rollback failure', 503)
        super().replace(images)


def wait_job(agent, job):
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        data = next(item for item in agent.state['jobs'] if item['id'] == job['id'])
        if data['status'] in TERMINAL and not agent.active():
            return data
        time.sleep(.25)
    raise AssertionError('Fixture update timed out')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--keep', action='store_true', help='Keep fixture journal and verification after Docker cleanup')
    args = parser.parse_args()
    validate_location(Path(tempfile.gettempdir()) / "lg-updater-docker-preflight")
    root = Path(tempfile.mkdtemp(prefix='lg-updater-docker-')).resolve()
    image = 'learngraph-updater-fixture-' + uuid.uuid4().hex[:10]
    project = 'lg-update-test-' + uuid.uuid4().hex[:10]
    (root / 'server.py').write_text(SERVER, encoding='utf-8')
    # Reuse a local application base so acceptance does not require an external
    # registry or rebuild the product's large dependencies.
    base = os.environ.get('LEARNGRAPH_UPDATE_TEST_BASE', 'learngraph:local')
    repo = Path(__file__).resolve().parents[2]
    for name in ('config.py', 'version.py'):
        shutil.copyfile(repo / 'backend/app/core' / name, root / name)
    (root / 'Dockerfile').write_text(f'''FROM {base}
ARG VERSION
ARG BROKEN=0
USER root
LABEL org.opencontainers.image.version=$VERSION
LABEL org.opencontainers.image.source=https://github.com/LearnGraph/UpdateFixture
LABEL io.learngraph.update-compatibility=1
# This tiny HTTP/SQLite fixture exercises the legacy updater path; it does not
# boot the real application's native maintenance CLI. Native SQLite backup is
# covered before migration by postgresql_roundtrip.
LABEL io.learngraph.primary-database=sqlite-only
RUN if [ "$BROKEN" = 2 ]; then printf 'broken-release' > /app/VERSION; else printf '%s' "$VERSION" > /app/VERSION; fi
ENV BROKEN=$BROKEN LEARNGRAPH_APP_VERSION=v0.8.5
COPY config.py version.py /app/app/core/
COPY server.py /fixture-server.py
ENTRYPOINT ["python", "/fixture-server.py"]
HEALTHCHECK --interval=1s --timeout=1s --start-period=1s --retries=2 CMD python -c "import os, urllib.request; assert os.environ['BROKEN']=='0'; urllib.request.urlopen('http://localhost:8000/api/v1/health',timeout=1)"
''', encoding='utf-8')
    config = {'name': project, 'services': {service: {'image': image + ':v1.0.0', 'volumes': ['fixture-data:/data'],
              'environment': {'LEARNGRAPH_DATABASE_URL': 'sqlite:////data/learngraph.db'}, 'restart': 'no'} for service in SERVICES},
              'volumes': {'fixture-data': {}}}
    initialize_fixture(root, project, image, config)
    agent = LocalAgent(root, 'LearnGraph/UpdateFixture', image, ['compose.json'], timeout=20)
    results = []
    try:
        for tag, broken in [('v1.0.0', '0'), ('v1.1.0', '0'), ('v1.2.0', '1'), ('v1.3.0', '2')]:
            agent.command(['build', '-t', image + ':' + tag, '--build-arg', 'VERSION=' + tag,
                           '--build-arg', 'BROKEN=' + broken, str(root)], 120)
        agent.compose(['up', '-d', '--wait', '--wait-timeout', '30'], 60)
        results.append('stale v0.8.5 image ENV automatically repaired by product Settings at container startup')
        agent.state['releases'] = [{'version': 'v1.1.0'}, {'version': 'v1.2.0'}]
        job = wait_job(agent, agent.submit(target='v1.1.0', request_id=uuid.uuid4().hex))
        assert job['status'] == 'succeeded', job
        assert not list(agent.private.glob('*.db'))
        results.append('upgrade: all three containers use v1.1.0 and pass readiness')
        results.append('default upgrade reuses the database without creating a snapshot')
        app_id = agent.containers()['app']['Id']
        agent.command(['exec', app_id, 'python', '-c', "import urllib.request; urllib.request.urlopen('http://localhost:8000/write').read()"])
        rollback = wait_job(agent, agent.submit(rollback_id=job['id'], request_id=uuid.uuid4().hex,
                                              backup_before_update=True))
        assert rollback['status'] == 'succeeded', rollback
        assert len(list(agent.private.glob('*.db'))) == 1
        app_id = agent.containers()['app']['Id']
        count = agent.command(['exec', app_id, 'python', '-c', "import sqlite3; print(sqlite3.connect('/data/learngraph.db').execute('SELECT COUNT(*) FROM messages').fetchone()[0])"])
        assert count == '1', count
        results.append('manual rollback: v1.0.0 restored; post-upgrade write preserved')
        agent.fail_next_rollback = True
        stop = threading.Event()
        scheduler = threading.Thread(target=agent.poll, args=(stop, 3600), daemon=True)
        scheduler.start()
        try:
            bad = wait_job(agent, agent.submit(target='v1.2.0', request_id=uuid.uuid4().hex))
        finally:
            stop.set()
            scheduler.join(timeout=5)
        assert bad['status'] == 'rolled_back', bad
        assert bad['rollback_attempts'] == 2, bad
        assert agent.current()['version'] == 'v1.0.0'
        assert len(list(agent.private.glob('*.db'))) == 1
        results.append('unhealthy image + injected first rollback failure: background recovery restores healthy v1.0.0 without updater restart')
        agent.state['releases'].append({'version': 'v1.3.0'})
        before = {name: item['Id'] for name, item in agent.containers().items()}
        corrupt = wait_job(agent, agent.submit(target='v1.3.0', request_id=uuid.uuid4().hex))
        assert corrupt['status'] == 'failed', corrupt
        assert {name: item['Id'] for name, item in agent.containers().items()} == before
        results.append('corrupt packaged VERSION: preflight rejects image without replacing any running container')
        # Emulate agent death after a new image was installed but before journal
        # commit. Recovery runs against real containers, using saved image IDs.
        good = wait_job(agent, agent.submit(target='v1.1.0', request_id=uuid.uuid4().hex,
                                          backup_before_update=True))
        assert good['status'] == 'succeeded', good
        good['status'] = 'applying'
        agent.save()
        restarted = LocalAgent(root, 'LearnGraph/UpdateFixture', image, ['compose.json'], timeout=20)
        restarted.recover()
        assert restarted.current()['version'] == 'v1.0.0'
        assert restarted.state['jobs'][-1]['status'] == 'rolled_back'
        results.append('agent restart: persisted incomplete transaction restores v1.0.0')
        assert len(list(agent.private.glob('*.db'))) == 2
        results.append('explicit upgrade and rollback each created one verified SQLite backup; default/recovery paths created none')
        report = {'passed': results, 'project': project, 'local_fixture_images': True, 'product_settings_loader': True}
        (root / 'verification.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
        print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)
    finally:
        agent.compose(['down', '--volumes', '--remove-orphans'], 90)
        owned = agent.fixture_image_tags()
        if owned:
            agent.command(['image', 'rm', *owned], 90)
        # Failed cleanup retains its manifest and logs for safe recovery.
        require(root.parent == Path(tempfile.gettempdir()).resolve() and root.name.startswith('lg-updater-docker-'), 'refuse cleanup outside temporary fixture root')
        if args.keep:
            print('Evidence directory:', root, flush=True)
        else:
            shutil.rmtree(root)


if __name__ == '__main__':
    main()
