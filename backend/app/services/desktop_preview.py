"""Desktop preview tools and durable publication through the shared subapp service."""
import atexit
from collections import deque
from pathlib import PurePosixPath
import socket
import threading
import time
from urllib.parse import quote
from uuid import uuid4

import httpx

from app.core.errors import AppError
from app.services import desktop_commands, desktop_file_io, desktop_files, desktop_platform, desktop_preparation, desktop_shell

START = 'desktop_preview_start'
STATUS = 'desktop_preview_status'
STOP = 'desktop_preview_stop'
VALIDATE = 'desktop_validate_web_app'
CONTRACT = 'desktop_validate_interaction_contract'
PUBLISH = 'desktop_publish_web_app'
TOOL_NAMES = frozenset({START, STATUS, STOP, VALIDATE, CONTRACT, PUBLISH})
_previews = {}
_lock = threading.RLock()
STARTUP_TIMEOUT_SECONDS = 8


def definitions():
    text = {'type': 'string', 'minLength': 1, 'maxLength': 1024}
    specs = [
        (START, ('Preview an HTML canvas or multi-file app from the native macOS workspace. ' if desktop_platform.runtime() == desktop_platform.MACOS else
         'Preview an HTML canvas or multi-file app from the native desktop workspace. ') +
         ('With command, automatically start a persistent host zsh development server in the active app owner session. ' if desktop_platform.runtime() == desktop_platform.MACOS else
         'With command, automatically start a persistent host PowerShell/CMD development server in the active EXE owner session. ') +
         'Use {host} and {port} command placeholders. Returns a loopback URL and canvas magic_card part.',
         {'entry_path': text, 'cwd': text, 'title': text, 'command': {'type': 'string', 'minLength': 1, 'maxLength': 16000},
          'shell': {'type': 'string', 'enum': list(desktop_commands.shells())}, 'subapp_mode': {'type': 'boolean'}}, []),
        (STATUS, 'Inspect a native preview, readiness and recent development-server output.', {'preview_id': text}, ['preview_id']),
        (STOP, 'Stop a native preview and its complete persistent command process tree.', {'preview_id': text}, ['preview_id']),
        (VALIDATE, 'Snapshot native output files and validate them with the shared durable subapp bundle contract.',
         {'output_root': text, 'entry_path': text}, ['output_root', 'entry_path']),
        (CONTRACT, 'Validate a native bidirectional subapp JSON contract containing closed event_schema and state_schema '
         'objects, optional agent_triggers and analytics. Returns the shared contract checksum and validation errors.',
         {'path': text}, ['path']),
        (PUBLISH, 'Publish a validated native app as a durable subapp_artifact. Pass validation_id from '
         'desktop_validate_web_app, and optional contract_path or interaction_contract for bidirectional '
         'subapp_observe and subapp_patch_state interactions.',
         {'validation_id': text, 'title': text, 'contract_path': text, 'interaction_contract': {'type': 'object'},
          'preferred_height': {'type': 'integer', 'minimum': 160, 'maximum': 900}}, ['validation_id']),
    ]
    return [{'type': 'function', 'function': {'name': name, 'description': description,
        'parameters': {'type': 'object', 'properties': properties, 'required': required, 'additionalProperties': False}}}
        for name, description, properties, required in specs]


def _authorized(runtime, session_id):
    if not desktop_shell.is_native_host(runtime.settings) or not desktop_shell.enabled(runtime):
        raise AppError(403, 'desktop_preview_unavailable', 'The active native desktop owner is required')
    runtime._require_workspace_session(session_id)


def _card(preview_id, title, url):
    data = {'card_id': 'native_preview_' + preview_id, 'card_instance_id': 'native_preview_' + preview_id,
        'version': 1, 'title': title, 'fallback_text': title, 'status': 'ready',
        'runtime': f'{desktop_platform.runtime() or "unsupported"}-native-preview-v1', 'origin_verified': True, 'artifact_url': url,
        'native_preview_id': preview_id, 'height_mode': 'fixed', 'preferred_height': 520,
        'viewport': {'mode': 'inline', 'height_mode': 'fixed', 'preferred_height': 520, 'max_height': 900}}
    return {'type': 'magic_card', 'status': 'completed', 'content': title, 'data': data}


