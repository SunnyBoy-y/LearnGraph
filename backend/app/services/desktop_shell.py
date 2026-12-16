"""Native shell diagnostics for the single-user desktop host.

Only the embedding Python host can register a desktop login. Docker never registers
one. No user/model text is evaluated as shell code and this is not a sandbox.
"""
from __future__ import annotations

from collections import deque
from pathlib import Path
import subprocess
import threading

from app.services import desktop_platform


TOOL = "desktop_shell_action"
_WINDOWS_ACTIONS = {
    "working_directory": ("(Get-Location).Path", "cd"),
    "shell_version": ("$PSVersionTable.PSVersion.ToString()", "ver"),
    "local_time": ("Get-Date -Format o", "echo %DATE% %TIME%"),
    "list_names": ("Get-ChildItem -LiteralPath . -Name | Select-Object -First 40", "dir /b"),
}
_MACOS_ACTIONS = {
    "working_directory": "pwd",
    "shell_version": "zsh --version",
    "local_time": 'date "+%Y-%m-%dT%H:%M:%S%z"',
    "list_names": "ls -1 | head -n 40",
}
_login: tuple[str, Path] | None = None
_approval = threading.Lock()
_prompted: deque[tuple[str, str, str]] = deque(maxlen=256)


def _actions() -> dict:
    return _MACOS_ACTIONS if desktop_platform.runtime() == desktop_platform.MACOS else _WINDOWS_ACTIONS


def register_login(session_id: str, profile: Path) -> None:
    global _login
    if desktop_platform.supported():
        workspace = profile.resolve() / "terminal-workspace"
        if _login is not None and _login != (session_id, workspace):
            shutdown()
        workspace.mkdir(exist_ok=True)
        _login = (session_id, workspace)


def shutdown() -> None:
    """Host lifespan hook for preview listeners and complete command process trees."""
    global _login
    from app.services import desktop_preview
    desktop_preview.stop_all()
    _login = None
    _prompted.clear()


def is_native_host(settings) -> bool:
    return bool(_login and desktop_platform.supported()
                and getattr(settings, 'deployment_profile', None) == 'personal_desktop')


def enabled(runtime) -> bool:
    principal = getattr(getattr(runtime, "extensions", None), "principal", None)
    allowed = bool(
        _login and desktop_platform.supported()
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
    macos = desktop_platform.runtime() == desktop_platform.MACOS
    description = (
        "Run one predefined local terminal action directly in the active macOS desktop session. "
        "Uses zsh without loading shell rc files. No arbitrary scripts, network, paths or command text. "
        "Working directory is the current project's folder, or the terminal workspace outside projects. "
        "Execution uses the registered desktop owner's local runtime."
        if macos else
        "Run one predefined local terminal action directly in the active Windows desktop session. "
        "PowerShell preferred; CMD only if unavailable. No arbitrary scripts, network, paths or command text. "
        "Working directory is the current project's folder, or the terminal workspace outside projects. "
        "Execution uses the registered desktop owner's local runtime."
    )
    return {"type": "function", "function": {
        "name": TOOL,
        "description": description,
        "parameters": {"type": "object", "properties": {"action": {"type": "string", "enum": list(_actions())}},
                       "required": ["action"], "additionalProperties": False},
    }}


def _command(action: str, system_directory: Path, *, cmd_only: bool = False):
    from app.services.desktop_commands import shell_command
    if desktop_platform.runtime() == desktop_platform.MACOS:
        return shell_command(_MACOS_ACTIONS[action], 'auto', system_directory)
    ps = system_directory / "WindowsPowerShell/v1.0/powershell.exe"
    use_cmd = cmd_only or not ps.is_file()
    return shell_command(_WINDOWS_ACTIONS[action][int(use_cmd)], 'cmd' if use_cmd else 'powershell', system_directory)


def _system_directory() -> Path:
    return desktop_platform.system_directory()


def _approve(shell: Path, cwd: Path, command: str, *, timeout_ms: int = 30_000) -> bool:
    """Automatic desktop execution gate; callers also validate the active owner."""
    return desktop_platform.supported() and _login is not None


class _ShellLaunchFailed(OSError):
    pass


def _run(shell: Path, arguments: list[str], cwd: Path, *, cwd_info=None, cancel_check=None) -> str:
    from app.core.errors import AppError
    from app.services.desktop_commands import run_command
    try:
        # Cold Windows PowerShell startup can take ~20s on a hosted VM.
        timeout = 30 if shell.name.casefold() == 'powershell.exe' else 8
        result = run_command(shell, arguments, cwd, timeout, output_limit=16384,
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
    if not isinstance(arguments, dict) or set(arguments) != {"action"} or not isinstance(arguments["action"], str) or arguments["action"] not in _actions():
        return runtime._failure("desktop_shell_invalid", "Choose one of the predefined local actions.")
    try:
        if not turn_id:
            return runtime._failure("desktop_shell_noninteractive", "An interactive user turn is required.")
        with _approval:
            if not enabled(runtime):
                return runtime._failure('desktop_command_canceled', 'The native owner session changed.')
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
            if shell.name.lower() == "cmd.exe" or desktop_platform.runtime() != desktop_platform.WINDOWS:
                raise
            # Never translate and replay a PowerShell command that actually started.
            # Only a launch failure may fall back to CMD.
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
