"""Native coding tools backed by the shared persistent command supervisor."""
from copy import deepcopy
import subprocess
import time

from jsonschema import Draft202012Validator

from app.core.config import get_settings
from app.core.errors import AppError
from app.services import desktop_processes, desktop_shell

RUN = 'desktop_run_command'
GET = 'desktop_get_command'
STOP = 'desktop_stop_command'
TOOL_NAMES = frozenset({RUN, GET, STOP})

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
        },
    },
    STOP: _PROCESS_PARAMETERS,
}
_DESCRIPTIONS = {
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
        'Use across subsequent turns to follow dependency installs, builds, tests and other persistent commands. '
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
        for name in (RUN, GET, STOP)
    ]


def execute(runtime, name, args, session_id, turn_id=None):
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
        if name == RUN:
            result = desktop_processes.start(runtime, session_id=session_id, turn_id=turn_id, **args)
        elif name == GET:
            deadline = time.monotonic() + args.get('wait_seconds', 0)
            result = desktop_processes.status(runtime, args['process_id'], session_id=session_id)
            while result['running'] and time.monotonic() < deadline:
                time.sleep(min(.1, max(0, deadline - time.monotonic())))
                result = desktop_processes.status(runtime, args['process_id'], session_id=session_id)
        else:
            result = desktop_processes.stop(runtime, args['process_id'], session_id=session_id)
        meta = {'tool': name, 'platform': 'windows_native'}
        if name != STOP and not result['running'] and result['exit_code'] not in (None, 0):
            meta.update(status='failed', reason='desktop_command_failed')
        return runtime._success(result, meta, [])
    except AppError as error:
        return runtime._failure(error.code, error.message)
    except (OSError, ValueError, subprocess.SubprocessError):
        return runtime._failure('desktop_coding_failed', 'The native coding command could not complete')
