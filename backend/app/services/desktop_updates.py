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
import struct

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


def _architecture():
    # platform.machine() reports AMD64 for a 32-bit process on 64-bit Windows.
    if desktop_platform.runtime() == desktop_platform.MACOS:
        return {'aarch64': 'arm64', 'amd64': 'x86_64'}.get(platform.machine().lower(), platform.machine().lower())
    return 'x86' if struct.calcsize('P') == 4 else 'x64'


def _matches(tag, name, url, package=None):
    if not isinstance(tag, str) or not re.fullmatch(r'[vV]?\d[0-9a-zA-Z.+-]{0,126}', tag):
        return False
    arch = r'(?:x86|ia32|win32)' if _architecture() == 'x86' else r'(?:x64|amd64)'
    suffix = {
        'setup': r'(?:Setup|Installer)-v?{}-' + arch + r'\.exe',
        'portable': r'Portable-v?{}-' + arch + r'\.zip',
        'dmg': r'{}-macos-' + re.escape(_architecture()) + r'\.dmg',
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
        # Resolve missing API metadata from published checksum sidecars in-process.
        # Never turn an unavailable digest into an unchecked browser download.
        packages = {}
        for item in assets:
            if not isinstance(item, dict) or item.get('state', 'uploaded') != 'uploaded':
                continue
            digest = item.get('digest')
            size = item.get('size')
            for kind in (['portable', 'setup'] if _package() == 'setup' else [_package()]):
                if _matches(tag, item.get('name'), item.get('browser_download_url'), kind):
                    packages[kind] = {'name': item['name'], 'url': item['browser_download_url'],
                                      'size': size if type(size) is int and 0 < size <= 2**31 else None,
                                      'sha256': digest[7:] if isinstance(digest, str) and re.fullmatch('sha256:[0-9a-fA-F]{64}', digest) else None}
        checksum_names = {item['name'] + '.sha256' for item in packages.values()} | {'SHA256SUMS'}
        checksums = [{'name': item['name'], 'browser_download_url': item['browser_download_url']}
                     for item in assets if isinstance(item, dict) and
                     isinstance(item.get('name'), str) and
                     item['name'] in checksum_names and
                     item.get('browser_download_url') == f"{BASE}/download/{tag}/{item['name']}" and
                     re.fullmatch(r'[a-zA-Z0-9_.+-]+', item['name'])]
        choices.append((version, {'packages': packages, 'checksums': checksums, 'version': str(version), 'tag': tag, 'url': page, 'download_url': download, 'name': name,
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
            'package': _package(), 'architecture': _architecture(), 'manual_download': False, 'native_download': bool(latest and latest.get('packages')),
            'transfer': dict(_transfer), 'auto_install': False, 'has_update': bool(latest),
            'latest': latest, 'checked_at': data.get('checked_at'), 'check_error': data.get('check_error'),
            'message': '下载并校验后，由你确认安装。', 'jobs': []}


def status(context, settings, *, check=False):
    path = _path(context, settings)
    if not _lock.acquire(blocking=False):
        return _view(_read(path), settings)
    try:
        data = _read(path)
        if not _transfer:
            _resume(path.parent, settings.app_version)
        if _transfer.get('state') in ('downloading', 'ready', 'installing'):
            return _view(data, settings)
        try:
            due = (data.get('package') != _package() or data.get('architecture') != _architecture() or data.get('installed') != settings.app_version
                   or not 0 <= time.time() - float(data.get('last_attempt', 0)) < CHECK_INTERVAL)
        except (ValueError, TypeError):
            due = True
        if check or data['auto_check'] and due:
            data.update(last_attempt=time.time(), package=_package(), architecture=_architecture(), installed=settings.app_version)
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
_cancel = threading.Event()


def _forget_job(profile):
    try:
        (profile / 'desktop-update-job.json').unlink(missing_ok=True)
    except OSError:
        # A read-only or quarantined journal must not keep cancellation busy.
        pass


def _resume(profile, installed):
    """Retain a verified ready download across restarts; clean completed jobs."""
    global _ready
    journal = profile / 'desktop-update-job.json'
    try:
        if not journal.is_file() or journal.resolve() != journal or journal.stat().st_size > 32768:
            return
        saved = json.loads(journal.read_text(encoding='utf-8'))
        root = _program_root()
        folder = root if _package() == 'portable' else root.parent
        job = folder / saved['job']
        package = job / saved['name']
        if (not re.fullmatch(r'\.learngraph-update-[a-zA-Z0-9_-]+', saved['job']) or
                job.resolve() != job or str(root) != saved['root'] or saved['package'] != _package() or
                not re.fullmatch(r'[0-9a-f]{64}', saved['sha256']) or
                not _matches(saved['tag'], saved['name'], saved['url'], saved['kind'])):
            return
        if (job / 'completed').is_file():
            shutil.rmtree(job, ignore_errors=True)
            if not job.exists():
                journal.unlink(missing_ok=True)
        elif (job / 'error.log').is_file():
            _transfer.update(state='failed', version=saved['version'],
                             error='上次更新未完成。请查看安装目录中的更新错误日志，然后在应用内重试。')
        elif package.is_file() and Version(saved['version']) > Version(installed.lstrip('vV')):
            _ready = (root, profile, package, saved['sha256'], saved['version'])
            _transfer.update(state='ready', version=saved['version'], kind=saved['kind'])
    except (OSError, ValueError, TypeError, KeyError):
        return


def _program_root():
    executable = Path(sys.executable).resolve()
    if _package() == 'dmg':
        for parent in executable.parents:
            if parent.suffix == '.app':
                return parent
        raise ValueError('The update must run from an installed app bundle')
    return executable.parents[2]


def _prepare(profile, version, channel, installed, package):
    from app.services.desktop_download import download, resolve_asset
    global _ready
    job = None
    try:
        latest = choose_release(fetch_releases(), installed, channel)
        if not latest or latest['version'] != version or not latest['packages']:
            raise ValueError('Release changed')
        root = _program_root()
        kind = package
        if package == 'setup' and root.name == 'program' and 'portable' in latest['packages']:
            kind = 'portable'
        asset = latest['packages'][kind]
        if package == 'portable' and profile != root / 'LearnGraphData':
            raise ValueError('Unexpected portable profile')
        # Program swaps must stay on the destination volume, including custom
        # installation directories and portable installations on removable drives.
        folder = root if package == 'portable' else root.parent
        if not os.access(folder, os.W_OK):
            raise PermissionError('Application folder is not writable')
        job = Path(tempfile.mkdtemp(prefix='.learngraph-update-', dir=folder))
        path = job / asset['name']

        def report(mode, received, total):
            if _cancel.is_set():
                raise InterruptedError('Download cancelled')
            _transfer.update(mode=mode, received=received, total=total, size=asset['size'])

        with httpx.Client(follow_redirects=True, timeout=30) as client:
            asset = resolve_asset(client, asset, latest.get('checksums', []))
            mode, total = download(client, asset, path, root if kind == 'portable' else None, report)
        runtime = Path(sys.executable).parent
        if package == 'dmg':
            runtime = runtime.parent
        # A detached interpreter survives replacement of the complete app bundle.
        shutil.copytree(runtime, job / 'runtime', symlinks=True, ignore=shutil.ignore_patterns(
            'site-packages', 'Scripts', '__pycache__', 'test', 'tests', 'include'))
        shutil.copyfile(Path(__file__).with_name('desktop_install.py'), job / 'install.py')
        if kind == 'portable':
            from app.services.desktop_install import extract
            stage = job / 'staged'
            stage.mkdir()
            extract(path, stage, version, package == 'portable')
        elif kind == 'dmg':
            from app.services.desktop_install import stage_macos
            stage_macos(path, job / 'staged.app', root, version)
        if package == 'dmg':
            progress = job / 'staged.app/Contents/Helpers/LearnGraphSetup'
            if progress.is_file():
                shutil.copy2(progress, job / 'LearnGraphProgress')
        else:
            progress = (job / 'staged/desktop-host/update-progress.exe' if kind == 'portable' else
                        root / 'desktop-host/update-progress.exe')
            if progress.is_file():
                shutil.copyfile(progress, job / 'update-progress.exe')
        if _cancel.is_set():
            raise InterruptedError('Download cancelled')
        _ready = (root, profile, path, asset['sha256'], version)
        _save(profile / 'desktop-update-job.json', {
            'job': job.name, 'root': str(root), 'name': path.name, 'version': version,
            'sha256': asset['sha256'], 'tag': latest['tag'], 'url': asset['url'], 'package': package, 'kind': kind})
        if _cancel.is_set():
            raise InterruptedError('Download cancelled')
        _transfer.update(state='ready', version=version, mode=mode, received=total, total=total, kind=kind)
    except InterruptedError:
        if job:
            shutil.rmtree(job, ignore_errors=True)
        _ready = None
        _forget_job(profile)
        _transfer.clear()
    except Exception:
        if job:
            shutil.rmtree(job, ignore_errors=True)
        _ready = None
        _transfer.update(state='failed', error='更新准备失败：请检查网络、安装目录写入权限及发布包校验信息，然后在应用内重试。')


def action(context, settings, version, operation):
    global _ready
    path = _path(context, settings)
    with _lock:
        data = _read(path)
        if operation == 'cancel' and _transfer.get('version') == version:
            if _transfer.get('state') == 'downloading':
                _cancel.set()
            elif _transfer.get('state') != 'installing':
                if _ready:
                    shutil.rmtree(_ready[2].parent, ignore_errors=True)
                _forget_job(path.parent)
                _ready = None
                _transfer.clear()
            return _view(data, settings)
        latest = _view(data, settings)['latest']
        if not latest or latest['version'] != version:
            raise AppError(409, 'update_changed', '版本已变化，请重新检查更新')
        if operation == 'download':
            if _transfer.get('state') in ('downloading', 'ready', 'installing'):
                return _view(data, settings)
            _transfer.clear()
            _cancel.clear()
            _ready = None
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
                try:
                    verified = sha256(package) == digest
                except OSError:
                    verified = False
                if not verified:
                    raise AppError(409, 'invalid_download', '更新文件已变化，请取消后重新下载')
                job = package.parent
                mac = _package() == 'dmg'
                python = job / ('runtime/bin/python3' if mac else 'runtime/python.exe')
                options = {'start_new_session': True} if mac else {'creationflags': subprocess.CREATE_NO_WINDOW}
                try:
                    subprocess.Popen([python, '-I', '-B', job / 'install.py', root, profile,
                                      package, digest, version, str(os.getppid()), str(os.getpid())],
                                     cwd=job, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, **options)
                except OSError:
                    raise AppError(503, 'update_start_failed', '无法启动原生更新器，请检查程序目录权限或安全软件拦截，然后在应用内重试。') from None
                _transfer.update(state='installing')
                print('{"event":"quit-for-update"}', flush=True)
        else:
            raise AppError(409, 'update_not_ready', '请先下载更新')
        return _view(data, settings)
