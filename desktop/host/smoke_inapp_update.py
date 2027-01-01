"""Native API -> TLS download -> replace -> restart, using version-only fixtures.

Only the old disposable app's release discovery and credential observation are
instrumented. The UI host, authenticated API, downloader, verifier and detached
installer are the shipped implementations. No production installation is used.
"""
from __future__ import annotations

import argparse
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path
import signal
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from urllib.error import HTTPError
from urllib.request import build_opener, ProxyHandler, Request
from zipfile import ZipFile


BOOTSTRAP = r'''import argparse, json, os, runpy, subprocess, sys, threading
from pathlib import Path
cfg = json.loads(Path(os.environ['LG_NATIVE_UPDATE_FIXTURE']).read_text())
namespace = runpy.run_path(str(Path(__file__).with_name('desktop_host.product.py')))
scope = namespace['run'].__globals__
state, lock = {}, threading.Lock()
def record(**values):
    with lock:
        state.update(values)
        target = Path(cfg['control'])
        pending = target.with_suffix('.tmp')
        pending.write_text(json.dumps(state), encoding='utf-8')
        pending.chmod(0o600)
        os.replace(pending, target)
original_init = scope['DesktopBoundary'].__init__
def boundary(self, *args, **kwargs):
    original_init(self, *args, **kwargs)
    record(base='http://' + self.authority, cookie=scope['COOKIE'] + '=' + self.cookie)
scope['DesktopBoundary'].__init__ = boundary
original_session = scope['session_values']
def session():
    values = original_session()
    from app.services import desktop_updates
    desktop_updates.BASE = cfg['base']
    desktop_updates.fetch_releases = lambda: [cfg['release']]
    class Processes:
        def __getattr__(self, name):
            return getattr(subprocess, name)
        def Popen(self, args, *a, **kw):
            child = subprocess.Popen(args, *a, **kw)
            if any(Path(str(value)).name == 'install.py' for value in args):
                record(updater_pid=child.pid)
            return child
    desktop_updates.subprocess = Processes()
    record(values=values)
    return values
scope['session_values'] = session
parser = argparse.ArgumentParser()
parser.add_argument('profile', type=Path)
parser.add_argument('ui', type=Path)
parser.add_argument('--port', type=int, default=scope['PORT'])
parser.add_argument('--portable', action='store_true')
args = parser.parse_args()
scope['run'](args.profile.resolve(), args.ui.resolve(), port=args.port, portable=args.portable)
'''


def wait_for(condition, seconds, message):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = condition()
        if result:
            return result
        time.sleep(.2)
    raise TimeoutError(message)


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8')) if path.is_file() else {}


@contextmanager
def releases(root, packages, version):
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID
    import certifi

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'LearnGraph updater acceptance')])
    now = datetime.now(timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(minutes=1)).not_valid_after(now + timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]), False)
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), True).sign(key, hashes.SHA256()))
    certificate, private = root / 'fixture-ca.pem', root / 'fixture-key.pem'
    server_certificate = root / 'fixture-server.pem'
    certificate.write_bytes(Path(certifi.where()).read_bytes() + cert.public_bytes(serialization.Encoding.PEM))
    server_certificate.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    private.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                         serialization.NoEncryption()))
    private.chmod(0o600)
    files = {f'/download/v{version}/{package.name}': package for package in packages}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            source = files.get(self.path)
            if source is None:
                self.send_error(404)
                return
            size = source.stat().st_size
            start, end = 0, size - 1
            partial = self.headers.get('Range')
            if partial:
                import re
                match = re.fullmatch(r'bytes=(\d+)-(\d+)', partial)
                if not match or not 0 <= int(match[1]) <= int(match[2]) < size:
                    self.send_error(416)
                    return
                start, end = map(int, match.groups())
            self.send_response(206 if partial else 200)
            self.send_header('Content-Length', str(end - start + 1))
            if partial:
                self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
            self.end_headers()
            with source.open('rb') as content:
                content.seek(start)
                remaining = end - start + 1
                while remaining:
                    block = content.read(min(256 * 1024, remaining))
                    if not block:
                        raise RuntimeError('Fixture asset was truncated')
                    self.wfile.write(block)
                    remaining -= len(block)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(server_certificate, private)
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f'https://127.0.0.1:{server.server_port}'
    assets = []
    for package in packages:
        with package.open('rb') as content:
            digest = hashlib.file_digest(content, 'sha256').hexdigest()
        assets.append({'name': package.name, 'size': package.stat().st_size, 'state': 'uploaded',
                       'digest': 'sha256:' + digest, 'browser_download_url': f'{base}/download/v{version}/{package.name}'})
    try:
        yield {'base': base, 'certificate': str(certificate), 'release': {
            'tag_name': 'v' + version, 'html_url': f'{base}/tag/v{version}', 'assets': assets}}
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def api(auth, method, path, body=None):
    headers = {'Cookie': auth['cookie'], 'Origin': auth['base'],
               'Authorization': 'Bearer ' + auth['values']['learngraph.access_token']}
    data = None if body is None else json.dumps(body).encode('utf-8')
    if data is not None:
        headers['Content-Type'] = 'application/json'
    request = Request(auth['base'] + '/api/v1/updates/' + path, data=data, headers=headers, method=method)
    try:
        with build_opener(ProxyHandler({})).open(request, timeout=15) as response:
            return json.load(response)
    except HTTPError as error:
        raise RuntimeError(f'Update API {path}: HTTP {error.code}: ' + error.read(2000).decode(errors='replace')) from error


