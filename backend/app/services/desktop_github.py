"""Session-only, zero-scope GitHub OAuth for the native desktop owner."""
from __future__ import annotations

from dataclasses import dataclass, field
import os
import re
import subprocess
import threading
import time
from types import SimpleNamespace
from urllib.parse import unquote

import httpx

from app.core.errors import AppError
from app.services import desktop_platform, desktop_shell

_VERIFY = 'https://github.com/login/device'
_DEVICE = _VERIFY + '/code'
_EXCHANGE = 'https://github.com/login/oauth/access_token'
_API = 'https://api.github.com'
_REPO = re.compile(r'https://api\.github\.com/repos/([A-Za-z0-9-]{1,39})/([A-Za-z0-9_.-]{1,100})/'
                   r'(?:commits/([A-Za-z0-9_.~-]+(?:%[0-9A-Fa-f]{2}[A-Za-z0-9_.~-]*)*|%[0-9A-Fa-f]{2}[A-Za-z0-9_.~%-]*)'
                   r'|git/trees/[0-9a-f]{40}\?recursive=1)')
_lock = threading.RLock()


@dataclass
class _Flow:
    client_id: str
    device_code: str = field(repr=False)
    user_code: str = field(repr=False)
    expires: float
    interval: int
    next_poll: float


@dataclass
class _Session:
    owner: tuple
    flow: _Flow | None = None
    token: str = field(default='', repr=False)
    login: str = ''
    remaining: int | None = None
    limit: int | None = None


_session: _Session | None = None


def clear():
    global _session
    with _lock:
        _session = None


def _open_default_browser(url: str) -> None:
    try:
        runtime = desktop_platform.runtime()
        if runtime == desktop_platform.MACOS:
            subprocess.run(['/usr/bin/open', url], capture_output=True, timeout=30, check=False)
        elif runtime == desktop_platform.WINDOWS:
            os.startfile(url)
    except (OSError, subprocess.SubprocessError):
        pass


def _allowed_read(url: str) -> bool:
    from app.services.github_releases import REPOSITORY
    if url == f'{_API}/repos/{REPOSITORY}/releases?per_page=30':
        return True
    match = _REPO.fullmatch(url)
    if not match or match[2] in {'.', '..'}:
        return False
    if not match[3]:
        return True
    ref = unquote(match[3])
    return not re.search(r'[\\?#%\x00-\x1f\x7f]', ref) and all(
        part not in {'', '.', '..'} for part in ref.split('/'))


def read_headers(url: str, *, actor_id: str, workspace_id: str) -> dict[str, str]:
    """Only called at fixed GET sites; never attach to a general HTTP client."""
    with _lock:
        if not _session or _session.owner != desktop_shell._login or not _session.token:
            return {}
        if actor_id != 'bootstrap-admin' or workspace_id != 'admin-workspace' or not _allowed_read(url):
            return {}
        return {'Authorization': f'Bearer {_session.token}'}


def _json(response):
    response.raise_for_status()
    data = response.json()
    if not isinstance(data, dict):
        raise ValueError('Invalid response')
    return data


def _status(session):
    result = {'login': session.login or None, 'remaining': session.remaining, 'limit': session.limit}
    flow = session.flow
    if flow and flow.expires > time.monotonic():
        result.update(user_code=flow.user_code, interval=flow.interval)
    else:
        session.flow = None
    return result


def _identity(client, session, token):
    response = client.get(_API + '/user', headers={'Authorization': 'Bearer ' + token})
    data = _json(response)
    # An OAuth App previously authorized with broader scopes may return them again.
    if response.headers.get('X-OAuth-Scopes') != '':
        raise AppError(403, 'github_scope', '仅接受零权限范围的 GitHub OAuth App，请撤销旧授权后重试。')
    login = data.get('login')
    if not isinstance(login, str) or not re.fullmatch(r'[A-Za-z0-9-]{1,39}', login):
        raise ValueError('Invalid GitHub identity')
    remaining = int(response.headers['X-RateLimit-Remaining'])
    limit = int(response.headers['X-RateLimit-Limit'])
    session.login, session.token = login, token
    session.remaining, session.limit = remaining, limit


