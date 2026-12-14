"""Fixed native MCP preparation worker; private input is released after job assignment."""
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import sys
from uuid import uuid4

MAX_CONFIG = 128 * 1024


def _runtime_mode():
    from app.services.desktop_platform import runtime_mode
    return runtime_mode()


def _settings(payload):
    from app.core.config import Settings
    return Settings(_env_file=None, **payload['secret_settings'])


def _config_path(payload, helpers):
    key = payload['key']
    if not isinstance(key, str) or not re.fullmatch('[0-9a-f]{64}', key):
        raise ValueError('Invalid private configuration key')
    root = helpers['checked_root'](payload['profile'], required=True)
    return root, helpers['target_in'](root, f'mcp-native/{key}.json')


def _read_config(payload, helpers):
    from app.services.mcp_secret_store import decrypt_mcp_secret
    root, path = _config_path(payload, helpers)
    info, raw = helpers['snapshot'](root, path.relative_to(root).as_posix(), MAX_CONFIG)
    if info['sha256'] != payload['expected_hash']:
        raise helpers['FileFailure']('desktop_mcp_config_changed', 'Local MCP configuration changed; register and review it again')
    value = json.loads(decrypt_mcp_secret(_settings(payload), raw.decode('utf-8'), label='Native MCP configuration'))
    command_matches = (value.get('command') == payload['registered_command'] if 'registered_command' in payload else
        hashlib.sha256(json.dumps(value.get('command'),ensure_ascii=False,separators=(',',':')).encode('utf-8')).hexdigest() == payload['command_hash'])
    if (value.get('workspace_id') != payload['workspace_id'] or value.get('server_id') != payload['server_id']
            or not command_matches or not isinstance(value.get('environment'), dict)):
        raise helpers['FileFailure']('desktop_mcp_config_changed', 'Local MCP configuration identity changed')
    return value


def _fingerprint(value, helpers):
    path = helpers['extended_path'](Path(value)).resolve()
    if not path.is_file():
        raise helpers['FileFailure']('desktop_mcp_executable_missing', 'The configured native MCP executable is missing', 503)
    info = path.stat()
    digest = hashlib.sha256(repr((info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)).encode('ascii')).hexdigest()
    return {'path': helpers['display_path'](str(path)), 'identity': digest}


def _resolve(payload, helpers):
    command = payload['command']
    name = command[0].casefold()
    if name in {'python', 'python3', 'python.exe'}:
        resolved = [payload['python'], *command[1:]]
        extra = []
    elif name in {'npx', 'npx.cmd'}:
        if len(command) < 2 or command[1].startswith('-'):
            raise helpers['FileFailure']('desktop_mcp_npx_flags', 'Native npx requires an installed package name, without npm options', 422)
        if os.name == 'nt':
            node = shutil.which('node.exe', path=payload['search_path'])
            cli = Path(node).resolve().parent/'node_modules/npm/bin/npx-cli.js' if node else None
            if cli is None or not cli.is_file():
                raise helpers['FileFailure']('desktop_mcp_node_unavailable', 'Install Node.js/npm locally; no package is installed automatically', 503)
            resolved = [node, str(cli), '--no', '--offline', *command[1:]]
            extra = [str(cli)]
        else:
            npx = shutil.which('npx', path=payload['search_path'])
            if npx is None:
                raise helpers['FileFailure']('desktop_mcp_node_unavailable', 'Install Node.js/npm locally; no package is installed automatically', 503)
            resolved = [npx, '--no', '--offline', *command[1:]]
            extra = []
    else:
        binary = shutil.which(command[0], path=payload['search_path'])
        if binary is None:
            raise helpers['FileFailure']('desktop_mcp_executable_missing', 'The configured native MCP executable is not installed', 503)
        resolved = [binary, *command[1:]]
        extra = []
    first = _fingerprint(resolved[0], helpers)
    if os.name == 'nt' and Path(first['path']).suffix.casefold() != '.exe':
        raise helpers['FileFailure']('desktop_mcp_executable_invalid', 'Use a native .exe, bundled python or offline npx; batch files are not executed implicitly', 422)
    if os.name != 'nt' and not os.access(first['path'], os.X_OK):
        raise helpers['FileFailure']('desktop_mcp_executable_invalid', 'Use an executable, bundled python or offline npx', 422)
    resolved[0] = first['path']
    return {'command': resolved, 'files': [first, *[_fingerprint(value, helpers) for value in extra]]}