def owned_helper(pid, workspace, *, stop=False):
    """Observe or stop only an executable still belonging to this fixture."""
    import ctypes
    if os.name == 'nt':
        import ctypes.wintypes as wt
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
        kernel.OpenProcess.restype = wt.HANDLE
        kernel.QueryFullProcessImageNameW.argtypes = [wt.HANDLE, wt.DWORD, wt.LPWSTR, ctypes.POINTER(wt.DWORD)]
        kernel.TerminateProcess.argtypes = [wt.HANDLE, wt.UINT]
        kernel.CloseHandle.argtypes = [wt.HANDLE]
        handle = kernel.OpenProcess(0x1001, False, pid)
        if handle:
            try:
                value, length = ctypes.create_unicode_buffer(32768), wt.DWORD(32768)
                if kernel.QueryFullProcessImageNameW(handle, 0, value, ctypes.byref(length)):
                    if Path(value.value).resolve().is_relative_to(workspace):
                        if stop:
                            kernel.TerminateProcess(handle, 1)
                        return True
            finally:
                kernel.CloseHandle(handle)
    else:
        library = ctypes.CDLL('/usr/lib/libproc.dylib')
        value = ctypes.create_string_buffer(4096)
        if library.proc_pidpath(pid, value, len(value)) > 0:
            if Path(os.fsdecode(value.value)).resolve().is_relative_to(workspace):
                if stop:
                    if os.getpgid(pid) != pid or pid == os.getpgrp():
                        raise RuntimeError('Detached updater must own its process group')
                    os.killpg(pid, signal.SIGTERM)
                return True
    return False


@contextmanager
def installation_registration(program, enabled):
    """Never create or remove a real user's installed-application registration."""
    if not enabled or os.environ.get('GITHUB_ACTIONS') != 'true':
        yield None
        return
    if os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted':
        raise RuntimeError('Registration fixture requires a disposable hosted runner')
    import winreg
    key = r'Software\Microsoft\Windows\CurrentVersion\Uninstall\LearnGraphDesktop'
    for view in (winreg.KEY_WOW64_32KEY, winreg.KEY_WOW64_64KEY):
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key, 0, winreg.KEY_READ | view):
                raise RuntimeError('Refusing to overwrite an existing installation registration')
        except FileNotFoundError:
            pass
    view = winreg.KEY_WOW64_64KEY
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, key, 0, winreg.KEY_WRITE | view) as registry:
        winreg.SetValueEx(registry, 'InstallLocation', 0, winreg.REG_SZ, str(program.parent))
        winreg.SetValueEx(registry, 'DisplayVersion', 0, winreg.REG_SZ, '0.0.0')
    try:
        def version():
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key, 0, winreg.KEY_READ | view) as registry:
                assert Path(winreg.QueryValueEx(registry, 'InstallLocation')[0]) == program.parent
                return winreg.QueryValueEx(registry, 'DisplayVersion')[0]
        yield version
    finally:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key, 0, winreg.KEY_READ | view) as registry:
            if Path(winreg.QueryValueEx(registry, 'InstallLocation')[0]) != program.parent:
                raise RuntimeError('Installation registration owner changed')
        winreg.DeleteKeyEx(winreg.HKEY_CURRENT_USER, key, view)


