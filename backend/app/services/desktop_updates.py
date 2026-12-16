"""Desktop release checks; native downloads and user-confirmed installation."""
from datetime import datetime, timezone
import json
import os
import platform
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace as NS
import re

import httpx
from packaging.version import InvalidVersion, Version

from app.core.errors import AppError
from app.services import desktop_platform, desktop_shell

from app.services.github_releases import BASE, CHECK_INTERVAL, REPOSITORY, fetch_releases

_lock = threading.Lock()


def _path(context, settings):
    runtime = NS(settings=settings, workspace_id=context.workspace_id, actor_id=context.principal.user_id,
                 extensions=NS(principal=context.principal))
    if not desktop_shell.enabled(runtime):
        raise AppError(403, 'desktop_update_unavailable', '只有本机桌面工作区可以管理桌面更新')
    return desktop_shell._login[1].parent / 'desktop-updates.json'


def _read(path):
    if path.resolve() != path:
        raise AppError(409, 'desktop_update_redirected', '桌面更新配置目录已被重定向')
    data = {}
    if path.is_file():
        try:
            with path.open('rb') as f:
                raw = f.read(32769)
            data = json.loads(raw) if len(raw) <= 32768 else {}
        except (OSError, ValueError):
            data = {}
    if not isinstance(data, dict):
        data = {}
    data['channel'] = data.get('channel') if data.get('channel') in {'stable', 'prerelease'} else 'stable'
    data['auto_check'] = data.get('auto_check', True) is True
    return data


def _save(path, data):
    if path.resolve() != path:
        raise AppError(409, 'desktop_update_redirected', '桌面更新配置目录已被重定向')
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent,
                                         prefix='.desktop-update-', suffix='.tmp', delete=False) as f:
            temporary = Path(f.name)
            json.dump(data, f, ensure_ascii=False)
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _package():
    if desktop_platform.runtime() == desktop_platform.MACOS:
        return 'dmg'
    return 'portable' if os.environ.get('LEARNGRAPH_DESKTOP_PACKAGE') == 'portable' else 'setup'


def _matches(tag, name, url, package=None):
    if not isinstance(tag, str) or not re.fullmatch(r'[vV]?\d[0-9a-zA-Z.+-]{0,126}', tag):
        return False
    suffix = {
        'setup': r'(?:Setup|Installer)-v?{}-(?:x64|amd64)\.exe',
        'portable': r'Portable-v?{}-(?:x64|amd64)\.zip',
        'dmg': r'{}-macos-' + re.escape(platform.machine()) + r'\.dmg',
    }[package or _package()]
    pattern = 'LearnGraph-' + suffix.format(re.escape(tag.lstrip('vV')))
    return bool(isinstance(name, str) and re.fullmatch(pattern, name, re.I | re.ASCII)
                and url == f'{BASE}/download/{tag}/{name}')


def choose_release(releases, current, channel):
    try:
        installed = Version(current.lstrip('v'))
    except InvalidVersion:
        return None
    choices = []
    for release in releases if isinstance(releases, list) else []:
        if not isinstance(release, dict) or release.get('draft'):
            continue
        tag = release.get('tag_name')
        if not isinstance(tag, str) or len(tag) > 128:
            continue
        try:
            version = Version(tag.lstrip('v'))
        except InvalidVersion:
            continue
        prerelease = release.get('prerelease') is True or version.is_prerelease or version.is_devrelease
        if channel == 'stable' and prerelease or version <= installed:
            continue
        page = release.get('html_url')
        if page != f'{BASE}/tag/{tag}':
            continue
        assets = release.get('assets')
        download = None
        for asset in assets if isinstance(assets, list) else []:
            if not isinstance(asset, dict):
                continue
            name = asset.get('name')
            if not release.get('fallback') and (type(asset.get('size')) is not int or asset['size'] <= 0):
                continue
            if asset.get('state', 'uploaded') == 'uploaded' and _matches(tag, name, asset.get('browser_download_url')):
                download = asset['browser_download_url']
                break
        if not download:
            continue
        # Only a digest obtained from the official release API authorizes installation.
        packages = {}
        for item in assets:
            if not isinstance(item, dict) or item.get('state', 'uploaded') != 'uploaded':
                continue
            digest = item.get('digest')
            size = item.get('size')
            if (not isinstance(digest, str) or not re.fullmatch('sha256:[0-9a-f]{64}', digest)
                    or type(size) is not int or not 0 < size <= 2**31):
                continue
            for kind in (['portable', 'setup'] if _package() == 'setup' else [_package()]):
                if _matches(tag, item.get('name'), item.get('browser_download_url'), kind):
                    packages[kind] = {'name': item['name'], 'url': item['browser_download_url'],
                                      'size': size, 'sha256': digest[7:]}
        choices.append((version, {'packages': packages,'version': str(version), 'tag': tag, 'url': page, 'download_url': download, 'name': name,
            'notes': str(release.get('body') or '')[:4000], 'published_at': release.get('published_at'),
            'prerelease': prerelease}))
    return max(choices, key=lambda item: item[0])[1] if choices else None


