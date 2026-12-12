"""User-confirmed native shell diagnostics for the single-user Windows desktop.

Only the embedding Python host can register a desktop login. Docker never registers
one. No user/model text is evaluated as shell code and this is not a sandbox.
"""
from __future__ import annotations

import ctypes
import json
import sys
from collections import deque
from pathlib import Path
import os
import subprocess
import threading


TOOL = "desktop_shell_action"
_ACTIONS = {
    "working_directory": ("(Get-Location).Path", "cd"),
    "shell_version": ("$PSVersionTable.PSVersion.ToString()", "ver"),
    "local_time": ("Get-Date -Format o", "echo %DATE% %TIME%"),
    "list_names": ("Get-ChildItem -LiteralPath . -Name | Select-Object -First 40", "dir /b"),
}
_login: tuple[str, Path] | None = None
_approval = threading.Lock()
_prompted: deque[tuple[str, str, str]] = deque(maxlen=256)
_MAX_CONFIRMATION_BYTES = 256 * 1024


def register_login(session_id: str, profile: Path) -> None:
    global _login
    if os.name == "nt":
        _login = (session_id, profile.resolve() / "terminal-workspace")


def is_native_host(settings) -> bool:
    return bool(_login and os.name == 'nt' and getattr(settings, 'deployment_profile', None) == 'personal_desktop')


def enabled(runtime) -> bool:
    principal = getattr(getattr(runtime, "extensions", None), "principal", None)
    allowed = bool(
        _login and os.name == "nt"
        and runtime.workspace_id == "admin-workspace" and runtime.actor_id == "bootstrap-admin"
        and getattr(principal, "session_id", None) == _login[0]
        and getattr(getattr(runtime, "settings", None), "deployment_profile", None) == "personal_desktop"
    )
    if not allowed:
        return False
    db = getattr(runtime.extensions, "db", None)
    if db is not None:
        from datetime import timezone
        from app.domain.models import AuthSession, utc_now
        session = db.get(AuthSession, principal.session_id, populate_existing=True)
        if session is None or session.user_id != runtime.actor_id or session.revoked_at is not None:
            return False
        expires = session.expires_at
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=timezone.utc)
        return expires > utc_now()
    return True


def definition():
    return {"type": "function", "function": {
        "name": TOOL,
        "description": "Ask the Windows desktop owner to approve ONE predefined local terminal action. "
        "PowerShell preferred; CMD only if unavailable. No arbitrary scripts, network, paths or command text. "
        "Working directory is the current project's folder, or the terminal workspace outside projects. "
        "Do not retry a declined or timed-out request.",
        "parameters": {"type": "object", "properties": {"action": {"type": "string", "enum": list(_ACTIONS)}},
                       "required": ["action"], "additionalProperties": False},
    }}


def _command(action: str, system_directory: Path, *, cmd_only: bool = False):
    from app.services.desktop_commands import shell_command
    ps = system_directory / "WindowsPowerShell/v1.0/powershell.exe"
    use_cmd = cmd_only or not ps.is_file()
    return shell_command(_ACTIONS[action][int(use_cmd)], 'cmd' if use_cmd else 'powershell', system_directory)


def _system_directory() -> Path:
    buf = ctypes.create_unicode_buffer(32768)
    length = ctypes.windll.kernel32.GetSystemDirectoryW(buf, len(buf))
    if not 0 < length < len(buf):
        raise OSError("Windows system folder unavailable")
    return Path(buf.value)


def _native_prompt(shell: Path, cwd: Path, command: str, *, timeout_ms: int = 30_000) -> bool:
    # Native GUI only. Default No, bounded lifetime; no app/HTTP approval endpoint.
    import ctypes.wintypes as wt
    user = ctypes.windll.user32
    box = getattr(user, "MessageBoxTimeoutW", None)
    if box is None:
        return False
    box.argtypes = [wt.HWND, wt.LPCWSTR, wt.LPCWSTR, wt.UINT, wt.WORD, wt.DWORD]
    box.restype = ctypes.c_int
    prompt = (f"仅本次运行此命令，并把输出返回当前对话？\n\n终端：{shell.name}\n目录：{cwd}"
              f"\n\n{command}\n\n以当前 Windows 用户运行，不是沙箱。不确定请选择“否”。")
    # YESNO | ICONWARNING | DEFBUTTON2 | SETFOREGROUND; unresolved prompts expire.
    return box(None, prompt, "LearnGraph · 本机命令确认", 0x00010000 | 0x100 | 0x30 | 4, 0, timeout_ms) == 6


def _read_confirmation_request(stream):
    raw = stream.read(_MAX_CONFIRMATION_BYTES + 1)
    if len(raw) > _MAX_CONFIRMATION_BYTES:
        raise ValueError("Confirmation request is too large")
    payload = json.loads(raw.decode("utf-8"))
    if (not isinstance(payload, list) or len(payload) != 4
            or any(not isinstance(value, str) or not value or "\0" in value for value in payload[:3])
            or type(payload[3]) is not int or not 1 <= payload[3] <= 30_000):
        raise ValueError("Invalid confirmation request")
    return Path(payload[0]), Path(payload[1]), payload[2], payload[3]


