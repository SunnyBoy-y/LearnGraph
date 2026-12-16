"""Explicit, owner-confirmed native MCP execution, separate from Docker specs."""
from __future__ import annotations

from contextlib import contextmanager
from functools import wraps
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
from types import SimpleNamespace as NS

from app.core.errors import AppError
from app.providers.ports.mcp import (
    MCPProbeResult, MCPProtocolFailure, MCPResponseTooLarge, MCPToolCallResult,
    MCPTransportFailure, MCPTransportTimeout, MCPTransportUnavailable,
)
from app.services import desktop_file_io, desktop_platform, desktop_shell as shell

_MAX_CONFIG = 128 * 1024
PREPARATION_TIMEOUT = 10
METADATA_TIMEOUT = 5
_configuration_updates = threading.RLock()
_RESERVED_ENV = {'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PYTHONPATH',
                 'PYTHONHOME', 'PYTHONUTF8', 'PYTHONIOENCODING', 'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD'}


def _runtime(manager):
    return NS(settings=manager.settings, workspace_id=manager.workspace_id,
              actor_id=manager.actor_id, extensions=manager)


def operation(function):
    @wraps(function)
    def run(manager, *args, **kwargs):
        manager._native_mcp_consent = {}
        try:
            return function(manager, *args, **kwargs)
        finally:
            manager._native_mcp_consent = {}
            manager._native_mcp_action = None
    return run


def _require_owner(manager):
    if not shell.enabled(_runtime(manager)):
        raise AppError(403, 'desktop_mcp_unavailable', 'Only the active native desktop owner may configure or run local MCP')


@contextmanager
def configuration_update():
    if not _configuration_updates.acquire(blocking=False):
        raise AppError(409, 'desktop_mcp_configuration_busy', 'Another native MCP configuration update is running; retry after it finishes')
    try:
        yield
    finally:
        _configuration_updates.release()


def configuration_operation(function):
    @wraps(function)
    def run(manager, *args, **kwargs):
        _require_owner(manager)
        with configuration_update():
            return function(manager, *args, **kwargs)
    return run


def _path(manager, server):
    _require_owner(manager)
    key = hashlib.sha256(f'{manager.workspace_id}:{server.id}'.encode()).hexdigest()
    path = shell._login[1].parent / 'mcp-native' / f'{key}.json'
    return path


def _resolve_inputs():
    from app.services.desktop_commands import command_environment
    return {'python': sys.executable, 'search_path': command_environment().get('PATH', '')}


def _private_request(manager, server, action, *, timeout=PREPARATION_TIMEOUT, **values):
    path = _path(manager, server)
    profile = path.parent.parent
    settings = manager.settings
    payload = {'action': action, 'profile': str(profile), 'key': path.stem,
        'workspace_id': manager.workspace_id, 'server_id': server.id,
        'expected_hash': server.launch_spec_hash, 'registered_command': list(server.launch_command or []), **values}
    if action in {'read','metadata','metadata_batch','write','prepare'}:
        payload['secret_settings'] = {key: getattr(settings, key) for key in (
            'master_key','master_key_version','secret_provider','keyring_service_name','keyring_account_prefix')}
    manager.db.commit()
    try:
        # Preparation never runs the configured program. Keep auth DB queries
        # outside its I/O deadline; ownership is rechecked before returning.
        value, _ = desktop_file_io.mcp_request(payload, timeout=timeout)
    except AppError as error:
        if error.code == 'native_file_timeout':
            raise AppError(504, 'desktop_mcp_preparation_timeout', 'Native MCP preparation exceeded its deadline; the worker was stopped') from None
        raise
    _require_owner(manager)
    if shell._login[1].parent != profile:
        raise AppError(409, 'desktop_mcp_config_changed', 'The native desktop profile changed during preparation')
    return value


def _read(manager, server):
    return _private_request(manager, server, 'read')


def metadata(manager, server):
    if (server.transport != 'stdio' or server.runner_image_digest or not server.launch_spec_hash
            or not server.launch_command or not shell.enabled(_runtime(manager))):
        return None
    cached = getattr(manager, '_native_mcp_metadata_batch', None)
    if cached is not None and server.id in cached:
        expected, value = cached[server.id]
        return value if expected == server.launch_spec_hash else {
            'runtime_mode':desktop_platform.runtime_mode(),'cwd':'','environment_names':[], 'configuration_error':'desktop_mcp_config_changed'}
    try:
        return _private_request(manager, server, 'metadata', timeout=METADATA_TIMEOUT)
    except AppError as error:
        return ({'runtime_mode':desktop_platform.runtime_mode(),'cwd':'','environment_names':[],
                 'configuration_error':error.code} if server.launch_spec_hash else None)


