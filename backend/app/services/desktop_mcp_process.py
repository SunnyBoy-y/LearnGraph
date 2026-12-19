"""Lightweight stdio process lifecycle; no HTTP framework or database imports."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import subprocess
import sys

from contextlib import contextmanager


@contextmanager
def _contained():
    """Stop the launched server on normal stop; the parent group also kills it on cancel."""
    if os.name == 'nt':
        from app.services.desktop_commands import command_job
        with command_job() as attach:
            yield attach
        return
    processes = []
    try:
        yield processes.append
    finally:
        for process in processes:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
from sandbox.mcp_session import execute_session


def execute_native_session(command, request, *, environment, timeout, max_bytes):
    env = dict(environment)
    env.update(PYTHONIOENCODING='utf-8', PYTHONUTF8='1')
    envelope = json.dumps(command, ensure_ascii=False).encode('utf-8')+b'\n'
    with ExitStack() as jobs:
        attach = jobs.enter_context(_contained())
        def launch(_command, **_kwargs):
            cache_options = ['-X', f'pycache_prefix={sys.pycache_prefix}'] if sys.pycache_prefix else []
            process = subprocess.Popen([sys.executable, '-I', '-S', *cache_options, str(Path(__file__).with_name('desktop_mcp_child.py').resolve())],
                env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                shell=False, bufsize=0,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
            try:
                attach(process)
                remaining = memoryview(envelope)
                while remaining:
                    written = process.stdin.write(remaining)
                    if not written:
                        raise OSError('Native MCP bootstrap closed its input')
                    remaining = remaining[written:]
                return process
            except BaseException:
                jobs.close()
                process.wait(timeout=5)
                for stream in (process.stdin, process.stdout, process.stderr):
                    stream.close()
                raise
        return execute_session(command, request, timeout=timeout, max_bytes=max_bytes,
            process_factory=launch, stop_process=lambda _process: jobs.close())
