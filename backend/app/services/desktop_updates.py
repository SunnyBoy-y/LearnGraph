"""Desktop release checks; never invoke the Docker updater or auto-run an EXE."""
from datetime import datetime, timezone
import json
import os
import platform
from pathlib import Path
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


def _matches(tag, name, url):
    if not isinstance(tag, str) or not re.fullmatch(r'[vV]?\d[0-9a-zA-Z.+-]{0,126}', tag):
        return False
    suffix = {
        'setup': r'(?:Setup|Installer)-v?{}-(?:x64|amd64)\.exe',
        'portable': r'Portable-v?{}-(?:x64|amd64)\.zip',
        'dmg': r'{}-macos-' + re.escape(platform.machine()) + r'\.dmg',
    }[_package()]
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
        choices.append((version, {'version': str(version), 'tag': tag, 'url': page, 'download_url': download, 'name': name,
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
            'package': _package(), 'manual_download': True, 'auto_install': False, 'has_update': bool(latest),
            'latest': latest, 'checked_at': data.get('checked_at'), 'check_error': data.get('check_error'),
            'message': '桌面安装包更新；不会调用Docker更新器。下载后由用户确认安装。', 'jobs': []}


def status(context, settings, *, check=False):
    path = _path(context, settings)
    if not _lock.acquire(blocking=False):
        return _view(_read(path), settings)
    try:
        data = _read(path)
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
        if data['channel'] != channel:
            data.pop('latest', None)
            data.pop('checked_at', None)
            data.pop('last_attempt', None)
            data.pop('check_error', None)
        if auto_check and not data['auto_check']:
            data.pop('last_attempt', None)
        data.update(channel=channel, auto_check=auto_check)
        _save(path, data)
        return _view(data, settings)
