"""One private Docker exec stream per live runner, with independent child watchdogs."""
from __future__ import annotations

import json
import threading
import time
from concurrent.futures import Future
from itertools import count

from sandboxd.runtime.supervisor import SUPERVISOR

# This program runs under isolated Python in the container. Only the parent
# owns the control stream. Watchdogs can outlive a disconnected sandboxd.
PROGRAM = 'WATCHDOG = ' + repr(SUPERVISOR) + '\n' + r'''
import ctypes, json, os, selectors, shutil, signal, sqlite3, subprocess, sys, time
from pathlib import Path

watchdog = compile(WATCHDOG, '<execution-supervisor>', 'exec')
selector = selectors.DefaultSelector()
wake_read, wake_write = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
signal.set_wakeup_fd(wake_write)
signal.signal(signal.SIGCHLD, lambda *_: None)
selector.register(wake_read, selectors.EVENT_READ)
selector.register(0, selectors.EVENT_READ)
children = {}

def emit(value):
    print(json.dumps(value, separators=(',', ':')), flush=True)

def launch(spec):
    pid = os.fork()
    if pid:
        children[pid] = spec['id']
        return
    try:
        signal.set_wakeup_fd(-1)
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        selector.close()
        os.close(wake_read)
        os.close(wake_write)
        with open('/dev/null', 'rb+') as null:
            for fd in (0, 1, 2):
                os.dup2(null.fileno(), fd)
        sys.argv = ['supervisor', json.dumps(spec)]
        exec(watchdog, {'__name__': '__main__'})
    finally:
        os._exit(0)

def process(req):
    op = req['op']
    if op == 'ping':
        return True
    if op == 'start':
        spec = req['spec']
        if spec['id'] not in children.values():
            launch(spec)
    elif op == 'dirs':
        for name in ('inputs','work','outputs'):
            directory = Path(req['root']) / name
            if not directory.is_dir():
                directory.mkdir(parents=True, exist_ok=True)
    elif op == 'forget':
        key = req['id']
        if req['retain']:
            db = sqlite3.connect('/tmp/learngraph-completed.sqlite3', timeout=1)
            try:
                db.execute('CREATE TABLE IF NOT EXISTS completed (execution_id TEXT PRIMARY KEY)')
                db.execute('INSERT OR IGNORE INTO completed VALUES (?)', (key,))
                db.execute('DELETE FROM completed WHERE rowid NOT IN (SELECT rowid FROM completed ORDER BY rowid DESC LIMIT 1000)')
                db.commit()
            finally:
                db.close()
        shutil.rmtree('/tmp/learngraph-exec-' + key, ignore_errors=True)
        Path('/tmp/learngraph-cancel-' + key).unlink(missing_ok=True)
    elif op == 'cancel':
        Path('/tmp/learngraph-cancel-' + req['id']).touch()
    elif op == 'read':
        path = Path('/tmp/learngraph-exec-' + req['id']) / 'result.json'
        try:
            return json.loads(path.read_text())
        except FileNotFoundError:
            return None
    else:
        raise ValueError('unknown command')
    return True

buffer = bytearray()
while True:
    for key, _ in selector.select():
        if key.fd == wake_read:
            os.read(wake_read, 65536)
            while children:
                pid, _ = os.waitpid(-1, os.WNOHANG)
                if not pid: break
                execution = children.pop(pid, None)
                if execution:
                    try:
                        result = process({'op':'read', 'id':execution})
                    except (OSError, ValueError):
                        result = None
                    emit({'finished':execution, 'result':result})
            continue
        chunk = os.read(0, 65536)
        if not chunk: sys.exit(0)
        buffer.extend(chunk)
        while b'\n' in buffer:
            raw, _, buffer = buffer.partition(b'\n')
            req = json.loads(raw)
            try:
                emit({'seq':req['seq'], 'value':process(req)})
            except Exception:
                emit({'seq':req['seq'], 'error':True})
'''


class ResidentRunner:
    def __init__(self, stream, read_frame):
        self.stream = stream
        self.read_frame = read_frame
        self.lock = threading.Lock()
        self.send_lock = threading.Lock()
        self.requests = {}
        self.events = {}
        self.completed = {}
        self.seq = count()
        self.closed = False
        threading.Thread(target=self._receive, name='sandbox-runner-events', daemon=True).start()

    def _receive(self):
        buffer = bytearray()
        try:
            while frame := self.read_frame(self.stream):
                kind, payload = frame
                if kind != 1:
                    continue
                buffer.extend(payload)
                if len(buffer) > 32 * 1024**2:
                    break
                while b'\n' in buffer:
                    raw, _, buffer = buffer.partition(b'\n')
                    reply = json.loads(raw)
                    with self.lock:
                        if 'finished' in reply:
                            event = self.events.get(reply['finished'])
                            if event:
                                result = reply.get('result')
                                if result and len(self.completed) < 32:
                                    self.completed[reply['finished']] = result
                                event.set()
                        else:
                            future = self.requests.pop(reply['seq'], None)
                            if future:
                                future.set_result(reply)
        except (OSError, ValueError, KeyError):
            pass
        finally:
            self.close()

    def call(self, op, **fields):
        future = Future()
        with self.lock:
            if self.closed:
                raise OSError('runner closed')
            if op == 'read' and fields['id'] in self.completed:
                return self.completed.pop(fields['id'])
            seq = next(self.seq)
            self.requests[seq] = future
            if op == 'start':
                self.events.setdefault(fields['spec']['id'], threading.Event())
        message = json.dumps(dict(seq=seq, op=op, **fields)).encode() + b'\n'
        try:
            with self.send_lock:
                sock = getattr(self.stream, '_sock', self.stream)
                sock.sendall(message)
            reply = future.result(timeout=2)
            if reply.get('error'):
                raise OSError('runner operation failed')
            return reply['value']
        finally:
            with self.lock:
                self.requests.pop(seq, None)

    def wait(self, key, seconds):
        with self.lock:
            event = self.events.get(key)
        if event:
            event.wait(seconds)
        else:
            time.sleep(min(.05, seconds))

    def forget(self, key):
        with self.lock:
            self.events.pop(key, None)
            self.completed.pop(key, None)

    def close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            for future in self.requests.values():
                future.set_exception(OSError('runner disconnected'))
            self.requests.clear()
            for event in self.events.values():
                event.set()
            self.events.clear()
            self.completed.clear()
        try:
            sock = getattr(self.stream, '_sock', self.stream)
            if hasattr(sock, 'shutdown'):
                sock.shutdown(2)
        except (OSError, NotImplementedError, ValueError):
            pass
        try:
            self.stream.close()
        except OSError:
            pass
