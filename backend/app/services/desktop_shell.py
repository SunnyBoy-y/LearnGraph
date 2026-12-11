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


def register_login(session_id: str, profile: Path) -> None:
    global _login
    if os.name == "nt":
        _login = (session_id, profile.resolve() / "terminal-workspace")


def enabled(runtime) -> bool:
    principal = getattr(getattr(runtime, "extensions", None), "principal", None)
    return bool(
        _login and os.name == "nt"
        and runtime.workspace_id == "admin-workspace" and runtime.actor_id == "bootstrap-admin"
        and getattr(principal, "session_id", None) == _login[0]
        and getattr(getattr(runtime, "settings", None), "deployment_profile", None) == "personal_desktop"
    )


def definition():
    return {"type": "function", "function": {
        "name": TOOL,
        "description": "Ask the Windows desktop owner to approve ONE predefined local terminal action. "
        "PowerShell preferred; CMD only if unavailable. No arbitrary scripts, network, paths or command text. "
        "Working directory is a dedicated terminal workspace. Do not retry a declined or timed-out request.",
        "parameters": {"type": "object", "properties": {"action": {"type": "string", "enum": list(_ACTIONS)}},
                       "required": ["action"], "additionalProperties": False},
    }}


def _command(action: str, system_directory: Path, *, cmd_only: bool = False):
    ps = system_directory / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    if not cmd_only and ps.is_file():
        return ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); " + _ACTIONS[action][0]]
    cmd = system_directory / "cmd.exe"
    if cmd.is_file():
        return cmd, ["/D", "/Q", "/U", "/C", _ACTIONS[action][1]]
    raise OSError("Windows shell unavailable")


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


def _approve(shell: Path, cwd: Path, command: str, *, timeout_ms: int = 30_000) -> bool:
    # Native message timers may pause on a locked or non-input desktop. Run the
    # dialog in a disposable GUI helper and enforce the deadline in this process.
    try:
        result = subprocess.run(
            [sys.executable, "-I", str(Path(__file__).resolve()), "--confirm-once"],
            input=json.dumps([str(shell), str(cwd), command, timeout_ms]).encode("utf-8"),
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


def _run(shell: Path, arguments: list[str], cwd: Path) -> str:
    is_cmd = shell.name.lower() == "cmd.exe"
    # No inherited app secrets or model-provided environment/paths.
    env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR", "TEMP", "TMP") if k in os.environ}
    try:
        child = subprocess.Popen([str(shell), *arguments], cwd=str(cwd), env=env, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, shell=False,
                                 creationflags=subprocess.CREATE_NO_WINDOW)
    except OSError as exc:
        raise _ShellLaunchFailed("Could not start Windows shell") from exc
    with child as proc:
        timer = threading.Timer(8, proc.kill)
        timer.start()
        try:
            assert proc.stdout is not None
            raw = proc.stdout.read(16385)
            truncated = len(raw) > 16384
            if truncated:
                proc.kill()
            proc.wait(timeout=2)
            if not truncated and proc.returncode:
                raise OSError("Command failed or timed out")
            lines = raw[:16384].decode("utf-16-le" if is_cmd else "utf-8", errors="replace").strip().splitlines()
            return "\n".join(lines[:40]) + ("\n…" if truncated or len(lines) > 40 else "")
        finally:
            timer.cancel()


def execute(runtime, arguments, *, turn_id: str | None):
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
        cwd = _login[1]
        shell, args = _command(arguments["action"], _system_directory())
        if not _approve(shell, cwd, args[-1]) or not enabled(runtime):
            return runtime._failure("desktop_shell_declined", "Command not run (declined or timed out). Do not retry.")
        cwd.mkdir(exist_ok=True)
        # Never follow a preexisting redirected workspace into a different directory.
        if cwd.resolve() != cwd:
            return runtime._failure("desktop_shell_redirected", "Local workspace is redirected; command not run.")
        try:
            output = _run(shell, args, cwd)
        except _ShellLaunchFailed:
            if shell.name.lower() == "cmd.exe":
                raise
            # Never translate and replay a PowerShell command that actually started.
            # Only a launch failure may fall back; the new command requires fresh consent.
            shell, args = _command(arguments["action"], _system_directory(), cmd_only=True)
            if not _approve(shell, cwd, args[-1]) or not enabled(runtime):
                return runtime._failure("desktop_shell_declined", "CMD fallback was not approved.")
            output = _run(shell, args, cwd)
        return runtime._success({"action": arguments["action"], "shell": shell.name, "cwd": str(cwd),
                                 "output": output}, {"tool": TOOL}, [])
    except (OSError, subprocess.SubprocessError):
        return runtime._failure("desktop_shell_failed", "Local terminal unavailable or command failed.")
    finally:
        _approval.release()



if __name__ == "__main__" and sys.argv[1:] == ["--confirm-once"]:
    executable, directory, command, limit = json.loads(sys.stdin.buffer.read(8192))
    approved = _native_prompt(Path(executable), Path(directory), command, timeout_ms=limit)
    raise SystemExit(17 if approved else 1)
