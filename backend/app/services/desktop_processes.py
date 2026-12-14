"""Owner-scoped persistent Windows commands for native coding and previews."""
import atexit
import hashlib
import json
import os
from pathlib import Path
import queue
import subprocess
import threading
import time
from uuid import uuid4

from app.core.errors import AppError
from app.services import desktop_commands, desktop_file_io, desktop_preparation, desktop_shell

_processes = {}
_lock = threading.RLock()
_finished = threading.Condition()
MAX_PROCESSES = 8
MAX_LOG_BYTES = 65536


class NativeProcess:
    def __init__(self, runtime, session_id, prepared, binary, arguments, environment):
        self.id = uuid4().hex
        self.login = desktop_shell._login
        self.workspace_id = runtime.workspace_id
        self.actor_id = runtime.actor_id
        self.session_id = session_id
        self.root = prepared['root']
        self.scope = prepared['scope']
        self.cwd = prepared['absolute_path']
        self.shell = binary.name
        self.started = time.monotonic()
        self.finished = None
        self.total_bytes = 0
        self.close_lock = threading.Lock()
        self.output = bytearray()
        self.truncated = False
        self.stopped = False
        self.lock = threading.RLock()
        self.ready = queue.Queue(maxsize=1)
        self.process = None
        self.group = desktop_file_io._process_group()
        attach = self.group.__enter__()
        self.group_open = True
        try:
            helper = Path(__file__).with_name('desktop_process_worker.py')
            self.process = subprocess.Popen(desktop_file_io._worker_command(helper),
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0,
                env=desktop_commands.command_environment(),
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0, start_new_session=os.name != 'nt')
            attach(self.process)
            self.reader = threading.Thread(target=self._capture, daemon=True)
            self.reader.start()
            request = {'binary': str(binary), 'arguments': arguments, 'environment': environment,
                       'cwd_info': desktop_preparation.launch_proof(prepared)}
            encoded = json.dumps(request, ensure_ascii=False).encode('utf-8') + b'\n'
            if len(encoded) > desktop_commands._MAX_COMMAND_REQUEST_BYTES:
                raise AppError(413, 'desktop_process_invalid', 'Native process request is too large')
            self.process.stdin.write(encoded)
            self.process.stdin.flush()
            header = self.ready.get(timeout=10)
            if not header.get('ok'):
                raise AppError(503, header.get('code', 'desktop_process_failed'),
                               header.get('message', 'The native command could not start'))
            self.pid = header['pid']
        except BaseException:
            self.close()
            raise
        threading.Thread(target=self._watch, daemon=True).start()

    def _capture(self):
        try:
            header = self.process.stdout.readline(65537)
            self.ready.put(json.loads(header))
            while chunk := os.read(self.process.stdout.fileno(), 8192):
                with self.lock:
                    self.total_bytes += len(chunk)
                    self.output.extend(chunk)
                    if len(self.output) > MAX_LOG_BYTES:
                        del self.output[:-MAX_LOG_BYTES]
                        self.truncated = True
        except (OSError, ValueError):
            if self.ready.empty():
                self.ready.put({'ok': False})

    def _watch(self):
        while self.process.poll() is None:
            if desktop_shell._login != self.login:
                self.close()
                return
            time.sleep(.1)
        self.close(stopped=False)

    def close(self, *, stopped=True):
        # The watcher, a poll and cancellation may race. Never join while holding the capture lock.
        with self.close_lock:
            if self.finished is not None:
                return
            if self.group_open:
                self.stopped = stopped and self.process is not None and self.process.poll() is None
                self.group_open = False
                self.group.__exit__(None, None, None)
            if self.process is not None:
                self.process.wait(timeout=5)
                reader = getattr(self, 'reader', None)
                if reader is not None:
                    reader.join(timeout=2)
                for stream in (self.process.stdin, self.process.stdout):
                    if stream is not None and not stream.closed:
                        stream.close()
            with _finished:
                self.finished = time.monotonic()
                _finished.notify_all()

    def view(self, offset=0):
        code = self.process.poll()
        if code is not None:
            self.close(stopped=False)
        with self.lock:
            duration = int(((self.finished or time.monotonic()) - self.started) * 1000)
            first = self.total_bytes - len(self.output)
            start = min(self.total_bytes, max(offset, first))
            import codecs
            decoder = codecs.getincrementaldecoder('utf-8')('replace')
            text = decoder.decode(bytes(self.output[start - first:]), final=code is not None)
            cursor = self.total_bytes - len(decoder.getstate()[0])
            state = 'running' if code is None else 'stopped' if self.stopped else 'exited'
            return {'process_id': self.id, 'pid': self.pid, 'running': code is None,
                'status': state, 'canceled': self.stopped, 'termination_reason': None if code is None else state,
                'exit_code': None if self.stopped else code, 'cwd': self.cwd, 'root': self.root,
                'scope': self.scope, 'shell': self.shell, 'output': text.replace('\r\n', '\n'),
                'next_offset': cursor, 'total_output_bytes': self.total_bytes, 'truncated': offset < first,
                'duration_ms': duration, 'latency_ms': duration}