def _prepare(payload, helpers):
    value = _read_config(payload, helpers)
    root = helpers['checked_root'](value['cwd'], required=True)
    directory = helpers['prepare_directory'](root, '', {'must_exist': True})[0]
    launch = _resolve({**payload, 'command': value['command']}, helpers)
    helpers['command_directory'](launch['command'][0], directory['absolute_path'])
    proof = {**launch, 'cwd': directory['absolute_path'], 'cwd_identity': directory['identity']}
    if payload.get('expected_proof') is not None and payload['expected_proof'] != proof:
        raise helpers['FileFailure']('desktop_mcp_launch_changed', 'The native MCP directory or executable changed during confirmation')
    return {'payload': value, 'proof': proof}


def dispatch(payload):
    helpers = runpy.run_path(str(Path(__file__).with_name('desktop_file_worker.py')))
    action = payload['action']
    if action == 'resolve':
        return _resolve(payload, helpers)
    if action == 'directory':
        root = helpers['checked_root'](payload['cwd'], required=True)
        return helpers['prepare_directory'](root, '', {'must_exist': True})[0]
    if action in {'read', 'metadata'}:
        value = _read_config(payload, helpers)
        return value if action == 'read' else {'runtime_mode': _runtime_mode(), 'cwd': value['cwd'],
            'environment_names': sorted(value['environment'])}
    if action == 'metadata_batch':
        entries = payload['entries']
        if not isinstance(entries,list) or len(entries)>200:
            raise ValueError('Invalid native MCP metadata batch')
        results = {}
        for entry in entries:
            item = {**payload,**entry}
            item.pop('registered_command',None)
            try:
                value = _read_config(item, helpers)
                results[entry['server_id']] = {'runtime_mode':_runtime_mode(),'cwd':value['cwd'],
                    'environment_names':sorted(value['environment'])}
            except Exception:
                results[entry['server_id']] = {'runtime_mode':_runtime_mode(),'cwd':'','environment_names':[],
                    'configuration_error':'desktop_mcp_config_unavailable'}
        return results
    if action == 'prepare':
        return _prepare(payload, helpers)
    if action == 'delete':
        root, path = _config_path(payload, helpers)
        path.unlink(missing_ok=True)
        return {'deleted': True}
    if action == 'write':
        from app.services.mcp_secret_store import encrypt_mcp_secret
        root, path = _config_path(payload, helpers)
        raw = encrypt_mcp_secret(_settings(payload), json.dumps(payload['value'], ensure_ascii=False)).encode('utf-8')
        if len(raw) > MAX_CONFIG:
            raise helpers['FileFailure']('desktop_mcp_config_too_large', 'Native MCP configuration is too large', 413)
        helpers['create_input_parents'](root, path.parent)
        temporary = path.with_name('.learngraph-mcp-'+uuid4().hex+'.tmp')
        try:
            with temporary.open('xb') as stream:
                stream.write(raw)
            helpers['target_in'](root, path.relative_to(root).as_posix())
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)
        return {'launch_spec_hash': hashlib.sha256(raw).hexdigest()}
    if action == 'execute':
        from app.services.desktop_mcp_process import execute_native_session
        proof = payload.get('launch_proof')
        root = helpers['checked_root'](payload['cwd'], required=True)
        directory = helpers['prepare_directory'](root, '', {'must_exist': True,
            'identity': proof['cwd_identity'] if proof else None})[0]
        if proof and (payload['command'] != proof['command'] or directory['absolute_path'] != proof['cwd']
                or any(_fingerprint(item['path'], helpers) != item for item in proof['files'])):
            raise helpers['FileFailure']('desktop_mcp_launch_changed', 'The approved native MCP launch context changed')
        os.chdir(helpers['command_directory'](payload['command'][0], directory['absolute_path']))
        return execute_native_session(payload['command'], payload['request'],
            environment=payload['environment'], timeout=payload['timeout'], max_bytes=payload['max_bytes'])
    raise ValueError('Invalid private native MCP action')


if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).parents[2]))
    try:
        raw = sys.stdin.buffer.readline(2*1024*1024+1)
        if len(raw) > 2*1024*1024:
            raise ValueError('Oversized private MCP input')
        value = dispatch(json.loads(raw))
        response = {'ok': True, 'value': value, 'size': 0}
    except TimeoutError:
        response = {'ok': False, 'status': 504, 'code': 'desktop_mcp_timeout', 'message': 'Native MCP exceeded its execution deadline'}
    except Exception as error:
        code = getattr(error, 'code', None)
        if code and error.__class__.__name__ == 'FileFailure':
            response = {'ok': False, 'status': error.status, 'code': code, 'message': error.message}
        else:
            response = {'ok': False, 'status': 409, 'code': 'desktop_mcp_output_limit' if isinstance(error, ValueError)
                and str(error) == 'MCP output exceeded its size limit' else 'desktop_mcp_protocol_failed',
                'message': 'Native MCP preparation or execution failed; no Docker fallback was attempted'}
    sys.stdout.buffer.write(json.dumps(response, ensure_ascii=False).encode('utf-8')+b'\n')
    sys.stdout.buffer.flush()