def start(runtime, session_id, *, entry_path='index.html', cwd='.', title='Native preview', command=None,
          shell='auto', subapp_mode=False, turn_id=None):
    _authorized(runtime, session_id)
    if not turn_id:
        raise AppError(403, 'desktop_preview_noninteractive', 'An interactive user turn is required')
    entry = desktop_file_io.normalize(entry_path)
    prepared = desktop_preparation.directory(runtime, session_id, cwd)
    preview_id = uuid4().hex
    process = server = None
    with _lock:
        if sum(not item['stopped'] for item in _previews.values()) >= 8:
            raise AppError(429, 'desktop_preview_limit', 'Stop an existing native preview before starting another')
        try:
            if command is not None:
                with socket.socket() as sock:
                    sock.bind(('127.0.0.1', 0))
                    port = sock.getsockname()[1]
                script = command.replace('{host}', '127.0.0.1').replace('{port}', str(port))
                process = desktop_commands.start_process(runtime, script, session_id=session_id, shell=shell,
                    cwd=cwd, turn_id=turn_id, port=port)
                origin = f'http://127.0.0.1:{port}'
            else:
                from app.services.desktop_preview_server import PreviewServer
                relative = '/'.join(part for part in (prepared['path'], entry) if part)
                desktop_files.worker_request(runtime, session_id, 'stat', relative)
                if PurePosixPath(entry).suffix.lower() not in {'.html', '.htm'}:
                    raise AppError(422, 'desktop_preview_entry_invalid', 'The static preview entry must be an HTML file')
                server = PreviewServer(runtime.settings, prepared, subapp_mode=subapp_mode)
                origin = server.origin + '/native/' + server.token
            record = {'preview_id': preview_id, 'title': title, 'url': origin + '/' + quote(entry, safe='/'),
                'root': prepared['root'], 'scope': prepared['scope'], 'cwd': prepared['absolute_path'],
                'login': desktop_shell._login, 'workspace_id': runtime.workspace_id, 'actor_id': runtime.actor_id,
                'session_id': session_id, 'server': server, 'process_id': process['process_id'] if process else None,
                'stopped': False}
            _previews[preview_id] = record
            deadline = time.monotonic() + STARTUP_TIMEOUT_SECONDS
            result = status(runtime, session_id, preview_id)
            while result['running'] and not result['ready'] and time.monotonic() < deadline:
                time.sleep(.1)
                result = status(runtime, session_id, preview_id)
            return result
        except BaseException:
            if server is not None:
                server.stop()
            if process is not None:
                desktop_commands.stop_process(runtime, process['process_id'], session_id=session_id)
            _previews.pop(preview_id, None)
            raise


def _owned(runtime, session_id, preview_id):
    _authorized(runtime, session_id)
    with _lock:
        record = _previews.get(preview_id)
    if (record is None or record['login'] != desktop_shell._login or record['workspace_id'] != runtime.workspace_id
            or record['actor_id'] != runtime.actor_id or record['session_id'] != session_id):
        raise AppError(404, 'desktop_preview_not_found', 'Native preview was not found in this session')
    root, scope = desktop_preparation._root(runtime, session_id)
    if (str(root), scope) != (record['root'], record['scope']):
        _close(record)
        raise AppError(409, 'desktop_shell_redirected', 'The workspace changed after this preview started')
    return record


def status(runtime, session_id, preview_id):
    record = _owned(runtime, session_id, preview_id)
    process = desktop_commands.process_status(runtime, record['process_id'], session_id=session_id) if record['process_id'] else None
    running = not record['stopped'] and (process['running'] if process else record['server'].thread.is_alive())
    ready = False
    if running:
        try:
            # Static files require two supervised file-worker requests.
            timeout = 2 if record['server'] is not None else .5
            with httpx.Client(timeout=timeout, trust_env=False) as client:
                response = client.get(record['url'])
            ready = 200 <= response.status_code < 400
        except httpx.HTTPError:
            pass
        if process is not None:
            process = desktop_commands.process_status(runtime, record['process_id'], session_id=session_id)
    part = _card(preview_id, record['title'], record['url'])
    part['data']['status'] = 'ready' if ready else 'starting' if running else 'stopped'
    return {'preview_id': preview_id, 'url': record['url'], 'title': record['title'],
        'root': record['root'], 'cwd': record['cwd'], 'scope': record['scope'],
        'status': 'ready' if ready else 'starting' if running else 'stopped' if record['stopped'] else 'exited',
        'running': running, 'ready': ready, 'process_id': record['process_id'],
        'output': process['output'] if process else '', 'exit_code': process['exit_code'] if process else None,
        'part': part, 'magic_card': part['data']}


def _close(record):
    if record['server'] is not None:
        record['server'].stop()
    if record['process_id']:
        from app.services import desktop_processes
        with desktop_processes._lock:
            process = desktop_processes._processes.get(record['process_id'])
        if process is not None:
            process.close()
    record['stopped'] = True


def stop(runtime, session_id, preview_id):
    record = _owned(runtime, session_id, preview_id)
    with _lock:
        _close(record)
    return status(runtime, session_id, preview_id)


def stop_all():
    with _lock:
        for record in _previews.values():
            _close(record)
        _previews.clear()
    desktop_commands.stop_all_processes()


def _bundle_service(runtime):
    from app.services.session_workspace import SessionWorkspaceService
    from app.services.subapp_bundles import SubAppBundleService

    class SnapshotWorkspace(SessionWorkspaceService):
        """Validate the supervised immutable snapshot, including inside native projects."""
        paths = None

        def materialize_bytes(self, chat_session_id, path):
            entry = self.get_entry(chat_session_id, path)
            return self.blobs.read_bytes(entry.blob_sha256)

        def list_entries(self, chat_session_id):
            entries = super().list_entries(chat_session_id)
            return entries if self.paths is None else [entry for entry in entries if entry.path in self.paths]

    service = SubAppBundleService(runtime.extensions.db, runtime.workspace_id, runtime.actor_id, runtime.settings)
    service.workspace_files = SnapshotWorkspace(runtime.extensions.db, runtime.workspace_id, runtime.actor_id, runtime.settings)
    return service


