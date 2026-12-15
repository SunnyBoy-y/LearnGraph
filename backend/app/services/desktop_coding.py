"""Native coding tools backed by the shared persistent command supervisor."""
from copy import deepcopy
import json
import subprocess
import time

from jsonschema import Draft202012Validator

from app.core.config import get_settings
from app.core.errors import AppError
from app.services import desktop_platform, desktop_processes, desktop_shell

RUN = 'desktop_run_command'
GET = 'desktop_get_command'
STOP = 'desktop_stop_command'
LIST = 'desktop_list_processes'
WAIT = 'desktop_wait_commands'
TOOL_NAMES = frozenset({RUN, GET, STOP, LIST, WAIT})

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
    WAIT: {
        'type': 'object', 'additionalProperties': False, 'required': ['process_ids'],
        'properties': {
            'process_ids': {'type': 'array', 'items': _PROCESS_PARAMETERS['properties']['process_id'],
                            'minItems': 1, 'maxItems': 8, 'uniqueItems': True},
            'mode': {'type': 'string', 'enum': ['any', 'all'], 'default': 'all'},
            'timeout_seconds': {'type': 'integer', 'minimum': 0, 'maximum': 120, 'default': 30},
            'offsets': {'type': 'object', 'maxProperties': 8,
                        'additionalProperties': {'type': 'integer', 'minimum': 0}},
            'output_chars': {'type': 'integer', 'minimum': 0, 'maximum': 4000, 'default': 1200},
        },
    },
    STOP: _PROCESS_PARAMETERS,
    LIST: {'type': 'object', 'properties': {}, 'additionalProperties': False},
}
_DESCRIPTIONS = {
    WAIT: ('批量等待本会话后台任务。Wait for any/all of 1-8 commands, up to 120 seconds without stopping jobs. '
           'Returns bounded log tails; use offsets keyed by process_id from prior next_offset values. '
           'Use running_ids for the next wait, desktop_get_command with offset=read_from_offset for clipped logs.'),
    LIST: 'List running and recent desktop jobs for this session and project (up to 100 finished, 30 min).',
    RUN: (
        'Run a persistent CMD/PowerShell coding command automatically in the active EXE owner session '
        'on the desktop host. Use for project dependency installation, builds, '
        'tests, Git commands and development servers. Project dependency installs are allowed, including '
        'npm.cmd install, python -m venv .venv, and .venv/Scripts/python -m pip install. '
        'cwd is relative to the current project directory or desktop terminal workspace and defaults to ".". '
        'shell defaults to auto, preferring PowerShell. Commands use the host network and proxy settings. '
        'Returns process_id, output, exit_code and running. The command continues across turns until it exits, '
        'desktop_stop_command is called, or the desktop host stops. Prefer desktop_wait_commands for batches; desktop_get_command for output '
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
_MACOS_RUN_DESCRIPTION = (
    'Run a persistent zsh coding command automatically in the active app owner session '
    'on the macOS desktop host. Use for project dependency installation, builds, '
    'tests, Git commands and development servers. Project dependency installs are allowed, including '
    'npm install, python -m venv .venv, and .venv/bin/python -m pip install. '
    'cwd is relative to the current project directory or desktop terminal workspace and defaults to ".". '
    'shell defaults to auto, preferring zsh. Commands use the host network and proxy settings. '
    'Returns process_id, output, exit_code and running. The command continues across turns until it exits, '
    'desktop_stop_command is called, or the desktop host stops. Poll desktop_get_command for output '
    'and the exit code. A running command has exit_code=null.'
)


def _parameters(name):
    parameters = deepcopy(_PARAMETERS[name])
    if desktop_platform.runtime() == desktop_platform.MACOS and name == RUN:
        parameters['properties']['shell']['enum'] = ['auto', 'zsh', 'bash']
        parameters['properties'].pop('then', None)
    return parameters


def _description(name):
    if desktop_platform.runtime() == desktop_platform.MACOS and name == RUN:
        return _MACOS_RUN_DESCRIPTION
    return _DESCRIPTIONS[name]


def definitions(settings=None):
    """Disclose coding tools only inside a registered native host."""
    if not desktop_shell.is_native_host(settings if settings is not None else get_settings()):
        return []
    return [
        {'type': 'function', 'function': {
            'name': name,
            'description': _description(name),
            'parameters': _parameters(name),
        }}
        for name in (RUN, GET, STOP, LIST, WAIT)
    ]


def execute(runtime, name, args, session_id, turn_id=None, cancel_check=None):
    """Use the common runtime result tuple and the existing process lifecycle."""
    try:
        if not desktop_shell.is_native_host(runtime.settings) or not desktop_shell.enabled(runtime):
            raise AppError(403, 'desktop_coding_unavailable', 'The active registered desktop owner is required')
        if not isinstance(name, str) or name not in TOOL_NAMES:
            raise AppError(422, 'desktop_coding_invalid', 'Unknown native coding tool')
        schema = _parameters(name)
        if isinstance(args, dict):
            optional = schema['properties'].keys() - set(schema.get('required', ()))
            args = {k: v for k, v in args.items() if v is not None or k not in optional}
        if not Draft202012Validator(schema).is_valid(args):
            raise AppError(422, 'desktop_coding_invalid', 'Invalid native coding command arguments')
        if name == GET and type(args.get('wait_seconds', 0)) is not int:
            raise AppError(422, 'desktop_coding_invalid', 'wait_seconds must be an integer from 0 to 30')
        runtime._require_workspace_session(session_id)
        meta = {'tool': name, 'platform': desktop_platform.runtime_mode()}
        if name == WAIT:
            offsets = args.get('offsets', {})
            if (set(offsets).difference(args['process_ids']) or any(type(n) is not int for n in
                    [*offsets.values(), args.get('timeout_seconds', 30), args.get('output_chars', 1200)])):
                raise AppError(422, 'desktop_coding_invalid', 'Use integer limits and offsets for requested jobs only')
            result = desktop_processes.wait_many(runtime, session_id=session_id, cancel_check=cancel_check, **args)
            if result is None:
                return json.dumps({'error': 'desktop_turn_cancelled'}), {'status': 'cancelled'}, []
            if result['failed_ids']:
                meta.update(
                    status='failed',
                    reason='desktop_command_failed',
                    error_code='desktop_command_failed',
                    error_category='execution',
                    retryable=False,
                    side_effects='unknown',
                    execution_status='completed',
                    task_status='failed',
                    failed_ids=list(result['failed_ids']),
                )
            else:
                meta.update(execution_status='completed', task_status='completed' if not result.get('running_ids') else 'running')
            return runtime._success(result, meta, [])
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
        meta['execution_status'] = 'completed'
        if 'exit_code' in result:
            meta['exit_code'] = result.get('exit_code')
        if 'process_id' in result:
            meta['process_id'] = result.get('process_id')
        if name != STOP and result.get('canceled'):
            meta.update(
                status='failed',
                reason='desktop_command_canceled',
                error_code='desktop_command_canceled',
                error_category='execution',
                retryable=False,
                side_effects='unknown',
                task_status='canceled',
            )
        elif name != STOP and not result['running'] and result['exit_code'] not in (None, 0):
            meta.update(
                status='failed',
                reason='desktop_command_failed',
                error_code='desktop_command_failed',
                error_category='execution',
                retryable=False,
                side_effects='unknown',
                task_status='failed',
            )
        else:
            meta['task_status'] = 'running' if result.get('running') else 'completed'
        return runtime._success(result, meta, [])
    except AppError as error:
        return runtime._failure(error.code, error.message)
    except (OSError, ValueError, subprocess.SubprocessError):
        return runtime._failure('desktop_coding_failed', 'The native coding command could not complete')