def _view(data, settings):
    latest = data.get('latest')
    try:
        valid = (isinstance(latest, dict) and Version(latest['version']) > Version(settings.app_version.lstrip('v'))
                 and _matches(latest.get('tag'), latest.get('name'), latest.get('download_url'))
                 and latest.get('url') == f"{BASE}/tag/{latest['tag']}"
                 and Version(latest['version']) == Version(latest['tag'])
                 and (data['channel'] != 'stable' or not latest.get('prerelease')))
    except (InvalidVersion, KeyError, TypeError):
        valid = False
    latest = latest if valid else None
    return {'enabled': True, 'runtime_mode': 'desktop', 'current': {'version': settings.app_version},
            'repository': REPOSITORY, 'channel': data['channel'], 'auto_check': data['auto_check'],
            'package': _package(), 'manual_download': True, 'native_download': bool(latest and latest.get('packages')),
            'transfer': dict(_transfer), 'auto_install': False, 'has_update': bool(latest),
            'latest': latest, 'checked_at': data.get('checked_at'), 'check_error': data.get('check_error'),
            'message': '下载并校验后，由你确认安装。', 'jobs': []}


def status(context, settings, *, check=False):
    path = _path(context, settings)
    if not _lock.acquire(blocking=False):
        return _view(_read(path), settings)
    try:
        data = _read(path)
        if _transfer.get('state') in ('downloading', 'ready', 'installing'):
            return _view(data, settings)
        try:
            due = (data.get('package') != _package() or data.get('installed') != settings.app_version
                   or not 0 <= time.time() - float(data.get('last_attempt', 0)) < CHECK_INTERVAL)
        except (ValueError, TypeError):
            due = True
        if check or data['auto_check'] and due:
            data.update(last_attempt=time.time(), package=_package(), installed=settings.app_version)
            try:
                rows = fetch_releases()
                if rows and rows[0].get('fallback') and data['channel'] == 'prerelease':
                    raise ValueError('Prerelease feed unavailable')
                latest = choose_release(rows, settings.app_version, data['channel'])
                if rows and rows[0].get('fallback') and not latest and Version(rows[0]['tag_name']) > Version(settings.app_version):
                    raise ValueError('Desktop asset not published yet')
                data['latest'] = latest
                data['checked_at'] = datetime.now(timezone.utc).isoformat()
                data['check_error'] = None
            except (httpx.HTTPError, ValueError, TypeError):
                data['check_error'] = '暂时无法读取GitHub桌面版本；保留当前版本，可稍后重试。'
            _save(path, data)
        return _view(data, settings)
    finally:
        _lock.release()


def set_policy(context, settings, channel, auto_check):
    path = _path(context, settings)
    with _lock:
        data = _read(path)
        if _transfer.get('state') in ('downloading', 'ready', 'installing'):
            raise AppError(409, 'update_busy', '请先完成当前更新')
        if data['channel'] != channel:
            _transfer.clear()
            data.pop('latest', None)
            data.pop('checked_at', None)
            data.pop('last_attempt', None)
            data.pop('check_error', None)
        if auto_check and not data['auto_check']:
            data.pop('last_attempt', None)
        data.update(channel=channel, auto_check=auto_check)
        _save(path, data)
        return _view(data, settings)