def exercise(root, source, package, setup, mode):
    mac = mode == 'macos'
    workspace = root / mode
    workspace.mkdir()
    home = workspace / 'home'
    home.mkdir()
    if mac:
        program = workspace / 'installed with spaces' / 'LearnGraph.app'
        program.parent.mkdir()
        subprocess.run(['/usr/bin/ditto', source, program], check=True)
        host = program / 'Contents/Resources/desktop-host'
        profile = home / 'Library/Application Support/LearnGraphDesktop'
    else:
        folder = workspace / ('portable with spaces' if mode == 'portable' else 'installed with spaces')
        with ZipFile(package) as archive:
            archive.extractall(folder)
        program = folder / 'LearnGraph'
        assert not (program / 'LearnGraphData').exists(), 'Release archives must not contain user data'
        if mode == 'installed':
            installed = folder / 'program'
            program.rename(installed)
            program = installed
            for name in ('learngraph.portable', 'Start-LearnGraph.bat', 'Uninstall.exe'):
                (program / name).unlink(missing_ok=True)
        host = program / 'desktop-host'
        profile = program / 'LearnGraphData' if mode == 'portable' else home / 'LearnGraphDesktop'
    version = (host / 'VERSION').read_text().strip().lstrip('vV')
    (host / 'VERSION').write_text('v0.0.0\n', encoding='utf-8')
    entry = host / 'desktop_host.py'
    entry.rename(host / 'desktop_host.product.py')
    entry.write_text(BOOTSTRAP, encoding='utf-8')
    if mac:
        subprocess.run(['/usr/bin/codesign', '--force', '--deep', '--sign', '-', program], check=True)
    control = workspace / 'control.json'
    packages = [package] + ([setup] if setup else [])
    with installation_registration(program, mode == 'installed') as registered, releases(workspace, packages, version) as feed:
        config = workspace / 'fixture.json'
        config.write_text(json.dumps({**feed, 'control': str(control)}), encoding='utf-8')
        env = dict(os.environ, HOME=str(home), LOCALAPPDATA=str(home), SSL_CERT_FILE=feed['certificate'],
                   LG_NATIVE_UPDATE_FIXTURE=str(config), NO_PROXY='127.0.0.1,localhost',
                   HTTP_PROXY='', HTTPS_PROXY='', ALL_PROXY='')
        executable = program / ('Contents/MacOS/LearnGraph' if mac else 'learngraph.exe')
        options = {'start_new_session': True} if mac else {'creationflags': subprocess.CREATE_NO_WINDOW}
        log = profile / 'startup.log'
        native = subprocess.Popen([str(executable)], cwd=workspace, env=env, **options)
        job = None
        try:
            def ready():
                if native.poll() is not None:
                    raise RuntimeError(f'{mode} app exited during startup: {native.returncode}')
                state = read_json(control)
                text = log.read_text(errors='replace') if log.is_file() else ''
                if '[native] workspace failed' in text or any('failed:' in line for line in text.splitlines() if line.startswith('[boot]')):
                    raise RuntimeError(text[-6000:])
                return state if state.get('values') and 'workspace visible' in text else None
            auth = wait_for(ready, 260, f'{mode} native workspace did not start')
            result = api(auth, 'POST', 'check')
            assert result['current']['version'].lstrip('vV') == '0.0.0', result
            assert result['has_update'] and result['native_download'], result
            assert result['latest']['version'] == version, result
            with closing(sqlite3.connect(profile / 'learngraph.db')) as database:
                database.execute('CREATE TABLE updater_acceptance_proof(value TEXT)')
                database.execute("INSERT INTO updater_acceptance_proof VALUES ('preserve conversations')")
                database.commit()
            attachment = profile / 'attachment-proof.txt'
            attachment.write_text('preserve attachments', encoding='utf-8')
            unrelated = (program if mode == 'portable' else program.parent) / 'user-file.txt'
            unrelated.write_text('preserve unrelated files', encoding='utf-8')
            identity_path = profile / 'profile-id.txt'
            identity = identity_path.read_bytes() if identity_path.is_file() else None
            api(auth, 'POST', 'desktop-action', {'operation': 'download', 'version': version})
            def prepared():
                state = api(auth, 'GET', 'status')
                transfer = state.get('transfer', {})
                if transfer.get('state') == 'failed':
                    raise RuntimeError(f'{mode} update preparation failed: {transfer}')
                return state if transfer.get('state') == 'ready' else None
            wait_for(prepared, 600, f'{mode} update never became ready')
            journal = profile / 'desktop-update-job.json'
            metadata = read_json(journal)
            job = (program if mode == 'portable' else program.parent) / metadata['job']
            before = log.stat().st_size
            api(auth, 'POST', 'desktop-action', {'operation': 'install', 'version': version})
            native.wait(timeout=70)  # The app itself must handle quit-for-update.
            def completed():
                if (job / 'error.log').is_file():
                    raise RuntimeError((job / 'error.log').read_text(encoding='utf-8')[-6000:])
                done = (job / 'completed').is_file() or (not job.exists() and not journal.exists())
                return done and log.is_file() and 'workspace visible' in log.read_bytes()[before:].decode(errors='replace')
            wait_for(completed, 420, f'{mode} updater did not replace and restart the app')
            assert (host / 'VERSION').read_text().strip().lstrip('vV') == version
            assert not list((profile / 'update-backups').glob('*.db'))
            assert len(list((profile / 'learngraph.db.shards').glob('chat-*.db'))) == 4
            assert attachment.read_text() == 'preserve attachments'
            assert unrelated.read_text() == 'preserve unrelated files'
            if identity is not None:
                assert identity_path.read_bytes() == identity
            with closing(sqlite3.connect(profile / 'learngraph.db')) as database:
                assert database.execute('SELECT value FROM updater_acceptance_proof').fetchone() == ('preserve conversations',)
            if mac:
                subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', program], check=True)
            else:
                from smoke_portable import windows_for
                assert windows_for(program), 'Updated native GUI must be running'
            if registered:
                assert registered() == version, 'Installed update must update its registration version'
            worker = read_json(control)['updater_pid']
            wait_for(lambda: not owned_helper(worker, root), 20, 'Detached updater did not finish naturally')
            assert not (job / 'error.log').exists(), 'Updater reported failure after application restart'
            print(f'PASS: {mode} authenticated in-app check/download/install, TLS+SHA256, automatic quit/replace/restart, data and attachments retained (local release fixture)', flush=True)
        finally:
            worker = read_json(control).get('updater_pid')
            if worker:
                owned_helper(worker, root, stop=True)
            if mac:
                import importlib.util
                module_path = Path(__file__).resolve().parents[2] / 'backend/app/services/desktop_install.py'
                spec = importlib.util.spec_from_file_location('acceptance_installer', module_path)
                installer = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(installer)
                installer.stop_application(program, native)
                native.wait(timeout=15)
            else:
                from smoke_portable import close_windows
                from smoke_exe import wait_for_host_exit
                close_windows(program)
                native.wait(timeout=20)
                wait_for_host_exit(log)
            if job and (job / 'error.log').is_file():
                print((job / 'error.log').read_text(encoding='utf-8')[-6000:], file=sys.stderr)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', type=Path)
    parser.add_argument('--setup', type=Path)
    parser.add_argument('--app', type=Path)
    parser.add_argument('--dmg', type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='LearnGraphRelease-InApp-') as temporary:
        root = Path(temporary).resolve()
        if sys.platform == 'darwin':
            exercise(root, args.app.resolve(), args.dmg.resolve(), None, 'macos')
        elif os.name == 'nt':
            for mode in ('portable', 'installed'):
                exercise(root, None, args.archive.resolve(), args.setup.resolve(), mode)
            from smoke_exe import remove_release_profile
            remove_release_profile(root)
        else:
            raise SystemExit('Native Windows or macOS runner required')