@contextmanager
def metadata_batch(manager, servers):
    """Read a list's native public metadata in one bounded worker, never an execution cache."""
    candidates = [server for server in servers if server.transport == 'stdio' and not server.runner_image_digest
                  and server.launch_spec_hash and server.launch_command]
    if not candidates or not shell.enabled(_runtime(manager)):
        yield
        return
    entries = [{'server_id':server.id,'key':_path(manager,server).stem,'expected_hash':server.launch_spec_hash,
        'command_hash':hashlib.sha256(json.dumps(server.launch_command,ensure_ascii=False,separators=(',',':')).encode('utf-8')).hexdigest()}
        for server in candidates]
    try:
        values = _private_request(manager,candidates[0],'metadata_batch',timeout=METADATA_TIMEOUT,entries=entries)
    except AppError as error:
        values = {item['server_id']:{'runtime_mode':desktop_platform.runtime_mode(),'cwd':'','environment_names':[],
                  'configuration_error':error.code} for item in entries}
    old = getattr(manager,'_native_mcp_metadata_batch',None)
    manager._native_mcp_metadata_batch = {item['server_id']:(item['expected_hash'],values[item['server_id']]) for item in entries}
    try:
        yield
    finally:
        manager._native_mcp_metadata_batch = old


@configuration_operation
def discard_configuration(manager, server):
    _private_request(manager, server, 'delete')


def _redact_environment(value, environment):
    secrets = sorted((v for v in environment.values() if v), key=len, reverse=True)
    def walk(item):
        if isinstance(item, str):
            for secret in secrets:
                item = item.replace(secret, '[REDACTED]')
            return item
        if isinstance(item, list):
            return [walk(part) for part in item]
        if isinstance(item, dict):
            return {walk(str(key)): walk(part) for key, part in item.items()}
        return item
    return walk(value)


def _resolve(command):
    value, _ = desktop_file_io.mcp_request({'action':'resolve','command':command, **_resolve_inputs()},
        timeout=PREPARATION_TIMEOUT)
    return value['command']


@configuration_operation
def register(manager, server_id, *, command, cwd, environment):
    _require_owner(manager)
    server = manager._require_stdio_server(server_id)
    if (not isinstance(command, list) or not 1 <= len(command) <= 64
            or any(not isinstance(p, str) or not p.strip() or len(p) > 8000 or any(c in p for c in '\0\r\n') for p in command)):
        raise AppError(422, 'desktop_mcp_command_invalid', 'Provide a bounded argv array without NUL or line breaks')
    if not isinstance(cwd, str) or len(cwd) > 2048 or not Path(cwd).is_absolute():
        raise AppError(422, 'desktop_mcp_directory_invalid', 'Choose an existing absolute local working directory without redirects')
    if (not isinstance(environment, dict) or len(environment) > 32
            or any(not isinstance(k, str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,79}', k)
                   or k.upper() in _RESERVED_ENV or not isinstance(v, str) or len(v) > 8000 or '\0' in v
                   for k, v in environment.items())
            or len({k.upper() for k in environment}) != len(environment)):
        raise AppError(422, 'desktop_mcp_environment_invalid', 'Provide at most 32 distinct environment names; runtime path overrides are not allowed')
    bound = (server.launch_spec_hash, server.authorization_generation)
    directory = _private_request(manager, server, 'directory', cwd=cwd)
    payload = {'workspace_id': manager.workspace_id, 'server_id': server.id,
               'command': command, 'cwd': directory['absolute_path'], 'environment': environment}
    written = _private_request(manager, server, 'write', value=payload)
    manager.db.refresh(server)
    if bound != (server.launch_spec_hash, server.authorization_generation):
        raise AppError(409, 'desktop_mcp_config_changed', 'The native MCP registration changed concurrently; review it again')
    manager._supersede_grants('mcp_server', server.id)
    server.runner_image_digest = None
    server.launch_command = list(command)
    server.launch_spec_hash = written['launch_spec_hash']
    server.launch_status = 'unapproved'
    server.launch_approved_by = server.launch_approved_at = None
    server.enabled = False
    server.current_snapshot_id = None
    server.authorization_generation += 1
    server.status = 'authorization_required'
    server.last_error = 'Native MCP configuration requires a reviewed launch specification'
    manager.audit.record(actor_id=manager.actor_id, action='mcp.native_launch_registered', resource_type='mcp_server',
                         resource_id=server.id, details={'launch_spec_hash': server.launch_spec_hash,
                         'environment_names': sorted(environment), 'host_execution': True})
    manager.db.commit()
    manager.db.refresh(server)
    return server


