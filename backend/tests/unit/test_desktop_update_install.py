"""Exercise native update transactions with real files and a migrated SQLite DB."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import shutil
import sqlite3
import sys
import zipfile
from types import SimpleNamespace as NS

import httpx
import pytest

from app.services import desktop_download as download, desktop_install as install, desktop_updates as updates
from app.services import desktop_platform


def pe(machine=0x8664, payload=b''):
    data = bytearray(128)
    data[:2] = b'MZ'
    data[0x3c:0x40] = (128).to_bytes(4, 'little')
    return bytes(data) + b'PE\0\0' + machine.to_bytes(2, 'little') + payload


def bundle(path, portable, machine=0x8664):
    files = {'learngraph.exe': pe(machine, b'new'), 'desktop-host/python/python.exe': pe(machine),
             'desktop-host/desktop_host.py': b'host', 'desktop-host/ui/index.html': b'new UI',
             'desktop-host/VERSION': b'v0.8.0'}
    if portable:
        files['learngraph.portable'] = b'portable'
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as archive:
        for name, value in files.items():
            archive.writestr('LearnGraph/' + name, value)


@pytest.mark.parametrize('portable,kind', [(True, 'zip'), (False, 'zip'), (False, 'exe')])
@pytest.mark.parametrize('outcome', ['healthy', 'before_publish', 'after_publish'])
def test_transaction_retains_data_and_rolls_back_failed_migration(tmp_path, monkeypatch, portable, kind, outcome):
    from app.core.sqlite_layout import convert, inspect_layout
    healthy = outcome == 'healthy'
    root = tmp_path / ('portable' if portable else 'program')
    profile = root / 'LearnGraphData' if portable else tmp_path / 'profile'
    profile.mkdir(parents=True)
    (root / 'desktop-host/python').mkdir(parents=True)
    (root / 'learngraph.exe').write_bytes(pe(payload=b'old'))
    (root / 'desktop-host/python/python.exe').write_bytes(pe())
    (root / 'desktop-host/stale.txt').write_text('old-only')
    (root / 'desktop-host/VERSION').write_text('v0.7.0')
    (profile / 'attachment.txt').write_text('keep attachment')
    (root / 'custom.txt').write_text('user file')
    if portable:
        (root / 'learngraph.portable').touch()
    with closing(sqlite3.connect(profile / 'learngraph.db')) as db:
        db.execute('create table sentinel (value text)')
        db.execute("insert into sentinel values ('keep conversation')")
        db.execute('pragma user_version=1')
        db.commit()
    job = (root if portable else root.parent) / '.learngraph-update-fixture'
    job.mkdir()
    package = job / 'LearnGraph-Portable-0.8.0-x64.zip'
    bundle(package, portable)
    stage = job / 'staged'
    stage.mkdir()
    install.extract(package, stage, '0.8.0', portable)
    if kind == 'exe':
        package = job / 'LearnGraph-Setup-0.8.0-x64.exe'
        package.write_bytes(b'NSIS fixture')
        def native_setup(args, **kwargs):
            assert args == install.subprocess.list2cmdline([str(package), '/UPDATE']) + ' /D=' + str(root.parent)
            assert kwargs['executable'] == str(package)
            shutil.rmtree(root)
            shutil.copytree(stage, root)
        monkeypatch.setattr(install.subprocess, 'run', native_setup)
    calls = []
    def launch(target):
        calls.append(target)
        if len(calls) == 1:
            def prepare(staged, *_):
                with closing(sqlite3.connect(staged)) as db:
                    db.execute('pragma user_version=2')
                    db.commit()
                if outcome == 'before_publish':
                    raise OSError('injected migration failure')
            if outcome == 'before_publish':
                with pytest.raises(OSError, match='injected'):
                    convert(profile / 'learngraph.db', prepare)
            else:
                convert(profile / 'learngraph.db', prepare)
                with closing(sqlite3.connect(profile / 'learngraph.db')) as db, db:
                    db.execute("insert into sentinel values ('new conversation')")
            if healthy:
                (profile / 'startup.log').write_text('workspace visible\n')
        return NS(poll=lambda: None if healthy or len(calls) > 1 else 1)
    monkeypatch.setattr(install, 'launch', launch)
    monkeypatch.setattr(install, 'wait_for_exit', lambda _: None)
    monkeypatch.setattr(install, 'stop_application', lambda *_: None)
    registry = []
    monkeypatch.setattr(install, 'update_registry', lambda _, value: registry.append(value))
    monkeypatch.setattr(install.sys, 'argv', ['install.py', str(root), str(profile), str(package),
        download.sha256(package), '0.8.0', '111', '222'])
    if healthy:
        install.main()
        assert (root / 'learngraph.exe').read_bytes().endswith(b'new')
        assert not (root / 'desktop-host/stale.txt').exists()
        assert (job / 'completed').is_file()
    elif outcome == 'after_publish':
        with pytest.raises(RuntimeError, match='Database upgraded'):
            install.main()
        assert (root / 'learngraph.exe').read_bytes().endswith(b'new')
        assert len(calls) == 1
    else:
        with pytest.raises(RuntimeError, match='failed to start'):
            install.main()
        assert (root / 'learngraph.exe').read_bytes().endswith(b'old')
        assert (root / 'desktop-host/stale.txt').read_text() == 'old-only'
        assert len(calls) == 2
    published = outcome != 'before_publish'
    assert bool(inspect_layout(profile / 'learngraph.db')) == published
    assert not list((profile / 'update-backups').glob('*.db'))
    assert not (job / 'before.db').exists()
    assert (profile / 'learngraph.db.shards' / 'original.db').exists() == published
    with closing(sqlite3.connect(profile / 'learngraph.db')) as db:
        assert db.execute('select value from sentinel').fetchone() == ('keep conversation',)
        assert db.execute('pragma user_version').fetchone() == (2 if published else 1,)
        assert db.execute('select count(*) from sentinel').fetchone() == (2 if published else 1,)
    assert (profile / 'attachment.txt').read_text() == 'keep attachment'
    if portable:
        assert (root / 'custom.txt').read_text() == 'user file'
    elif healthy:
        assert registry[-1] == '0.8.0'
    elif kind == 'exe' and not published:
        assert registry[-1] == '0.7.0'


def test_checksum_sidecar_keeps_rate_limited_release_download_inside_app(tmp_path):
    body = b'official release bytes'
    name = 'LearnGraph-Setup-0.8.0-x86.exe'
    url = f'https://github.com/SunnyBoy-y/LearnGraph/releases/download/v0.8.0/{name}'
    checksum = hashlib.sha256(body).hexdigest()
    requests = []
    def respond(request):
        requests.append(str(request.url))
        return httpx.Response(200, content=(checksum + '  ' + name + '\n').encode() if request.url.path.endswith('.sha256') else body)
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        asset = download.resolve_asset(client, {'name': name, 'url': url, 'size': None, 'sha256': None},
            [{'name': name + '.sha256', 'browser_download_url': url + '.sha256'}])
        assert download.download(client, asset, tmp_path / name, None, lambda *_: None) == ('full', len(body))
    assert asset['sha256'] == checksum
    assert requests == [url + '.sha256', url, url]
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        with pytest.raises(download.InvalidPackage, match='no published SHA-256'):
            download.resolve_asset(client, {'name': name, 'url': url, 'size': None, 'sha256': None}, [])


def test_32bit_process_cannot_select_64bit_packages_even_on_amd64_windows(monkeypatch):
    monkeypatch.setattr(desktop_platform, 'runtime', lambda: desktop_platform.WINDOWS)
    monkeypatch.setattr(updates.platform, 'machine', lambda: 'AMD64')
    monkeypatch.setattr(updates.struct, 'calcsize', lambda _: 4)
    for kind, name in [('setup', 'LearnGraph-Setup-0.8.0-x86.exe'), ('portable', 'LearnGraph-Portable-0.8.0-x86.zip')]:
        assert updates._matches('v0.8.0', name, f'{updates.BASE}/download/v0.8.0/{name}', kind)
        wrong = name.replace('-x86.', '-x64.')
        assert not updates._matches('v0.8.0', wrong, f'{updates.BASE}/download/v0.8.0/{wrong}', kind)


def test_wrong_architecture_rejected_before_touching_program(tmp_path):
    package = tmp_path / 'release.zip'
    bundle(package, False, 0x14c)
    stage, root = tmp_path / 'staged', tmp_path / 'program'
    stage.mkdir()
    (root / 'desktop-host/python').mkdir(parents=True)
    for name in ('learngraph.exe', 'desktop-host/python/python.exe'):
        (root / name).write_bytes(pe())
    install.extract(package, stage, '0.8.0', False)
    with pytest.raises(ValueError, match='architecture differs'):
        install.verify_stage(package, stage, '0.8.0', False, root)
    assert (root / 'learngraph.exe').read_bytes() == pe()


@pytest.mark.parametrize('name', ['LearnGraph/LearnGraphData/learngraph.db', 'LearnGraph/../profile/key', 'LearnGraph/desktop-host/evil:stream'])
def test_portable_update_cannot_overwrite_data_or_escape_stage(tmp_path, name):
    package = tmp_path / 'bad.zip'
    with zipfile.ZipFile(package, 'w') as archive:
        archive.writestr(name, b'bad')
    with pytest.raises(ValueError):
        install.extract(package, tmp_path / 'stage', '0.8.0', True)


def test_ready_download_resumes_and_completed_job_is_cleaned(tmp_path, monkeypatch):
    root = tmp_path / 'program'
    root.mkdir()
    profile = tmp_path / 'profile'
    profile.mkdir()
    job = tmp_path / '.learngraph-update-fixture'
    job.mkdir()
    name = 'LearnGraph-Setup-0.8.0-x64.exe'
    (job / name).write_bytes(b'exe')
    (profile / 'desktop-update-job.json').write_text(json.dumps({
        'root': str(root), 'job': job.name, 'name': name, 'version': '0.8.0', 'tag': 'v0.8.0',
        'sha256': hashlib.sha256(b'exe').hexdigest(), 'kind': 'setup', 'package': 'setup',
        'url': f'{updates.BASE}/download/v0.8.0/{name}'}))
    monkeypatch.setattr(updates, '_program_root', lambda: root)
    monkeypatch.setattr(updates, '_package', lambda: 'setup')
    monkeypatch.setattr(updates, '_architecture', lambda: 'x64')
    monkeypatch.setattr(updates, '_transfer', {})
    monkeypatch.setattr(updates, '_ready', None)
    updates._resume(profile, '0.7.0')
    assert updates._transfer['state'] == 'ready'
    assert updates._ready[2] == job / name
    (job / 'completed').touch()
    updates._resume(profile, '0.8.0')
    assert not job.exists() and not (profile / 'desktop-update-job.json').exists()


@pytest.mark.skipif(sys.platform != 'win32', reason='Windows native update mutex')
def test_native_updater_serializes_each_portable_installation(tmp_path):
    with install.update_lock(tmp_path):
        with pytest.raises(RuntimeError, match='already running'):
            with install.update_lock(tmp_path):
                pytest.fail('A second update must not start')
    with install.update_lock(tmp_path):
        pass