_transfer = {}
_ready = None


def _prepare(profile, version, channel, installed, package):
    from app.services.desktop_download import download
    global _ready
    job = None
    try:
        latest = choose_release(fetch_releases(), installed, channel)
        if not latest or latest['version'] != version or not latest['packages']:
            raise ValueError('Release changed')
        root = Path(sys.executable).resolve().parents[2]
        kind = package
        if package == 'setup' and root.name == 'program' and 'portable' in latest['packages']:
            kind = 'portable'
        asset = latest['packages'][kind]
        if package == 'portable' and profile != root / 'LearnGraphData':
            raise ValueError('Unexpected portable profile')
        folder = root.parent if package == 'setup' and kind == 'portable' else profile
        job = Path(tempfile.mkdtemp(prefix='.learngraph-update-', dir=folder))
        path = job / asset['name']

        def report(mode, received, total):
            _transfer.update(mode=mode, received=received, total=total, size=asset['size'])

        with httpx.Client(follow_redirects=True, timeout=30) as client:
            mode, total = download(client, asset, path, root if kind == 'portable' else None, report)
        if package != 'dmg':
            runtime = Path(sys.executable).parent
            # The currently running Python locks its own DLLs until the host exits.
            shutil.copytree(runtime, job / 'runtime', ignore=shutil.ignore_patterns(
                'site-packages', 'Scripts', '__pycache__', 'test', 'tests'))
            shutil.copyfile(Path(__file__).with_name('desktop_install.py'), job / 'install.py')
            if kind == 'portable':
                from app.services.desktop_install import extract
                stage = job / 'staged'
                stage.mkdir()
                extract(path, stage, version, package == 'portable')
        _ready = (root, profile, path, asset['sha256'], version)
        _transfer.update(state='ready', mode=mode, received=total, total=total, kind=kind)
    except Exception:
        if job:
            shutil.rmtree(job, ignore_errors=True)
        _transfer.update(state='failed', error='下载或校验失败，请重新检查更新，或下载完整包。')


def action(context, settings, version, operation):
    global _ready
    path = _path(context, settings)
    with _lock:
        data = _read(path)
        latest = _view(data, settings)['latest']
        if not latest or latest['version'] != version:
            raise AppError(409, 'update_changed', '版本已变化，请重新检查更新')
        if operation == 'download':
            if _transfer.get('state') in ('downloading', 'ready', 'installing'):
                return _view(data, settings)
            _transfer.clear()
            _transfer.update(state='downloading', version=version)
            threading.Thread(target=_prepare, args=(path.parent, version, data['channel'], settings.app_version,
                                                   _package()), daemon=True).start()
        elif _transfer.get('state') == 'ready' and _ready and _ready[-1] == version and _ready[1] == path.parent:
            root, profile, package, digest, _ = _ready
            if operation == 'cancel':
                shutil.rmtree(package.parent, ignore_errors=True)
                _ready = None
                _transfer.clear()
            else:
                from app.services.desktop_download import sha256
                if sha256(package) != digest:
                    raise AppError(409, 'invalid_download', '更新文件已变化，请取消后重新下载')
                if _package() == 'dmg':
                    subprocess.run(['/usr/bin/open', str(package)], check=True)
                    _transfer.update(state='opened')
                else:
                    job = package.parent
                    subprocess.Popen([job / 'runtime/python.exe', '-I', '-B', job / 'install.py', root, profile,
                                      package, digest, version, str(os.getppid()), str(os.getpid())],
                                     cwd=job, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
                    _transfer.update(state='installing')
                    print('{"event":"quit-for-update"}', flush=True)
        else:
            raise AppError(409, 'update_not_ready', '请先下载更新')
        return _view(data, settings)