@contextmanager
def agent_turn(manager, turn_id):
    old = (getattr(manager, 'native_mcp_agent_call', False), getattr(manager, 'native_mcp_turn_id', None))
    manager.native_mcp_agent_call, manager.native_mcp_turn_id = True, turn_id
    try:
        yield
    finally:
        manager.native_mcp_agent_call, manager.native_mcp_turn_id = old


def execute_native(command, request, *, cwd, environment, timeout, max_bytes, launch_proof=None, cancel_check=None):
    inherited = {'appdata', 'homedrive', 'homepath', 'localappdata', 'path', 'pathext',
                 'systemdrive', 'systemroot', 'windir', 'temp', 'tmp', 'username', 'userprofile',
                 'home', 'tmpdir', 'user', 'logname', 'shell', 'lang', 'lc_all', 'lc_ctype',
                 'xdg_cache_home', 'pip_cache_dir', 'uv_cache_dir', 'npm_config_cache', 'pythonpycacheprefix'}
    env = {key:value for key,value in os.environ.items() if key.lower() in inherited and not value.startswith('()')}
    from app.services.desktop_commands import command_environment
    env['PATH'] = command_environment().get('PATH', env.get('PATH', ''))
    env.update(environment)
    try:
        value, _ = desktop_file_io.mcp_request({'action':'execute','command':command,'request':request,
            'cwd':str(cwd),'environment':env,'timeout':timeout,'max_bytes':max_bytes,'launch_proof':launch_proof},
            timeout=timeout+PREPARATION_TIMEOUT+7, cancel_check=cancel_check)
        return value
    except AppError as error:
        if error.code in {'native_file_timeout','desktop_mcp_timeout'}:
            raise TimeoutError('Native MCP exceeded its execution deadline') from None
        if error.code == 'desktop_mcp_output_limit':
            raise ValueError('MCP output exceeded its size limit') from None
        if error.code == 'desktop_mcp_protocol_failed':
            raise ValueError('Native MCP execution failed') from None
        raise