def _poll(client, session):
    flow = session.flow
    now = time.monotonic()
    if not flow or now >= flow.expires:
        session.flow = None
        raise AppError(409, 'github_expired', '设备码已失效，请重新登录。')
    if now < flow.next_poll:
        return
    flow.next_poll = now + flow.interval
    data = _json(client.post(_EXCHANGE, data={
        'client_id': flow.client_id, 'device_code': flow.device_code,
        'grant_type': 'urn:ietf:params:oauth:grant-type:device_code',
    }))
    if data.get('error') == 'slow_down':
        flow.interval += 5
        flow.next_poll = time.monotonic() + flow.interval
        return
    if data.get('error') == 'authorization_pending':
        return
    session.flow = None
    if 'error' in data:
        raise AppError(403, 'github_denied', 'GitHub 授权已取消或过期，请重新登录。')
    token = data.get('access_token')
    if (data.get('scope') != '' or not isinstance(token, str)
            or not re.fullmatch(r'gho_[a-zA-Z0-9_]{20,255}', token)):
        raise AppError(403, 'github_scope', '仅接受不带额外权限的 GitHub OAuth App 授权。')
    _identity(client, session, token)


def manage(context, settings, action='status', client_id=None):
    global _session
    runtime = SimpleNamespace(settings=settings, workspace_id=context.workspace_id,
                              actor_id=context.principal.user_id, extensions=SimpleNamespace(principal=context.principal))
    with _lock:
        if not desktop_shell.enabled(runtime):
            raise AppError(403, 'github_desktop_only', '仅当前桌面用户可管理 GitHub 连接器。')
        if not _session or _session.owner != desktop_shell._login or action == 'disconnect':
            _session = _Session(desktop_shell._login)
        session = _session
        if action in {'status', 'disconnect'}:
            return _status(session)
        try:
            with httpx.Client(timeout=10, follow_redirects=False, headers={
                'Accept': 'application/json', 'User-Agent': 'LearnGraph-Desktop-GitHub',
            }) as client:
                if action == 'start' and not session.token and client_id:
                    if session.flow and session.flow.expires > time.monotonic():
                        return _status(session)
                    data = _json(client.post(_DEVICE, data={'client_id': client_id, 'scope': ''}))
                    if 'error' in data:
                        raise AppError(400, 'github_client', '请检查 OAuth App Client ID，并启用 Device Flow。')
                    now = time.monotonic()
                    interval = max(5, int(data.get('interval', 5)))
                    if (data.get('verification_uri') != _VERIFY or int(data['expires_in']) <= 0
                            or not re.fullmatch('[A-Z0-9-]{6,16}', data['user_code']) or not data['device_code']):
                        raise ValueError('Invalid code')
                    session.flow = _Flow(client_id, data['device_code'], data['user_code'],
                                         now + min(900, int(data['expires_in'])), interval, now + interval)
                    # Open the fixed verification URL with the platform default browser.
                    if session.owner != desktop_shell._login:
                        clear()
                        raise AppError(403, 'github_desktop_only', '桌面会话已结束。')
                    _open_default_browser(_VERIFY)  # The settings page also exposes the fixed verification link.
                elif action == 'poll':
                    _poll(client, session)
                elif action == 'refresh' and session.token:
                    try:
                        _identity(client, session, session.token)
                    except (httpx.HTTPStatusError, AppError) as exc:
                        if isinstance(exc, AppError) or exc.response.status_code == 401:
                            clear()
                        raise
                else:
                    raise AppError(409, 'github_state', '连接状态已变化，请刷新。')
        except (httpx.HTTPError, KeyError, ValueError, TypeError):
            raise AppError(502, 'github_unavailable', '无法验证 GitHub 登录，请检查网络或重新连接。') from None
        return _status(session)