def _approve(shell: Path, cwd: Path, command: str, *, timeout_ms: int = 30_000) -> bool:
    # Native message timers may pause on a locked or non-input desktop. Run the
    # dialog in a disposable GUI helper and enforce the deadline in this process.
    try:
        payload = json.dumps([str(shell), str(cwd), command, timeout_ms], ensure_ascii=False).encode("utf-8")
        if len(payload) > _MAX_CONFIRMATION_BYTES:
            return False
        result = subprocess.run(
            [sys.executable, "-I", str(Path(__file__).resolve()), "--confirm-once"],
            input=payload,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=(timeout_ms / 1000) + 1.0,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    # Only the explicit native Yes branch exits 17; ordinary exit or failure is not consent.
    return result.returncode == 17


class _ShellLaunchFailed(OSError):
    pass


def _run(shell: Path, arguments: list[str], cwd: Path, *, cwd_info=None, cancel_check=None) -> str:
    from app.core.errors import AppError
    from app.services.desktop_commands import run_command
    try:
        result = run_command(shell, arguments, cwd, 8, output_limit=16384,
                             cwd_info=cwd_info, cancel_check=cancel_check)
    except AppError as error:
        if error.code == 'desktop_shell_launch_failed':
            raise _ShellLaunchFailed(error.message) from error
        raise
    if result['timed_out'] or not result['truncated'] and result['exit_code'] != 0:
        raise OSError('Command failed or timed out')
    lines = result['output'].splitlines()
    return '\n'.join(lines[:40]) + ('\n…' if result['truncated'] or len(lines) > 40 else '')


def execute(runtime, arguments, *, turn_id: str | None):
    from app.core.errors import AppError
    from app.services import desktop_preparation

    if not enabled(runtime) or _login is None:
        return runtime._failure("desktop_shell_unavailable", "This action is only available in the signed-in local desktop session.")
    if not isinstance(arguments, dict) or set(arguments) != {"action"} or not isinstance(arguments["action"], str) or arguments["action"] not in _ACTIONS:
        return runtime._failure("desktop_shell_invalid", "Choose one of the predefined local actions.")
    if not _approval.acquire(blocking=False):
        return runtime._failure("desktop_shell_busy", "Another desktop action is awaiting approval.")
    try:
        if not turn_id:
            return runtime._failure("desktop_shell_noninteractive", "An interactive user turn is required.")
        key = (_login[0], turn_id, arguments["action"])
        if key in _prompted:
            return runtime._failure("desktop_shell_already_requested", "This action has already been requested for this turn.")
        _prompted.append(key)
        session_id = getattr(runtime, "_result_session_id", None)
        prepared = desktop_preparation.directory(runtime, session_id)
        cwd = Path(prepared['absolute_path'])
        shell, args = _command(arguments["action"], _system_directory())
        if not _approve(shell, cwd, args[-1]) or not enabled(runtime):
            return runtime._failure("desktop_shell_declined", "Command not run (declined or timed out). Do not retry.")
        prepared = desktop_preparation.directory(runtime, session_id, initial=prepared, create=True)
        try:
            output = _run(shell, args, cwd, cwd_info=desktop_preparation.launch_proof(prepared),
                          cancel_check=lambda: not enabled(runtime))
        except _ShellLaunchFailed:
            if shell.name.lower() == "cmd.exe":
                raise
            # Never translate and replay a PowerShell command that actually started.
            # Only a launch failure may fall back; the new command requires fresh consent.
            shell, args = _command(arguments["action"], _system_directory(), cmd_only=True)
            if not _approve(shell, cwd, args[-1]) or not enabled(runtime):
                return runtime._failure("desktop_shell_declined", "CMD fallback was not approved.")
            prepared = desktop_preparation.directory(runtime, session_id, initial=prepared, create=True)
            output = _run(shell, args, cwd, cwd_info=desktop_preparation.launch_proof(prepared),
                          cancel_check=lambda: not enabled(runtime))
        if not enabled(runtime):
            return runtime._failure('desktop_command_canceled','The native owner session changed during execution.')
        return runtime._success({"action": arguments["action"], "shell": shell.name, "cwd": str(cwd),
                                 "output": output}, {"tool": TOOL}, [])
    except AppError as exc:
        code = 'desktop_shell_redirected' if exc.code in {'project_directory_missing','native_path_redirected'} else exc.code
        return runtime._failure(code, exc.message)
    except (OSError, subprocess.SubprocessError):
        return runtime._failure("desktop_shell_failed", "Local terminal unavailable or command failed.")
    finally:
        _approval.release()



if __name__ == "__main__" and sys.argv[1:] == ["--confirm-once"]:
    try:
        executable, directory, command, limit = _read_confirmation_request(sys.stdin.buffer)
    except (OSError, ValueError, UnicodeError):
        raise SystemExit(1)
    approved = _native_prompt(executable, directory, command, timeout_ms=limit)
    raise SystemExit(17 if approved else 1)
