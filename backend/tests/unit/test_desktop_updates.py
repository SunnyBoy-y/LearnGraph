import sys
from types import SimpleNamespace as NS

import httpx
import pytest

from app.services import desktop_platform, desktop_shell,desktop_updates as updates


@pytest.fixture(autouse=True)
def windows_package(monkeypatch):
    monkeypatch.setattr(desktop_platform, 'runtime', lambda: desktop_platform.WINDOWS)
    architecture = updates._architecture
    monkeypatch.setattr(updates, '_architecture', lambda: 'x64' if desktop_platform.runtime() == desktop_platform.WINDOWS else architecture())
    monkeypatch.setattr(updates, '_transfer', {})
    monkeypatch.setattr(updates, '_ready', None)
    updates._cancel.clear()


def release(version,prerelease=False,*,exe=True):
    base=f'https://github.com/{updates.REPOSITORY}/releases/'
    return {'tag_name':f'v{version}','html_url':base+f'tag/v{version}','prerelease':prerelease,'draft':False,'body':'Notes',
            'assets':[{'name':f'LearnGraph-Setup-{version}-x64.exe','size':123,'browser_download_url':base+f'download/v{version}/LearnGraph-Setup-{version}-x64.exe'}] if exe else []}


def test_update_channels_do_not_offer_older_or_server_only_releases():
    rows=[release('0.8.0'),release('0.9.0rc1',True),release('0.6.0'),release('2.0.0',exe=False)]
    assert updates.choose_release(rows,'0.7.0','stable')['version']=='0.8.0'
    assert updates.choose_release(rows,'0.7.0','prerelease')['version']=='0.9.0rc1'
    assert updates.choose_release(rows,'1.0.0','stable') is None


def test_release_downloads_cannot_redirect_to_a_different_repository():
    row=release('0.8.0')
    row['assets'][0]['browser_download_url']='https://attacker.example/setup.exe'
    assert updates.choose_release([row],'0.7.0','stable') is None
    row=release('0.8.0')
    row['html_url']='javascript:alert(1)'
    assert updates.choose_release([row],'0.7.0','stable') is None


def test_checksum_cache_is_bounded_to_matching_package_assets():
    import json
    row = release('0.8.0')
    name = row['assets'][0]['name'] + '.sha256'
    checksum = {'name': name, 'browser_download_url': f'{updates.BASE}/download/v0.8.0/{name}'}
    row['assets'].append({**checksum, 'uploader': {'description': 'x' * 40000}})
    row['assets'].append({'name': 'server.tar.gz.sha256',
        'browser_download_url': f'{updates.BASE}/download/v0.8.0/server.tar.gz.sha256'})
    latest = updates.choose_release([row], '0.7.0', 'stable')
    assert latest['checksums'] == [checksum]
    assert len(json.dumps(latest).encode()) < 32768


def test_rate_limited_feed_uses_only_official_published_asset_links(monkeypatch):
    name = 'LearnGraph-Setup-0.8-x64.exe'
    path = f'/{updates.REPOSITORY}/releases/download/v0.8/{name}'
    def respond(request):
        if request.url.host == 'api.github.com':
            return httpx.Response(403)
        if request.url.path.endswith('/latest'):
            return httpx.Response(302, headers={'location': updates.BASE+'/tag/v0.8'})
        assert str(request.url) == updates.BASE+'/expanded_assets/v0.8'
        return httpx.Response(200, text=f'<a href="/wrong/repo/releases/download/v0.8/{name}"></a><a href="{path}"></a>')
    client = httpx.Client(transport=httpx.MockTransport(respond))
    monkeypatch.setattr(httpx, 'Client', lambda **kwargs: client)
    rows = updates.fetch_releases()
    assert len(rows[0]['assets']) == 1
    assert updates.choose_release(rows, 'v0.7', 'stable')['download_url'] == 'https://github.com'+path


def test_fallback_rejects_off_site_redirect(monkeypatch):
    client = httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(
        302, headers={'location': 'https://example.org/releases/tag/v1.2'})))
    monkeypatch.setattr(httpx, 'Client', lambda **kwargs: client)
    with pytest.raises(ValueError):
        updates.fetch_releases()


def test_portable_feed_rejects_wrong_tag_or_setup(monkeypatch):
    monkeypatch.setenv('LEARNGRAPH_DESKTOP_PACKAGE','portable')
    row = release('0.8')
    assert updates.choose_release([row],'v0.7','stable') is None
    name = 'LearnGraph-Portable-0.8-x64.zip'
    asset = {'name':name,'size':5,'browser_download_url':f'{updates.BASE}/download/v0.9/{name}'}
    row['assets'].append(asset)
    assert updates.choose_release([row],'v0.7','stable') is None
    asset['browser_download_url'] = f'{updates.BASE}/download/v0.8/{name}'
    assert updates.choose_release([row],'v0.7','stable')['download_url'] == asset['browser_download_url']
    assert updates.choose_release([row],'v0.8.0','stable') is None


@pytest.fixture
def native(tmp_path,monkeypatch):
    monkeypatch.setattr(desktop_shell,'enabled',lambda _:True)
    monkeypatch.setattr(desktop_shell,'_login',('login',tmp_path/'terminal-workspace'))
    return NS(workspace_id='admin-workspace',principal=NS(user_id='bootstrap-admin')),NS(app_version='0.7.0',deployment_profile='personal_desktop')


