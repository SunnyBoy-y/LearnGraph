from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field
import logging
import os
from pathlib import Path
import shutil
import subprocess
import threading
from typing import Any
from uuid import uuid4

from acp.interfaces import Client as SDKACPClient
from acp.schema import (
    CreateTerminalResponse,
    EnvVariable,
    KillTerminalResponse,
    PermissionOption,
    ReadTextFileResponse,
    ReleaseTerminalResponse,
    RequestPermissionResponse,
    TerminalExitStatus,
    TerminalOutputResponse,
    ToolCallUpdate,
    WaitForTerminalExitResponse,
    WriteTextFileResponse,
)

from app.services.acp.permission_gate import ACPPermissionGate
from app.services.acp.transport import ACPRPCError

logger = logging.getLogger(__name__)

MAX_FS_BYTES = 2 * 1024 * 1024
DEFAULT_TERMINAL_OUTPUT_LIMIT = 64 * 1024

_SAFE_TERMINAL_ENV = frozenset(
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
    }
)


def resolve_confined_path(root: Path, raw_path: str) -> Path:
    if not raw_path or not isinstance(raw_path, str):
        raise ACPRPCError(-32602, "path must be a non-empty string")
    root_resolved = root.resolve()
    candidate = Path(raw_path)
    resolved = (root_resolved / candidate).resolve() if not candidate.is_absolute() else candidate.resolve()
    if not resolved.is_relative_to(root_resolved):
        raise ACPRPCError(-32602, f"Path escapes session workspace root: {raw_path}")
    return resolved


@dataclass(frozen=True)
class SessionBridgeBinding:
    workspace_id: str
    chat_session_id: str
    external_session_id: str
    root: Path


@dataclass
class _ManagedTerminal:
    terminal_id: str
    external_session_id: str
    proc: subprocess.Popen[bytes]
    output_limit: int
    buffer: bytearray = field(default_factory=bytearray)
    truncated: bool = False
    reader_thread: threading.Thread | None = None
    lock: threading.Lock = field(default_factory=threading.Lock)
    exit_code: int | None = None
    released: bool = False

    def append_output(self, chunk: bytes) -> None:
        if not chunk:
            return
        with self.lock:
            self.buffer.extend(chunk)
            if len(self.buffer) > self.output_limit:
                overflow = len(self.buffer) - self.output_limit
                del self.buffer[:overflow]
                self.truncated = True

    def exit_status(self) -> dict[str, Any] | None:
        code = self.exit_code if self.exit_code is not None else self.proc.poll()
        if code is None:
            return None
        return {"exitCode": code, "signal": None}


