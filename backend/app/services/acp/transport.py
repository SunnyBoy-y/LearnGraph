from __future__ import annotations

import asyncio
from collections import deque
import json
import logging
import os
import shutil
import subprocess
import threading
from typing import Any

from acp.exceptions import RequestError

logger = logging.getLogger(__name__)

DEFAULT_STDOUT_LIMIT = 4 * 1024 * 1024
DEFAULT_STDERR_TAIL_LINES = 100

_SAFE_ENV_KEYS = frozenset(
    {
        "PATH",
        "HOME",
        "USERPROFILE",
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "LANG",
        "LC_ALL",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "ALL_PROXY",
    }
)


class ACPTransportError(RuntimeError):
    """Raised when the stdio ACP transport cannot communicate with the agent."""


class ACPRPCError(ACPTransportError):
    """Backward-compatible JSON-RPC error carrying code/message/data."""

    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(f"ACP JSON-RPC error {code}: {message}")
        self.code = code
        self.rpc_message = message
        self.data = data

    def to_request_error(self) -> RequestError:
        return RequestError(self.code, self.rpc_message, self.data)


class PopenNdjsonTransport:
    """Windows-safe ``acp._transport.Transport`` over ``subprocess.Popen`` stdio.

    Unlike ``acp.transports.spawn_stdio_transport``, which calls
    ``asyncio.create_subprocess_exec`` (unsupported under Windows
    ``SelectorEventLoop`` used by ``uvicorn --reload``), this transport pumps
    stdin/stdout/stderr using daemon threads and ``loop.call_soon_threadsafe``.
    """

    def __init__(
        self,
        command: list[str],
        args: list[str] | None = None,
        *,
        env: dict[str, str] | None = None,
        cwd: str | None = None,
        stdout_limit: int = DEFAULT_STDOUT_LIMIT,
    ) -> None:
        self.command = list(command)
        self.args = list(args or [])
        self.env = dict(env or {})
        self.cwd = cwd
        self.stdout_limit = stdout_limit

        self._proc: subprocess.Popen[bytes] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._inbox: asyncio.Queue[dict[str, Any] | None] | None = None
        self._write_lock = asyncio.Lock()
        self._start_lock = asyncio.Lock()
        self._reader_thread: threading.Thread | None = None
        self._stderr_thread: threading.Thread | None = None
        self._stderr_tail: deque[str] = deque(maxlen=DEFAULT_STDERR_TAIL_LINES)
        self._closed = False
        self._eof_enqueued = False

    @property
    def running(self) -> bool:
        return self._proc is not None and self._proc.poll() is None and not self._closed

    @property
    def pid(self) -> int | None:
        return self._proc.pid if self._proc is not None else None

    @property
    def stderr_tail(self) -> str:
        return "\n".join(self._stderr_tail)

    async def start(self) -> None:
        async with self._start_lock:
            if self.running:
                return
            if self._proc is not None:
                await self.close()
            self._closed = False
            self._eof_enqueued = False
            self._loop = asyncio.get_running_loop()
            self._inbox = asyncio.Queue()

            env = {
                key: value
                for key, value in os.environ.items()
                if key.upper() in _SAFE_ENV_KEYS
            }
            env.update(self.env)
            env.setdefault("PYTHONUTF8", "1")
            env.setdefault("PYTHONIOENCODING", "utf-8")

            if not self.command:
                raise ACPTransportError("ACP command is empty")
            executable = self.command[0]
            if not os.path.isabs(executable):
                resolved = shutil.which(executable)
                if resolved:
                    executable = resolved
            argv = self._build_spawn_argv(executable, [*self.command[1:], *self.args])

            kwargs: dict[str, Any] = {
                "stdin": subprocess.PIPE,
                "stdout": subprocess.PIPE,
                "stderr": subprocess.PIPE,
                "env": env,
                "cwd": self.cwd or None,
                "bufsize": 0,
            }
            if os.name == "nt":
                kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
            try:
                self._proc = subprocess.Popen(argv, **kwargs)
            except (OSError, ValueError) as exc:
                raise ACPTransportError(f"Failed to start ACP process: {exc}") from exc

            self._reader_thread = threading.Thread(
                target=self._read_loop_thread,
                args=(self._proc, self._loop, self._inbox),
                name=f"acp-stdout-{self._proc.pid}",
                daemon=True,
            )
            self._stderr_thread = threading.Thread(
                target=self._drain_stderr_thread,
                args=(self._proc,),
                name=f"acp-stderr-{self._proc.pid}",
                daemon=True,
            )
            self._reader_thread.start()
            self._stderr_thread.start()
            logger.info("Started ACP stdio process pid=%s cmd=%s", self._proc.pid, executable)

    async def send(self, message: dict[str, Any]) -> None:
        if self._proc is None or self._proc.stdin is None or self._closed:
            raise ACPTransportError("ACP stdin is closed")
        line = (json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\n").encode(
            "utf-8"
        )
        async with self._write_lock:
            proc = self._proc
            if proc is None or proc.stdin is None or self._closed:
                raise ACPTransportError("ACP stdin is closed")
            try:
                await asyncio.to_thread(self._write_line_sync, proc.stdin, line)
            except (BrokenPipeError, ConnectionResetError, OSError, ValueError) as exc:
                raise ACPTransportError(f"Failed writing to ACP stdin: {exc}") from exc

    async def receive(self) -> dict[str, Any] | None:
        if self._inbox is None:
            return None
        return await self._inbox.get()

    @staticmethod
    def _build_spawn_argv(executable: str, tail_args: list[str]) -> list[str]:
        if os.name == "nt":
            lower = executable.lower()
            if lower.endswith(".ps1"):
                base = executable[:-4]
                for ext in (".exe", ".cmd", ".bat"):
                    sibling = base + ext
                    if os.path.isfile(sibling):
                        executable = sibling
                        lower = executable.lower()
                        break
            if lower.endswith((".cmd", ".bat")):
                comspec = os.environ.get("COMSPEC", "cmd.exe")
                return [comspec, "/d", "/s", "/c", executable, *tail_args]
            if lower.endswith(".ps1"):
                shell = shutil.which("pwsh") or shutil.which("powershell") or "powershell.exe"
                return [shell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", executable, *tail_args]
        return [executable, *tail_args]

    @staticmethod
    def _write_line_sync(stream: Any, line: bytes) -> None:
        stream.write(line)
        stream.flush()

    def _enqueue(
        self,
        loop: asyncio.AbstractEventLoop,
        inbox: asyncio.Queue[dict[str, Any] | None],
        item: dict[str, Any] | None,
    ) -> None:
        if loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(inbox.put_nowait, item)
        except RuntimeError:
            pass

    def _read_loop_thread(
        self,
        proc: subprocess.Popen[bytes],
        loop: asyncio.AbstractEventLoop,
        inbox: asyncio.Queue[dict[str, Any] | None],
    ) -> None:
        stdout = proc.stdout
        if stdout is None:
            self._enqueue_eof(loop, inbox)
            return
        try:
            while not self._closed:
                raw = stdout.readline(self.stdout_limit + 1)
                if not raw:
                    break
                if len(raw) > self.stdout_limit and not raw.endswith(b"\n"):
                    logger.warning("Dropping oversized ACP stdout line (>%d bytes)", self.stdout_limit)
                    while raw and not raw.endswith(b"\n") and not self._closed:
                        raw = stdout.readline(self.stdout_limit + 1)
                    continue
                text = raw.decode("utf-8", errors="replace").strip()
                if not text:
                    continue
                try:
                    message = json.loads(text)
                except ValueError:
                    logger.warning("Ignoring non-JSON line from ACP stdout: %s", text[:240])
                    continue
                if not isinstance(message, dict):
                    continue
                self._enqueue(loop, inbox, message)
        except Exception as exc:
            if not self._closed:
                logger.exception("ACP stdout read loop failed: %s", exc)
        finally:
            self._enqueue_eof(loop, inbox)

    def _enqueue_eof(
        self,
        loop: asyncio.AbstractEventLoop,
        inbox: asyncio.Queue[dict[str, Any] | None],
    ) -> None:
        if self._eof_enqueued:
            return
        self._eof_enqueued = True
        self._enqueue(loop, inbox, None)

    def _drain_stderr_thread(self, proc: subprocess.Popen[bytes]) -> None:
        stderr = proc.stderr
        if stderr is None:
            return
        try:
            while not self._closed:
                raw = stderr.readline(16384)
                if not raw:
                    break
                line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
                if line:
                    self._stderr_tail.append(line)
        except Exception:
            pass

    async def close(self) -> None:
        if self._closed and self._proc is None:
            return
        self._closed = True
        proc = self._proc
        self._proc = None
        loop = self._loop
        inbox = self._inbox
        if proc is not None and proc.poll() is None:
            if proc.stdin is not None:
                try:
                    proc.stdin.close()
                except Exception:
                    pass
            try:
                await asyncio.to_thread(proc.wait, 2.0)
            except subprocess.TimeoutExpired:
                await asyncio.to_thread(self._terminate_process_tree_sync, proc)
        if loop is not None and inbox is not None:
            self._enqueue_eof(loop, inbox)
        for thread in (self._reader_thread, self._stderr_thread):
            if thread is not None and thread.is_alive():
                await asyncio.to_thread(thread.join, 1.0)
        self._reader_thread = None
        self._stderr_thread = None
        self._loop = None

    @staticmethod
    def _terminate_process_tree_sync(proc: subprocess.Popen[bytes]) -> None:
        if os.name == "nt" and proc.pid:
            try:
                subprocess.run(
                    ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=subprocess.CREATE_NO_WINDOW,
                    timeout=3.0,
                    check=False,
                )
                proc.wait(timeout=2.0)
                return
            except Exception:
                pass
        try:
            proc.terminate()
            proc.wait(timeout=2.0)
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=2.0)
            except Exception:
                pass