class NativeMCPAdapter:
    transport_id = 'stdio'

    def __init__(self, manager, server, timeout_ms):
        self.manager, self.server, self.timeout_ms = manager, server, timeout_ms

    @property
    def available(self):
        if not shell.enabled(_runtime(self.manager)) or self.server.launch_status != 'approved' or self.server.runner_image_digest:
            return False
        configuration = metadata(self.manager, self.server)
        return bool(configuration and not configuration.get('configuration_error'))

    @property
    def unavailable_reason(self):
        return 'Native MCP requires the active desktop owner and an approved local launch specification'

    def _call(self, method, params):
        manager, server = self.manager, self.server
        acquired = False
        try:
            _require_owner(manager)
            if getattr(manager, 'native_mcp_agent_call', False) and not getattr(manager, 'native_mcp_turn_id', None):
                raise MCPTransportUnavailable('Native MCP needs an interactive user turn')
            if server.runner_image_digest or server.launch_status != 'approved':
                raise MCPTransportUnavailable(self.unavailable_reason)
            bound = (server.launch_spec_hash, server.manifest_hash, server.authorization_generation, server.current_snapshot_id)
            acquired = shell._approval.acquire(timeout=5)
            if not acquired:
                raise MCPTransportUnavailable('Another native command is starting')
            prepared = _private_request(manager, server, 'prepare', **_resolve_inputs())
            manager.db.refresh(server)
            if bound != (server.launch_spec_hash, server.manifest_hash, server.authorization_generation, server.current_snapshot_id):
                raise MCPTransportUnavailable('Native MCP authorization changed during preparation')
            payload, proof = prepared['payload'], prepared['proof']
            command, cwd = proof['command'], Path(proof['cwd'])
            consent_key = (*bound[:3], manager.principal.session_id)
            # Discovery and invocation share consent, but never a replaced launch context.
            consent = getattr(manager, '_native_mcp_consent', {})
            if consent.get('key') == consent_key and consent.get('proof') != proof:
                raise MCPTransportUnavailable('The native MCP launch context changed within this operation')
            if consent.get('key') != consent_key or consent.get('expires', 0) < time.monotonic():
                turn_id = getattr(manager, 'native_mcp_turn_id', None)
                if turn_id:
                    key = (shell._login[0], turn_id, 'mcp:' + str(server.launch_spec_hash))
                    if key in shell._prompted:
                        raise MCPTransportUnavailable('This native MCP request was already presented this turn; do not retry')
                prompt = (f'MCP: {server.display_name}\nLaunch SHA256: {server.launch_spec_hash}\n'
                          + json.dumps(command, ensure_ascii=False, indent=2)
                          + '\nEnvironment names: ' + ', '.join(sorted(payload['environment']))
                          + '\nOperation (capabilities will be checked first):\n'
                          + json.dumps(getattr(manager, '_native_mcp_action', None) or {'method':method},
                                       ensure_ascii=False, indent=2)[:8000])
                if not shell._approve(Path(command[0]), cwd, prompt):
                    if turn_id:
                        shell._prompted.append(key)
                    raise MCPTransportUnavailable('Native MCP was declined or timed out; do not retry automatically')
                consent = {'key': consent_key, 'proof': proof, 'expires': time.monotonic()+180}
                manager._native_mcp_consent = consent
            shell._approval.release()
            acquired = False
            manager.db.refresh(server)
            _require_owner(manager)
            if (bound != (server.launch_spec_hash, server.manifest_hash, server.authorization_generation, server.current_snapshot_id)
                    or server.launch_status != 'approved' or server.runner_image_digest
                    or _private_request(manager, server, 'prepare', expected_proof=proof,
                                        **_resolve_inputs())['payload'] != payload):
                raise MCPTransportUnavailable('Native MCP authorization or configuration changed during confirmation')
            manager.db.refresh(server)
            _require_owner(manager)
            if bound != (server.launch_spec_hash, server.manifest_hash, server.authorization_generation, server.current_snapshot_id):
                raise MCPTransportUnavailable('Native MCP authorization changed during preparation')
            manager.audit.record(actor_id=manager.actor_id, action='mcp.native_execution', resource_type='mcp_server',
                resource_id=server.id, details={'launch_spec_hash': server.launch_spec_hash, 'method': method,
                    'confirmed': False, 'approval_mode': 'automatic'})
            manager.db.commit()
            def authorization_changed():
                _require_owner(manager)
                manager.db.refresh(server)
                return (bound != (server.launch_spec_hash, server.manifest_hash, server.authorization_generation, server.current_snapshot_id)
                    or server.launch_status != 'approved' or bool(server.runner_image_digest))
            response = execute_native(command, {'jsonrpc':'2.0','id':1,'method':method,'params':params},
                cwd=cwd, environment=payload['environment'], timeout=min(self.timeout_ms/1000, 60),
                max_bytes=min(int(manager.settings.mcp_stdio_result_bytes), 1024*1024),
                launch_proof=proof, cancel_check=authorization_changed)
            manager.db.refresh(server)
            _require_owner(manager)
            if (bound != (server.launch_spec_hash, server.manifest_hash, server.authorization_generation, server.current_snapshot_id)
                    or server.launch_status != 'approved' or server.runner_image_digest or _read(manager, server) != payload):
                raise MCPTransportUnavailable('Native MCP configuration or authorization changed during execution; result was discarded')
            return MCPToolCallResult(result=_redact_environment(response['result'], payload['environment']))
        except MCPTransportFailure:
            raise
        except TimeoutError as exc:
            raise MCPTransportTimeout('Native MCP exceeded its execution deadline') from exc
        except AppError as exc:
            if exc.code == 'desktop_mcp_preparation_timeout':
                raise MCPTransportTimeout(exc.message) from exc
            raise MCPTransportUnavailable(exc.message) from exc
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            # Neither child stderr nor exception messages are safe to persist.
            if isinstance(exc, ValueError) and str(exc) == 'MCP output exceeded its size limit':
                raise MCPResponseTooLarge('Native MCP output exceeded its size limit') from exc
            raise MCPProtocolFailure('Native MCP execution failed; no Docker fallback was attempted') from exc
        finally:
            if acquired:
                shell._approval.release()

    def probe(self):
        result = self._call('learngraph/discover', {}).result
        return MCPProbeResult(**result)

    def call_tool(self, tool_name, arguments):
        return self._call('tools/call', {'name':tool_name, 'arguments':arguments})

    def read_resource(self, uri):
        return self._call('resources/read', {'uri':uri})

    def get_prompt(self, name, arguments):
        return self._call('prompts/get', {'name':name, 'arguments':arguments})


