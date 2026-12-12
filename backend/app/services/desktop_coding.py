"""Native coding tools backed by the shared persistent command supervisor."""
from copy import deepcopy
import json
import subprocess
import time

from jsonschema import Draft202012Validator

from app.core.config import get_settings
from app.core.errors import AppError
from app.services import desktop_processes, desktop_shell

RUN = 'desktop_run_command'
GET = 'desktop_get_command'
STOP = 'desktop_stop_command'
LIST = 'desktop_list_processes'
TOOL_NAMES = frozenset({RUN, GET, STOP, LIST})

_PROCESS_PARAMETERS = {
    'type': 'object',
    'properties': {'process_id': {'type': 'string', 'minLength': 1, 'maxLength': 128}},
    'required': ['process_id'],
    'additionalProperties': False,
}
_PARAMETERS = {
    RUN: {
        'type': 'object',
        'properties': {
            'command': {'type': 'string', 'minLength': 1, 'maxLength': 16000},
            'then': {'type': 'array', 'minItems': 1, 'maxItems': 12,
                     'description': 'Additional PowerShell steps, one program each; stop on first nonzero exit.',
                     'items': {'type': 'string', 'minLength': 1, 'maxLength': 16000}},
            'shell': {'type': 'string', 'enum': ['auto', 'powershell', 'cmd']},
            'cwd': {'type': 'string', 'minLength': 1, 'maxLength': 1024},
        },
        'required': ['command'],
        'additionalProperties': False,
    },
    GET: {
        **_PROCESS_PARAMETERS,
        'properties': {
            **_PROCESS_PARAMETERS['properties'],
            'wait_seconds': {'type': 'integer', 'minimum': 0, 'maximum': 30, 'default': 0},
            'offset': {'type': 'integer', 'minimum': 0},
        },
    },
    STOP: _PROCESS_PARAMETERS,
    LIST: {'type': 'object', 'properties': {}, 'additionalProperties': False},
}
_DESCRIPTIONS = {
    LIST: 'List running and recent desktop jobs for this session and project (up to 100 finished, 30 min).',
    RUN: (
        'Run a persistent CMD/PowerShell coding command automatically in the active EXE owner session '
        'on the Windows desktop host. Use for project dependency installation, builds, '
        'tests, Git commands and development servers. Project dependency installs are allowed, including '
        'npm.cmd install, python -m venv .venv, and .venv/Scripts/python -m pip install. '
        'cwd is relative to the current project directory or desktop terminal workspace and defaults to ".". '
        'shell defaults to auto, preferring PowerShell. Commands use the host network and proxy settings. '
        'Returns process_id, output, exit_code and running. The command continues across turns until it exits, '
        'desktop_stop_command is called, or the desktop host stops. Poll desktop_get_command for output '
        'and the exit code. A running command has exit_code=null.'
    ),
    GET: (
        'Get the running state, recent bounded output and exit code of a native coding command by process_id. '
        'Optional wait_seconds (integer 0-30, default 0) waits until the command exits or the bounded wait expires. '
        'Pass offset=next_offset for incremental output. A truncated log means earlier bytes were discarded. '
        'Available to the active registered desktop owner in the command chat session.'
    ),
    STOP: (
        'Stop a native coding command and its descendant processes by process_id, then return output, '
        'exit_code and running. Can be used in a later turn by the active registered desktop owner '
        'in the command chat session.'
    ),
}


def definitions():
    """Disclose coding tools only inside a registered native host."""
    if not desktop_shell.is_native_host(get_settings()):
        return []
    return [
        {'type': 'function', 'function': {
            'name': name,
            'description': _DESCRIPTIONS[name],
            'parameters': deepcopy(_PARAMETERS[name]),
        }}
        for name in (RUN, GET, STOP, LIST)
    ]


def execute(runtime, name, args, session_id, turn_id=None, cancel_check=None):
    """Use the common runtime result tuple and the existing process lifecycle."""
    try:
        if not desktop_shell.is_native_host(runtime.settings) or not desktop_shell.enabled(runtime):
            raise AppError(403, 'desktop_coding_unavailable', 'The active registered desktop owner is required')
        if not isinstance(name, str) or name not in TOOL_NAMES:
            raise AppError(422, 'desktop_coding_invalid', 'Unknown native coding tool')
        if not Draft202012Validator(_PARAMETERS[name]).is_valid(args):
            raise AppError(422, 'desktop_coding_invalid', 'Invalid native coding command arguments')
        if name == GET and type(args.get('wait_seconds', 0)) is not int:
            raise AppError(422, 'desktop_coding_invalid', 'wait_seconds must be an integer from 0 to 30')
        runtime._require_workspace_session(session_id)
        meta = {'tool': name, 'platform': 'windows_native'}
        if name == LIST:
            return runtime._success(desktop_processes.list_processes(runtime, session_id), meta, [])
        if name == RUN:
            from app.services.desktop_commands import command_steps
            result = desktop_processes.start(runtime, session_id=session_id, turn_id=turn_id, **command_steps(args))
        elif name == GET:
            if type(args.get('offset', 0)) is not int:
                raise AppError(422, 'desktop_coding_invalid', 'offset must be a byte index')
            deadline = time.monotonic() + args.get('wait_seconds', 0)
            options = {'session_id': session_id}
            if 'offset' in args:
                options['offset'] = args['offset']
            result = desktop_processes.status(runtime, args['process_id'], **options)
            while result['running'] and time.monotonic() < deadline:
                if cancel_check and cancel_check():
                    return json.dumps({'error': 'desktop_turn_cancelled'}), {'status': 'cancelled'}, []
                time.sleep(min(.1, max(0, deadline - time.monotonic())))
                result = desktop_processes.status(runtime, args['process_id'], **options)
        else:
            result = desktop_processes.stop(runtime, args['process_id'], session_id=session_id)
        if name != STOP and result.get('canceled'):
            meta.update(status='failed', reason='desktop_command_canceled')
        elif name != STOP and not result['running'] and result['exit_code'] not in (None, 0):
            meta.update(status='failed', reason='desktop_command_failed')
        return runtime._success(result, meta, [])
    except AppError as error:
        return runtime._failure(error.code, error.message)
    except (OSError, ValueError, subprocess.SubprocessError):
        return runtime._failure('desktop_coding_failed', 'The native coding command could not complete')