@pytest.mark.skipif(sys.platform == 'darwin', reason='Windows desktop updater')
def test_manual_checks_persist_policy_without_any_docker_update(native,monkeypatch):
    context,settings=native
    calls=[]
    monkeypatch.setattr(updates,'fetch_releases',lambda:calls.append(True) or [release('0.8.0')])
    assert updates.status(context,settings)['auto_check']
    assert updates.status(context,settings)['has_update']
    assert calls == [True]
    updates.set_policy(context,settings,'stable',False)
    assert not updates.status(context,settings)['auto_check']
    assert calls == [True]
    value=updates.status(context,settings,check=True)
    assert value['has_update'] and value['native_download'] and not value['manual_download'] and not value['auto_install']
    assert len(calls) == 2
    updates.set_policy(context,settings,'prerelease',False)
    assert updates.status(context,settings)['channel']=='prerelease'
    assert updates.status(context,settings)['latest'] is None


@pytest.mark.skipif(sys.platform == 'darwin', reason='Windows desktop updater')
def test_failed_check_keeps_existing_update_and_does_not_report_success(native,monkeypatch):
    context,settings=native
    monkeypatch.setattr(updates,'fetch_releases',lambda:[release('0.8.0')])
    updates.status(context,settings,check=True)
    def offline():raise httpx.ConnectError('synthetic offline')
    monkeypatch.setattr(updates,'fetch_releases',offline)
    result=updates.status(context,settings,check=True)
    assert result['has_update'] and result['check_error']
    settings.app_version='0.8.0'
    assert not updates.status(context,settings)['has_update']


def test_macos_only_offers_matching_dmg(native, monkeypatch):
    context, settings = native
    monkeypatch.setattr(desktop_platform, 'runtime', lambda: desktop_platform.MACOS)
    monkeypatch.setattr(updates.platform, 'machine', lambda: 'arm64')
    row = release('0.8.0')
    for arch in ('x86_64', 'arm64'):
        name = f'LearnGraph-0.8.0-macos-{arch}.dmg'
        row['assets'].append({'name': name, 'size': 123,
                              'browser_download_url': f'{updates.BASE}/download/v0.8.0/{name}'})
    monkeypatch.setattr(updates, 'fetch_releases', lambda: [row])
    result = updates.status(context, settings, check=True)
    assert result['package'] == 'dmg'
    assert result['latest']['name'] == 'LearnGraph-0.8.0-macos-arm64.dmg'


@pytest.mark.parametrize('arch', ['arm64', 'x86_64'])
def test_dmg_download_verify_and_native_install(native, monkeypatch, tmp_path, arch):
    import hashlib
    from app.services import desktop_download, desktop_install
    context, settings = native
    monkeypatch.setattr(desktop_platform, 'runtime', lambda: desktop_platform.MACOS)
    monkeypatch.setattr(updates.platform, 'machine', lambda: arch)
    monkeypatch.setattr(updates, '_transfer', {})
    monkeypatch.setattr(updates, '_ready', None)
    app = tmp_path / 'Applications/LearnGraph.app'
    interpreter = app / 'Contents/Resources/desktop-host/python/bin/python3'
    interpreter.parent.mkdir(parents=True)
    interpreter.write_bytes(b'python-fixture')
    monkeypatch.setattr(updates.sys, 'executable', str(interpreter))
    staged = []
    monkeypatch.setattr(desktop_install, 'stage_macos', lambda *args: staged.append(args))
    name = f'LearnGraph-0.8.0-macos-{arch}.dmg'
    image = b'dmg-fixture'
    row = release('0.8.0')
    row['assets'].append({'name': name, 'size': len(image), 'digest': 'sha256:' + hashlib.sha256(image).hexdigest(),
                          'browser_download_url': f'{updates.BASE}/download/v0.8.0/{name}'})
    monkeypatch.setattr(updates, 'fetch_releases', lambda: [row])
    client = httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(200, content=image)))
    monkeypatch.setattr(desktop_download.httpx, 'Client', lambda **kwargs: client)
    assert updates.status(context, settings, check=True)['native_download']
    updates._prepare(tmp_path, '0.8.0', 'stable', '0.7.0', 'dmg')
    assert updates._transfer['state'] == 'ready'
    assert staged[0][2:] == (app, '0.8.0')
    opened = []
    monkeypatch.setattr(updates.subprocess, 'Popen', lambda args, **kwargs: opened.append((args, kwargs)))
    updates.action(context, settings, '0.8.0', 'install')
    assert opened[0][0][0] == updates._ready[2].parent / 'runtime/bin/python3'
    assert opened[0][1]['start_new_session'] is True
    assert opened[0][0][4] == app
    assert updates._transfer['state'] == 'installing'
    assert updates._ready[2].read_bytes() == image


def test_range_rebuild_and_corrupt_full_fallback(tmp_path):
    import hashlib
    import os
    import zipfile
    from app.services.desktop_download import download, InvalidPackage
    unchanged = os.urandom(256 * 1024)
    (tmp_path / 'same').write_bytes(unchanged)
    path = tmp_path / 'release.zip'
    with zipfile.ZipFile(path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        archive.writestr('LearnGraph/same', unchanged)
        archive.writestr('LearnGraph/changed', b'new')
    content = path.read_bytes()
    asset = {'url': 'https://github.com/fixture', 'size': len(content), 'sha256': hashlib.sha256(content).hexdigest()}
    result = tmp_path / 'download.zip'
    def respond(request):
        span = request.headers['Range'][6:]
        start, end = map(int, span.split('-'))
        return httpx.Response(206, headers={'Content-Range': f'bytes {span}/{len(content)}'}, content=content[start:end + 1])
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        assert download(client, asset, result, tmp_path, lambda *_: None)[0] == 'delta'
        assert result.read_bytes() == content
    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(200, content=content))) as client:
        assert download(client, asset, result, tmp_path, lambda *_: None)[0] == 'full'
        asset['sha256'] = '0' * 64
        with pytest.raises(InvalidPackage):
            download(client, asset, result, tmp_path, lambda *_: None)