class ACPTerminalManager:
    """Manages child terminal processes created by ACP agents."""

    def __init__(self) -> None:
        self._terminals: dict[str, _ManagedTerminal] = {}

    async def create(
        self,
        *,
        external_session_id: str,
        root: Path,
        command: str,
        args: list[str] | None = None,
        env_entries: Any = None,
        cwd: str | None = None,
        output_byte_limit: int | None = None,
    ) -> dict[str, str]:
        if not command or not isinstance(command, str):
            raise ACPRPCError(-32602, "terminal/create requires a non-empty command")
        target_cwd = resolve_confined_path(root, cwd) if cwd else root.resolve()
        if not target_cwd.is_dir():
            raise ACPRPCError(-32602, f"Working directory does not exist: {target_cwd}")

        env = {k: v for k, v in os.environ.items() if k.upper() in _SAFE_TERMINAL_ENV}
        env.setdefault("PYTHONUTF8", "1")
        if isinstance(env_entries, list):
            for entry in env_entries:
                if isinstance(entry, dict) and entry.get("name") is not None:
                    env[str(entry["name"])] = str(entry.get("value") or "")
        elif isinstance(env_entries, dict):
            for k, v in env_entries.items():
                env[str(k)] = str(v)

        executable = command
        if not os.path.isabs(executable):
            resolved = shutil.which(executable)
            if resolved:
                executable = resolved

        kwargs: dict[str, Any] = {
            "stdout": subprocess.PIPE,
            "stderr": subprocess.STDOUT,
            "stdin": subprocess.DEVNULL,
            "cwd": str(target_cwd),
            "env": env,
        }
        if os.name == "nt":
            kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        try:
            proc = subprocess.Popen(
                [executable, *[str(a) for a in (args or [])]],
                **kwargs,
            )
        except (OSError, ValueError) as exc:
            raise ACPRPCError(-32000, f"Failed to spawn terminal command: {exc}") from exc

        terminal_id = f"term-{uuid4().hex[:12]}"
        limit = max(1024, int(output_byte_limit or DEFAULT_TERMINAL_OUTPUT_LIMIT))
        term = _ManagedTerminal(
            terminal_id=terminal_id,
            external_session_id=external_session_id,
            proc=proc,
            output_limit=limit,
        )
        term.reader_thread = threading.Thread(
            target=self._pump_output_thread,
            args=(term,),
            name=f"acp-term-{terminal_id}",
            daemon=True,
        )
        term.reader_thread.start()
        self._terminals[terminal_id] = term
        return {"terminalId": terminal_id}

    @staticmethod
    def _pump_output_thread(term: _ManagedTerminal) -> None:
        stdout = term.proc.stdout
        if stdout is None:
            return
        try:
            while not term.released:
                chunk = stdout.read(4096)
                if not chunk:
                    break
                term.append_output(chunk)
        except Exception:
            pass
        finally:
            try:
                term.exit_code = term.proc.wait()
            except Exception:
                term.exit_code = term.proc.poll()

    def _get(self, terminal_id: str, external_session_id: str | None = None) -> _ManagedTerminal:
        term = self._terminals.get(terminal_id)
        if term is None:
            raise ACPRPCError(-32002, f"Terminal not found: {terminal_id}")
        if external_session_id is not None and term.external_session_id != external_session_id:
            raise ACPRPCError(-32002, f"Terminal not found for session: {terminal_id}")
        return term

    def output(self, terminal_id: str, *, external_session_id: str | None = None) -> dict[str, Any]:
        term = self._get(terminal_id, external_session_id)
        with term.lock:
            decoded = term.buffer.decode("utf-8", errors="replace")
            truncated = term.truncated
        return {
            "output": decoded,
            "truncated": truncated,
            "exitStatus": term.exit_status(),
        }

    async def wait_for_exit(
        self, terminal_id: str, *, external_session_id: str | None = None,
    ) -> dict[str, Any]:
        term = self._get(terminal_id, external_session_id)
        code = await asyncio.to_thread(term.proc.wait)
        term.exit_code = code
        if term.reader_thread is not None and term.reader_thread.is_alive():
            await asyncio.to_thread(term.reader_thread.join, 2.0)
        return {"exitCode": code, "signal": None}

    async def kill(
        self, terminal_id: str, *, external_session_id: str | None = None,
    ) -> dict[str, Any]:
        term = self._get(terminal_id, external_session_id)
        await asyncio.to_thread(self._terminate_proc_sync, term.proc)
        term.exit_code = term.proc.poll()
        return {}

    async def release(
        self, terminal_id: str, *, external_session_id: str | None = None,
    ) -> dict[str, Any]:
        if external_session_id is not None:
            existing = self._terminals.get(terminal_id)
            if existing is None:
                return {}
            if existing.external_session_id != external_session_id:
                raise ACPRPCError(-32002, f"Terminal not found for session: {terminal_id}")
        term = self._terminals.pop(terminal_id, None)
        if term is None:
            return {}
        term.released = True
        if term.proc.poll() is None:
            await asyncio.to_thread(self._terminate_proc_sync, term.proc)
        if term.reader_thread is not None and term.reader_thread.is_alive():
            await asyncio.to_thread(term.reader_thread.join, 1.0)
        return {}

    async def release_session(self, external_session_id: str) -> None:
        ids = [
            tid for tid, t in self._terminals.items() if t.external_session_id == external_session_id
        ]
        for tid in ids:
            await self.release(tid)

    async def close_all(self) -> None:
        for tid in list(self._terminals.keys()):
            await self.release(tid)

    @staticmethod
    def _terminate_proc_sync(proc: subprocess.Popen[bytes]) -> None:
        if proc.poll() is not None:
            return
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