MAX_HISTORY = 100
HISTORY_TTL = 1800


def _prune():
    # Called under _lock. Closed jobs retain only bounded logs and metadata, not running slots.
    cutoff = time.monotonic() - HISTORY_TTL
    done = sorted((p.finished, key) for key, p in _processes.items() if p.finished is not None)
    for index, (when, key) in enumerate(done):
        if when < cutoff or index < len(done) - MAX_HISTORY:
            del _processes[key]


def list_processes(runtime, session_id):
    if not desktop_shell.enabled(runtime):
        raise AppError(403, 'desktop_shell_unavailable', 'The native desktop owner is unavailable')
    root, scope = desktop_preparation._root(runtime, session_id)
    with _lock:
        _prune()
        items = [p for p in _processes.values() if p.login == desktop_shell._login
                 and p.actor_id == runtime.actor_id and p.workspace_id == runtime.workspace_id
                 and p.session_id == session_id and (p.root, p.scope) == (str(root), scope)]
    keys = ('process_id', 'pid', 'status', 'exit_code', 'duration_ms', 'total_output_bytes')
    return {'processes': [{k: view[k] for k in keys} for view in (p.view() for p in reversed(items))]}


def start(runtime, command, *, session_id=None, shell='auto', cwd='.', turn_id=None, port=None):
    if not desktop_shell.enabled(runtime):
        raise AppError(403, 'desktop_shell_unavailable', 'The native desktop owner is unavailable')
    if not turn_id:
        raise AppError(403, 'desktop_shell_noninteractive', 'An interactive user turn is required')
    if (not isinstance(command, str) or not command.strip() or len(command) > 16000 or '\0' in command
            or shell not in ('auto', 'powershell', 'cmd') or not isinstance(cwd, str) or len(cwd) > 1024
            or port is not None and (type(port) is not int or not 1 <= port <= 65535)):
        raise AppError(422, 'desktop_process_invalid', 'Provide a Windows command, relative cwd and shell')
    session_id = session_id or getattr(runtime, '_result_session_id', None)
    if not desktop_shell._approval.acquire(blocking=False):
        raise AppError(409, 'desktop_shell_busy', 'Another native command is starting')
    try:
        prepared = desktop_preparation.directory(runtime, session_id, cwd)
        binary, arguments = desktop_commands.shell_command(command, shell, desktop_shell._system_directory())
        key = (desktop_shell._login[0], turn_id, hashlib.sha256(json.dumps(
            [str(binary), prepared['absolute_path'], arguments, 'persistent']).encode()).hexdigest())
        if key in desktop_shell._prompted:
            raise AppError(409, 'desktop_shell_already_requested', 'This command was already requested for this turn')
        confirmation = arguments[-1] + '\n\n[Persistent Windows process. Stops when canceled or the desktop host stops.]'
        if not desktop_shell._approve(binary, Path(prepared['absolute_path']), confirmation) or not desktop_shell.enabled(runtime):
            desktop_shell._prompted.append(key)
            raise AppError(403, 'desktop_shell_declined', 'Command declined or timed out')
        prepared = desktop_preparation.directory(runtime, session_id, cwd, initial=prepared, create=True)
        environment = desktop_commands.command_environment()
        if port is not None:
            environment.update(HOST='127.0.0.1', PORT=str(port), BROWSER='none')
        identity = (key, runtime.workspace_id, runtime.actor_id, session_id, prepared['scope'], prepared['identity'], port)
        with _lock:
            active = [item for item in _processes.values() if item.process.poll() is None]
            _prune()
            for item in active:
                if item.identity == identity and item.login == desktop_shell._login:
                    return {**item.view(), 'reused': True}
            if len(active) >= MAX_PROCESSES:
                raise AppError(429, 'desktop_process_limit', 'Stop an existing native command before starting another')
            process = NativeProcess(runtime, session_id, prepared, binary, arguments, environment)
            process.identity = identity
            _processes[process.id] = process
        if not desktop_shell.enabled(runtime):
            process.close()
            raise AppError(409, 'desktop_command_canceled', 'The native owner changed during launch')
        return process.view()
    except queue.Empty as error:
        raise AppError(504, 'desktop_process_timeout', 'The native command exceeded its launch deadline') from error
    finally:
        desktop_shell._approval.release()


