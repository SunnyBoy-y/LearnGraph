"""Read-only GitHub discovery for Windows and deployments without an updater."""
from datetime import datetime, timezone
from html.parser import HTMLParser
import json
import re
import threading
import time

import httpx
from packaging.version import Version

from app.core.version import RELEASE_VERSION

REPOSITORY = 'SunnyBoy-y/LearnGraph'
BASE = f'https://github.com/{REPOSITORY}/releases'
CHECK_INTERVAL = 20 * 60
MAX_RESPONSE = 4 * 1024 * 1024


def _read(client, url, *, auth_headers=None):
    with client.stream('GET', url, **({'headers': auth_headers} if auth_headers else {})) as response:
        response.raise_for_status()
        body = bytearray()
        for chunk in response.iter_bytes():
            if len(body) + len(chunk) > MAX_RESPONSE:
                raise ValueError('Release response too large')
            body.extend(chunk)
        return body


class _Assets(HTMLParser):
    def __init__(self, tag):
        super().__init__()
        self.prefix = f'/{REPOSITORY}/releases/download/{tag}/'
        self.assets = []

    def handle_starttag(self, tag, attrs):
        path = dict(attrs).get('href') or ''
        if tag == 'a' and path.startswith(self.prefix):
            name = path[len(self.prefix):]
            if re.fullmatch(r'[a-zA-Z0-9_.+-]+', name):
                self.assets.append({'name': name, 'browser_download_url': 'https://github.com' + path})


def _latest(client, windows):
    # Do not follow arbitrary redirects or infer download paths from the tag.
    with client.stream('GET', BASE + '/latest') as response:
        location = response.headers.get('location', '')
        tag = location.removeprefix(BASE + '/tag/')
        if not response.is_redirect or location != BASE + '/tag/' + tag or not RELEASE_VERSION.fullmatch(tag):
            raise ValueError('Unrecognized GitHub latest redirect')
    release = {'tag_name': tag, 'html_url': location, 'fallback': True}
    if windows:
        parser = _Assets(tag)
        parser.feed(_read(client, BASE + '/expanded_assets/' + tag).decode())
        parser.close()
        if not parser.assets:
            raise ValueError('GitHub assets unavailable')
        release['assets'] = parser.assets
    return [release]


def fetch_releases(*, windows=True):
    with httpx.Client(timeout=7, follow_redirects=False, headers={'User-Agent': 'LearnGraph-Release-Check'}) as client:
        try:
            from app.services.desktop_github import read_headers
            url = f'https://api.github.com/repos/{REPOSITORY}/releases?per_page=30'
            auth = read_headers(url, actor_id='bootstrap-admin', workspace_id='admin-workspace') if windows else None
            rows = json.loads(_read(client, url, auth_headers=auth))
            if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
                raise ValueError('Invalid GitHub response')
            return rows
        except (httpx.HTTPError, ValueError):
            return _latest(client, windows)


_lock = threading.Lock()
_cache = {}


def docker_status(current, *, check=False):
    """Never enable jobs or claim the image is available without a trusted agent."""
    with _lock:
        now = time.monotonic()
        if check or not _cache or now - _cache['attempt'] >= CHECK_INTERVAL:
            _cache['attempt'] = now
            try:
                releases = [r for r in fetch_releases(windows=False) if not r.get('draft') and not r.get('prerelease')
                            and isinstance(r.get('tag_name'), str) and RELEASE_VERSION.fullmatch(r['tag_name'])]
                latest = None
                if releases:
                    row = max(releases, key=lambda r: Version(r['tag_name']))
                    tag = row['tag_name']
                    latest = {'version': tag, 'url': BASE + '/tag/' + tag, 'notes': str(row.get('body') or '')[:4000],
                              'published_at': row.get('published_at'), 'image': f'ghcr.io/sunnyboy-y/learngraph:{tag}'}
                _cache.update(latest=latest, checked_at=datetime.now(timezone.utc).isoformat(), error=None)
            except (httpx.HTTPError, ValueError, TypeError):
                _cache['error'] = '暂时无法读取 GitHub Release，请稍后重试。'
        latest = _cache.get('latest')
        return {'enabled': False, 'check_only': True, 'runtime_mode': 'docker', 'repository': REPOSITORY,
                'current': {'version': current}, 'checked_at': _cache.get('checked_at'), 'check_error': _cache.get('error'),
                'has_update': bool(latest and RELEASE_VERSION.fullmatch(current) and Version(latest['version']) > Version(current)),
                'latest': latest, 'message': '仅检查版本。启用 Docker 更新服务后，可在此拉取镜像并切换版本。'}