def _snapshot_file(runtime, session_id, workspace, path, limit):
    metadata, data = desktop_files.worker_request(runtime, session_id, 'snapshot', path, limit_bytes=limit)
    workspace.put_bytes(chat_session_id=session_id, path=metadata['path'], data=data, role='work',
        source='desktop_subapp', publish_file=False, commit=False, materialize_native=False)
    return len(data)


def validate_web_app(runtime, session_id, *, output_root, entry_path):
    from app.services.subapp_bundles import MAX_BUNDLE_BYTES, MAX_BUNDLE_FILE_BYTES, MAX_BUNDLE_FILES

    _authorized(runtime, session_id)
    root = desktop_file_io.normalize(output_root)
    entry = desktop_file_io.normalize(entry_path)
    if not entry.startswith(root + '/'):
        raise AppError(422, 'subapp_bundle_entry_outside_root', 'Entry path must stay inside output_root')
    service = _bundle_service(runtime)
    pending = deque([root])
    paths = set()
    total = 0
    directories = 0
    while pending:
        directory = pending.popleft()
        directories += 1
        if directories > MAX_BUNDLE_FILES:
            raise AppError(422, 'subapp_bundle_file_limit', 'Bundle contains too many directories')
        listing = desktop_files.list_directory(runtime, session_id, directory, limit=MAX_BUNDLE_FILES)
        if listing['has_more'] or listing['scan_truncated']:
            raise AppError(422, 'subapp_bundle_file_limit', 'Bundle contains too many files')
        for item in listing['entries']:
            if item['kind'] == 'directory':
                if item['name'] not in {'node_modules', '__pycache__'}:
                    pending.append(item['path'])
                continue
            paths.add(item['path'])
            if len(paths) > MAX_BUNDLE_FILES:
                raise AppError(422, 'subapp_bundle_file_limit', 'Bundle contains too many files')
            total += _snapshot_file(runtime, session_id, service.workspace_files, item['path'], MAX_BUNDLE_FILE_BYTES)
            if total > MAX_BUNDLE_BYTES:
                raise AppError(422, 'subapp_bundle_too_large', 'Bundle exceeds the aggregate preview limit')
    service.workspace_files.paths = paths
    return service.validate(chat_session_id=session_id, sandbox_session_id=None, output_root=root, entry_path=entry)


def validate_interaction_contract(runtime, session_id, *, path):
    from app.services.subapp_bundles import MAX_CONTRACT_FILE_BYTES
    _authorized(runtime, session_id)
    service = _bundle_service(runtime)
    path = desktop_file_io.normalize(path)
    _snapshot_file(runtime, session_id, service.workspace_files, path, MAX_CONTRACT_FILE_BYTES)
    return service.validate_interaction_contract(chat_session_id=session_id, path=path)


def publish_web_app(runtime, session_id, *, validation_id, title='Interactive app', preferred_height=None,
                    contract_path=None, interaction_contract=None):
    _authorized(runtime, session_id)
    service = _bundle_service(runtime)
    if contract_path is not None:
        from app.services.subapp_bundles import MAX_CONTRACT_FILE_BYTES
        contract_path = desktop_file_io.normalize(contract_path)
        _snapshot_file(runtime, session_id, service.workspace_files, contract_path, MAX_CONTRACT_FILE_BYTES)
    return service.publish(validation_id=validation_id, chat_session_id=session_id, sandbox_session_id=None, title=title,
        preferred_height=preferred_height, contract_path=contract_path, interaction_contract=interaction_contract)


def execute(runtime, name, args, chat_session_id, *, turn_id=None):
    try:
        _authorized(runtime, chat_session_id)
        schemas = {item['function']['name']: item['function']['parameters'] for item in definitions()}
        if name not in schemas:
            raise AppError(422, 'desktop_preview_tool_invalid', 'Unknown native preview tool')
        from jsonschema import Draft202012Validator
        if not isinstance(args, dict) or not Draft202012Validator(schemas[name]).is_valid(args):
            raise AppError(422, 'desktop_preview_invalid', 'Invalid native preview tool arguments')
        if name not in {STATUS, STOP} and not turn_id:
            raise AppError(403, 'desktop_preview_noninteractive', 'An interactive user turn is required')
        handlers = {START: start, STATUS: status, STOP: stop, VALIDATE: validate_web_app,
                    CONTRACT: validate_interaction_contract, PUBLISH: publish_web_app}
        result = handlers[name](runtime, chat_session_id, **args, **({'turn_id': turn_id} if name == START else {}))
        meta = {'tool': name, 'platform': desktop_platform.runtime_mode()}
        if name == PUBLISH or name in {START, STATUS} and result['ready']:
            meta['artifact'] = result['part']
        return runtime._success(result, meta, [])
    except AppError as error:
        return runtime._failure(error.code, error.message)
    except (OSError, ValueError) as error:
        return runtime._failure('desktop_preview_failed', str(error))


atexit.register(stop_all)
