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
        with self.lock:
            if stopped:
                self.stopped = True
            if self.group_open:
                self.group_open = False
                self.group.__exit__(None, None, None)
        if self.process is not None:
            self.process.wait(timeout=5)
            reader = getattr(self, 'reader', None)
            if reader is not None and reader is not threading.current_thread():
                reader.join(timeout=2)
            for stream in (self.process.stdin, self.process.stdout):
                if stream is not None and not stream.closed:
                    stream.close()

    def view(self):
        with self.lock:
            code = self.process.poll()
            return {'process_id': self.id, 'pid': self.pid, 'running': code is None,
                'status': 'running' if code is None else 'stopped' if self.stopped else 'exited',
                'exit_code': code, 'cwd': self.cwd, 'root': self.root, 'scope': self.scope, 'shell': self.shell,
                'output': bytes(self.output).decode('utf-8', errors='replace').replace('\r\n', '\n'),
                'truncated': self.truncated, 'latency_ms': int((time.monotonic() - self.started) * 1000)}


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
        desktop_shell._prompted.append(key)
        confirmation = arguments[-1] + '\n\n[Persistent Windows process. Stops when canceled or the desktop host stops.]'
        if not desktop_shell._approve(binary, Path(prepared['absolute_path']), confirmation) or not desktop_shell.enabled(runtime):
            raise AppError(403, 'desktop_shell_declined', 'Command declined or timed out')
        prepared = desktop_preparation.directory(runtime, session_id, cwd, initial=prepared, create=True)
        environment = desktop_commands.command_environment()
        if port is not None:
            environment.update(HOST='127.0.0.1', PORT=str(port), BROWSER='none')
        with _lock:
            for key, item in list(_processes.items()):
                if item.process.poll() is not None:
                    item.close(stopped=False)
                    del _processes[key]
            if len(_processes) >= MAX_PROCESSES:
                raise AppError(429, 'desktop_process_limit', 'Stop an existing native command before starting another')
            process = NativeProcess(runtime, session_id, prepared, binary, arguments, environment)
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
        process = _processes.get(process_id)
    if (process is None or process.login != desktop_shell._login or process.workspace_id != runtime.workspace_id
            or process.actor_id != runtime.actor_id or process.session_id != (session_id or getattr(runtime, '_result_session_id', None))):
        raise AppError(404, 'desktop_process_not_found', 'Native process was not found in this session')
    root, scope = desktop_preparation._root(runtime, process.session_id)
    if (str(root), scope) != (process.root, process.scope):
        process.close()
        raise AppError(409, 'desktop_shell_redirected', 'The native workspace changed after launch')
    return process


def status(runtime, process_id, *, session_id=None):
    return _owned(runtime, process_id, session_id).view()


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