class ACPClientBridge(SDKACPClient):
    """Implements the official ACP SDK ``Client`` interface over desktop services."""

    def __init__(
        self,
        permission_gate: ACPPermissionGate,
        event_sink: Callable[[str, dict[str, Any]], None] | None = None,
        update_sink: Callable[[str, Any], None] | None = None,
    ) -> None:
        self.permissions = permission_gate
        self.terminals = ACPTerminalManager()
        self._event_sink = event_sink
        self._update_sink = update_sink
        self._sessions: dict[str, SessionBridgeBinding] = {}

    def set_event_sink(self, sink: Callable[[str, dict[str, Any]], None]) -> None:
        self._event_sink = sink

    def set_update_sink(self, sink: Callable[[str, Any], None]) -> None:
        self._update_sink = sink

    async def session_update(self, session_id: str, update: Any, **kwargs: Any) -> None:
        if self._update_sink is not None:
            self._update_sink(session_id, update)

    async def request_permission(
        self,
        session_id: str,
        tool_call: ToolCallUpdate,
        options: list[PermissionOption],
        **kwargs: Any,
    ) -> RequestPermissionResponse:
        try:
            binding = self._require_session(session_id)
        except ACPRPCError as exc:
            raise exc.to_request_error() from exc

        def _emit(event: dict[str, Any]) -> None:
            if self._event_sink is not None:
                self._event_sink(session_id, event)

        tool_call_dict = (
            tool_call.model_dump(by_alias=True, exclude_none=True)
            if hasattr(tool_call, "model_dump")
            else dict(tool_call or {})
        )
        option_dicts = [
            opt.model_dump(by_alias=True, exclude_none=True) if hasattr(opt, "model_dump") else dict(opt)
            for opt in (options or [])
        ]
        raw = await self.permissions.request_permission(
            workspace_id=binding.workspace_id,
            chat_session_id=binding.chat_session_id,
            external_session_id=session_id,
            tool_call=tool_call_dict,
            options=option_dicts,
            emit_event=_emit,
        )
        return RequestPermissionResponse.model_validate(raw)

    async def read_text_file(
        self,
        session_id: str,
        path: str,
        line: int | None = None,
        limit: int | None = None,
        **kwargs: Any,
    ) -> ReadTextFileResponse:
        try:
            binding = self._require_session(session_id)
            res = self._read_text_file(binding.root, {"path": path, "line": line, "limit": limit})
            return ReadTextFileResponse(content=res["content"])
        except ACPRPCError as exc:
            raise exc.to_request_error() from exc

    async def write_text_file(
        self,
        session_id: str,
        path: str,
        content: str,
        **kwargs: Any,
    ) -> WriteTextFileResponse:
        try:
            binding = self._require_session(session_id)
            self._write_text_file(binding.root, {"path": path, "content": content})
            return WriteTextFileResponse()
        except ACPRPCError as exc:
            raise exc.to_request_error() from exc

    async def create_terminal(
        self,
        session_id: str,
        command: str,
        args: list[str] | None = None,
        env: list[EnvVariable] | None = None,
        cwd: str | None = None,
        output_byte_limit: int | None = None,
        **kwargs: Any,
    ) -> CreateTerminalResponse:
        try:
            binding = self._require_session(session_id)
            env_entries = [
                e.model_dump(by_alias=True, exclude_none=True) if hasattr(e, "model_dump") else e
                for e in (env or [])
            ] or None
            res = await self.terminals.create(
                external_session_id=session_id,
                root=binding.root,
                command=command,
                args=args,
                env_entries=env_entries,
                cwd=cwd,
                output_byte_limit=output_byte_limit,
            )
            return CreateTerminalResponse(terminal_id=res["terminalId"])
        except ACPRPCError as exc:
            raise exc.to_request_error() from exc

    async def terminal_output(
        self,
        session_id: str,
        terminal_id: str,
        **kwargs: Any,
    ) -> TerminalOutputResponse:
        try:
            self._require_session(session_id)
            res = self.terminals.output(terminal_id, external_session_id=session_id)
            raw_exit = res.get("exitStatus")
            exit_status = (
                TerminalExitStatus(exit_code=raw_exit.get("exitCode"), signal=raw_exit.get("signal"))
                if isinstance(raw_exit, dict)
                else None
            )
            return TerminalOutputResponse(
                output=res["output"],
                truncated=bool(res["truncated"]),
                exit_status=exit_status,
            )
        except ACPRPCError as exc:
            raise exc.to_request_error() from exc

    async def wait_for_terminal_exit(
        self,
        session_id: str,
        terminal_id: str,
        **kwargs: Any,
    ) -> WaitForTerminalExitResponse:
        try:
            self._require_session(session_id)
            res = await self.terminals.wait_for_exit(terminal_id, external_session_id=session_id)
            return WaitForTerminalExitResponse(exit_code=res.get("exitCode"), signal=res.get("signal"))
        except ACPRPCError as exc:
            raise exc.to_request_error() from exc

    async def kill_terminal(
        self,
        session_id: str,
        terminal_id: str,
        **kwargs: Any,
    ) -> KillTerminalResponse:
        try:
            self._require_session(session_id)
            await self.terminals.kill(terminal_id, external_session_id=session_id)
            return KillTerminalResponse()
        except ACPRPCError as exc:
            raise exc.to_request_error() from exc

    async def release_terminal(
        self,
        session_id: str,
        terminal_id: str,
        **kwargs: Any,
    ) -> ReleaseTerminalResponse:
        try:
            self._require_session(session_id)
            await self.terminals.release(terminal_id, external_session_id=session_id)
            return ReleaseTerminalResponse()
        except ACPRPCError as exc:
            raise exc.to_request_error() from exc

    def register_session(
        self,
        *,
        workspace_id: str,
        chat_session_id: str,
        external_session_id: str,
        cwd: str,
    ) -> None:
        self._sessions[external_session_id] = SessionBridgeBinding(
            workspace_id=workspace_id,
            chat_session_id=chat_session_id,
            external_session_id=external_session_id,
            root=Path(cwd).resolve(),
        )

    def _require_session(self, external_session_id: str) -> SessionBridgeBinding:
        binding = self._sessions.get(external_session_id)
        if binding is None:
            raise ACPRPCError(-32002, f"Unknown ACP session: {external_session_id}")
        return binding

    async def release_session(self, external_session_id: str) -> None:
        binding = self._sessions.pop(external_session_id, None)
        await self.terminals.release_session(external_session_id)
        if binding is not None:
            self.permissions.cancel_session(binding.chat_session_id)

    async def close_all(self) -> None:
        await self.terminals.close_all()
        self.permissions.cancel_all()
        self._sessions.clear()

    async def handle_request(self, method: str, params: dict[str, Any]) -> Any:
        ext_sid = str(params.get("sessionId") or params.get("session_id") or "")
        if method == "fs/read_text_file":
            binding = self._require_session(ext_sid)
            return self._read_text_file(binding.root, params)
        if method == "fs/write_text_file":
            binding = self._require_session(ext_sid)
            return self._write_text_file(binding.root, params)
        if method == "terminal/create":
            binding = self._require_session(ext_sid)
            return await self.terminals.create(
                external_session_id=ext_sid,
                root=binding.root,
                command=str(params.get("command") or ""),
                args=params.get("args") if isinstance(params.get("args"), list) else None,
                env_entries=params.get("env"),
                cwd=params.get("cwd") if isinstance(params.get("cwd"), str) else None,
                output_byte_limit=params.get("outputByteLimit") or params.get("output_byte_limit"),
            )
        if method == "terminal/output":
            tid = str(params.get("terminalId") or params.get("terminal_id") or "")
            if ext_sid:
                self._require_session(ext_sid)
            return self.terminals.output(tid, external_session_id=ext_sid or None)
        if method == "terminal/wait_for_exit":
            tid = str(params.get("terminalId") or params.get("terminal_id") or "")
            if ext_sid:
                self._require_session(ext_sid)
            return await self.terminals.wait_for_exit(tid, external_session_id=ext_sid or None)
        if method == "terminal/kill":
            tid = str(params.get("terminalId") or params.get("terminal_id") or "")
            if ext_sid:
                self._require_session(ext_sid)
            return await self.terminals.kill(tid, external_session_id=ext_sid or None)
        if method == "terminal/release":
            tid = str(params.get("terminalId") or params.get("terminal_id") or "")
            if ext_sid:
                self._require_session(ext_sid)
            return await self.terminals.release(tid, external_session_id=ext_sid or None)
        if method == "session/request_permission":
            binding = self._require_session(ext_sid)
            tool_call = params.get("toolCall") or params.get("tool_call") or {}
            options = params.get("options") if isinstance(params.get("options"), list) else []

            def _emit(event: dict[str, Any]) -> None:
                if self._event_sink is not None:
                    self._event_sink(ext_sid, event)

            return await self.permissions.request_permission(
                workspace_id=binding.workspace_id,
                chat_session_id=binding.chat_session_id,
                external_session_id=ext_sid,
                tool_call=tool_call if isinstance(tool_call, dict) else {},
                options=options,
                emit_event=_emit,
            )
        raise NotImplementedError(method)

    @staticmethod
    def _read_text_file(root: Path, params: dict[str, Any]) -> dict[str, str]:
        target = resolve_confined_path(root, str(params.get("path") or ""))
        if not target.is_file():
            raise ACPRPCError(-32002, f"File not found: {params.get('path')}")
        if target.stat().st_size > MAX_FS_BYTES:
            raise ACPRPCError(-32602, f"File exceeds {MAX_FS_BYTES} byte limit")
        content = target.read_text(encoding="utf-8", errors="replace")
        line = params.get("line")
        limit = params.get("limit")
        if isinstance(line, int) and line >= 1 or isinstance(limit, int) and limit >= 1:
            lines = content.splitlines(keepends=True)
            start = max(0, (line - 1) if isinstance(line, int) and line >= 1 else 0)
            end = start + limit if isinstance(limit, int) and limit >= 1 else None
            content = "".join(lines[start:end])
        return {"content": content}

    @staticmethod
    def _write_text_file(root: Path, params: dict[str, Any]) -> dict[str, Any]:
        target = resolve_confined_path(root, str(params.get("path") or ""))
        content = params.get("content")
        if not isinstance(content, str):
            raise ACPRPCError(-32602, "fs/write_text_file requires string content")
        encoded = content.encode("utf-8")
        if len(encoded) > MAX_FS_BYTES:
            raise ACPRPCError(-32602, f"Content exceeds {MAX_FS_BYTES} byte limit")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(encoded)
        return {}