def _owned(runtime, process_id, session_id):
    if not desktop_shell.enabled(runtime):
        raise AppError(403, 'desktop_shell_unavailable', 'The native desktop owner is unavailable')
    with _lock:
        _prune()
        process = _processes.get(process_id)
    if (process is None or process.login != desktop_shell._login or process.workspace_id != runtime.workspace_id
            or process.actor_id != runtime.actor_id or process.session_id != (session_id or getattr(runtime, '_result_session_id', None))):
        raise AppError(404, 'desktop_process_not_found', 'Native process was not found in this session')
    root, scope = desktop_preparation._root(runtime, process.session_id)
    if (str(root), scope) != (process.root, process.scope):
        process.close()
        raise AppError(409, 'desktop_shell_redirected', 'The native workspace changed after launch')
    return process


def status(runtime, process_id, *, session_id=None, offset=0):
    return _owned(runtime, process_id, session_id).view(offset)


def wait_many(runtime, process_ids, *, session_id, mode='all', timeout_seconds=30,
              offsets=None, output_chars=1200, cancel_check=None):
    """Wait for drained process exits. Only the caller thread touches its DB session."""
    deadline = time.monotonic() + timeout_seconds
    jobs = [_owned(runtime, key, session_id) for key in process_ids]
    predicate = any if mode == 'any' else all
    while True:
        if cancel_check and cancel_check():
            return None
        with _finished:
            if predicate(job.finished is not None for job in jobs):
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            # Check turn cancellation periodically, without polling logs or PIDs.
            _finished.wait(min(remaining, 0.5) if cancel_check else remaining)
        if desktop_shell._login != jobs[0].login:
            raise AppError(403, 'desktop_shell_unavailable', 'Desktop owner changed during wait')

    results = []
    for job in jobs:
        offset = (offsets or {}).get(job.id, 0)
        view = status(runtime, job.id, session_id=session_id, offset=offset)
        if offset > view['total_output_bytes']:
            raise AppError(422, 'desktop_coding_invalid', 'Offset exceeds process output length')
        row = {key: view[key] for key in ('process_id', 'running', 'status', 'exit_code', 'canceled',
               'duration_ms', 'total_output_bytes', 'next_offset', 'truncated')}
        text = view['output']
        row['output'] = text[-output_chars:] if output_chars else ''
        row['summary_clipped'] = len(text) > output_chars
        if row['summary_clipped']:
            row['read_from_offset'] = offset
        results.append(row)
    completed = [row['process_id'] for row in results if not row['running']]
    running = [row['process_id'] for row in results if row['running']]
    failed = [row['process_id'] for row in results if not row['running'] and row['exit_code'] != 0]
    return {'processes': results, 'completed_ids': completed, 'running_ids': running,
            'failed_ids': failed, 'timed_out': not completed if mode == 'any' else bool(running)}


def stop(runtime, process_id, *, session_id=None):
    process = _owned(runtime, process_id, session_id)
    process.close()
    return process.view()


def stop_all():
    with _lock:
        for process in _processes.values():
            process.close()
        _processes.clear()


atexit.register(stop_all)
