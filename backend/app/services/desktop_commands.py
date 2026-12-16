"""Native executors behind the standalone desktop boundary.

Shell execution is implemented on Windows and macOS; other desktop platforms report
the capability as unsupported instead of emulating a shell or falling back to Docker.
"""
from __future__ import annotations

from contextlib import contextmanager
import ctypes
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

from app.services import desktop_platform
from app.services.desktop_command_worker import HOST_ENV_NAMES, SKILL_ENV_NAMES

TOOL = "desktop_shell_exec"
_MAX_COMMAND_REQUEST_BYTES = 256 * 1024


def definition():
    if desktop_platform.runtime() == desktop_platform.MACOS:
        return {"type": "function", "function": {
            "name": TOOL,
            "description": "Run a zsh or bash command directly in the active macOS desktop session. "
            "Use the native host tools for coding and local operations on macOS Desktop. NOT an isolated sandbox: "
            "uses the current macOS user's permissions and network. cwd is an existing subdirectory of the current "
            "project, or the dedicated terminal workspace outside projects. Bundled Python is available as python. "
            "After creating a requested output, deliver it with desktop_publish_file(path=...). "
            "Fresh zsh without rc files; 60 s deadline, 64 KiB head/tail preview, 64 MiB producer cap. "
            "Use desktop_run_command for builds and tests. Child processes are stopped when execution ends.",
            "parameters": {"type": "object", "properties": {
                "command": {"type": "string", "minLength": 1, "maxLength": 16000},
                "shell": {"type": "string", "enum": ["auto", "zsh", "bash"]},
                "cwd": {"type": "string", "maxLength": 255},
                "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 60},
            }, "required": ["command"], "additionalProperties": False},
        }}
    return {"type": "function", "function": {
        "name": TOOL,
        "description": "Run a Windows PowerShell or CMD command directly in the active desktop session. "
        "Use the native host tools for coding and local operations on "
        "Windows Desktop. NOT an isolated sandbox: uses the current Windows user's permissions "
        "and network. cwd is an existing subdirectory of the current project, or the dedicated "
        "terminal workspace outside projects. Bundled Python is available as python. "
        "After creating a requested output, deliver it with desktop_publish_file(path=...). "
        "Fresh shell; 60 s deadline, 64 KiB head/tail preview, 64 MiB producer cap. "
        "PowerShell 5: check $LASTEXITCODE after each program. Use cmd for combined stderr log redirection. "
        "Use desktop_run_command for builds and tests. Child processes are stopped when execution ends.",
        "parameters": {"type": "object", "properties": {
            "command": {"type": "string", "minLength": 1, "maxLength": 16000},
            "shell": {"type": "string", "enum": ["auto", "powershell", "cmd", "python", "javascript"],
                      "description": "python/javascript: command is raw UTF-8 source, no shell quoting or then; JavaScript requires Node."},
            "cwd": {"type": "string", "maxLength": 255},
            "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 60},
            "then": {"type": "array", "minItems": 1, "maxItems": 12,
                     "description": "PowerShell only: subsequent steps, one program per step. Stop on first failed exit code.",
                     "items": {"type": "string", "minLength": 1, "maxLength": 16000}},
        }, "required": ["command"], "additionalProperties": False},
    }}


def shells() -> tuple[str, ...]:
    return ("auto", "zsh", "bash") if desktop_platform.runtime() == desktop_platform.MACOS else ("auto", "powershell", "cmd", "python", "javascript")


def shell_command(command: str, choice: str, system: Path):
    if desktop_platform.runtime() == desktop_platform.MACOS:
        zsh = Path("/bin/zsh")
        if choice in {"auto", "zsh"} and zsh.is_file():
            return zsh, ["-f", "-c", command]
        bash = Path("/bin/bash")
        if choice in {"auto", "bash"} and bash.is_file():
            return bash, ["--noprofile", "--norc", "-c", command]
        raise OSError("Requested macOS shell is unavailable")
    if choice in ('python', 'javascript'):
        import base64
        from app.core.errors import AppError
        encoded = base64.b64encode(command.encode('utf-8')).decode('ascii')
        if len(encoded) > 30000:
            raise AppError(422, 'desktop_script_size', 'Use a project script for longer source.')
        # No source or user delimiters in the PowerShell grammar. No shared temporary file.
        command = ("$src=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + encoded + "')); "
                   + ("$src | python -X utf8 -" if choice == 'python' else "$src | node -"))
        choice = 'powershell'
    powershell = system / "WindowsPowerShell/v1.0/powershell.exe"
    if choice in {"auto", "powershell"} and powershell.is_file():
        return powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
            "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); "
            "$OutputEncoding = [Console]::OutputEncoding; $ErrorActionPreference = 'Stop'; "
            + command + "\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }"]
    cmd = system / "cmd.exe"
    if choice in {"auto", "cmd"} and cmd.is_file():
        if '\n' in command.rstrip('\r\n') or '\r' in command.rstrip('\r\n'):
            from app.core.errors import AppError
            raise AppError(422, 'desktop_cmd_multiline',
                'Use PowerShell for multiline commands, or create a .cmd file with desktop_write_file and run that file with CMD.')
        return cmd, ["/D", "/Q", "/C", "chcp 65001 >nul & " + command]
    raise OSError("Requested Windows shell is unavailable")


def readiness(settings, workspace_id, actor_id, session_id, *, authorized):
    from types import SimpleNamespace as NS
    from app.services import desktop_shell

    runtime = NS(settings=settings, workspace_id=workspace_id, actor_id=actor_id,
                 extensions=NS(principal=NS(session_id=session_id)))
    allowed = bool(authorized and desktop_shell.enabled(runtime))
    available = False
    if allowed:
        try:
            shell_command("", "auto", desktop_shell._system_directory())
            available = True
        except OSError:
            pass
    capabilities = ['native_shell', 'native_fetch', 'native_preview', 'automatic_execution'] if available else []
    if available:
        from app.services.desktop_browser import available_browser
        if available_browser() is not None:
            capabilities.append('native_browser')
    current = desktop_platform.runtime()
    platform = "windows_native" if current == desktop_platform.WINDOWS else "macos_native" if current == desktop_platform.MACOS else "unsupported"
    unsupported = current is None
    if available:
        code, message, remediation = (
            None, "Native commands run directly in the active desktop session.", [])
    elif unsupported:
        code = "desktop_shell_unsupported_platform"
        message = "Native shell execution is not implemented on this desktop platform."
        remediation = ["Use the web or Docker runtime for shell execution."]
    else:
        code = "desktop_shell_unavailable"
        message = ("Restart the desktop app and check /bin/zsh." if current == desktop_platform.MACOS
                   else "Restart the desktop app and check Windows PowerShell or CMD.")
        remediation = ["Check /bin/zsh." if current == desktop_platform.MACOS
                       else "Check Windows PowerShell or CMD."]
    return {"available": available, "code": code, "message": message,
            "authorized": allowed, "sandbox_enabled": False, "agent_enabled": allowed,
            "backend_id": "desktop", "platform": platform,
            "capabilities": capabilities, "remediation_steps": remediation}


@contextmanager
def command_job():
    """Close the job to terminate every descendant, including after host failure."""
    import ctypes.wintypes as wt

    class Basic(ctypes.Structure):
        _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64),
                    ("flags", wt.DWORD), ("min_ws", ctypes.c_size_t), ("max_ws", ctypes.c_size_t),
                    ("active", wt.DWORD), ("affinity", ctypes.c_size_t),
                    ("priority", wt.DWORD), ("scheduling", wt.DWORD)]

    class Io(ctypes.Structure):
        _fields_ = [(name, ctypes.c_uint64) for name in
                    ("reads", "writes", "other", "read_bytes", "write_bytes", "other_bytes")]

    class Extended(ctypes.Structure):
        _fields_ = [("basic", Basic), ("io", Io), ("process_memory", ctypes.c_size_t),
                    ("job_memory", ctypes.c_size_t), ("peak_process", ctypes.c_size_t),
                    ("peak_job", ctypes.c_size_t)]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wt.LPCWSTR]
    kernel.CreateJobObjectW.restype = wt.HANDLE
    kernel.SetInformationJobObject.argtypes = [wt.HANDLE, ctypes.c_int, ctypes.c_void_p, wt.DWORD]
    kernel.SetInformationJobObject.restype = wt.BOOL
    kernel.AssignProcessToJobObject.argtypes = [wt.HANDLE, wt.HANDLE]
    kernel.AssignProcessToJobObject.restype = wt.BOOL
    kernel.CloseHandle.argtypes = [wt.HANDLE]
    kernel.CloseHandle.restype = wt.BOOL
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        limits = Extended()
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            raise ctypes.WinError(ctypes.get_last_error())

        def attach(process):
            if not kernel.AssignProcessToJobObject(job, int(process._handle)):
                error = ctypes.get_last_error()
                process.kill()
                process.wait()
                raise ctypes.WinError(error)

        yield attach
    finally:
        kernel.CloseHandle(job)


def run_command(binary, arguments, cwd, timeout_seconds, output_limit=65536, *, extra_env=None,cwd_info=None,binary_identity=None,cancel_check=None):
    env = command_environment(extra_env)
    request={'binary':str(binary),'arguments':arguments,'cwd':str(cwd),'cwd_info':cwd_info,'binary_identity':binary_identity,
             'environment':env,'timeout_seconds':timeout_seconds,'output_limit':output_limit}
    if len(json.dumps(request,ensure_ascii=False).encode('utf-8'))>_MAX_COMMAND_REQUEST_BYTES:
        raise ValueError('Native command request is too large')
    from app.services.desktop_file_io import command_request
    value,_=command_request(request,timeout=timeout_seconds+2,cancel_check=cancel_check)
    return value


def command_environment(extra_env=None):
    """Share the existing credential-filtered host environment with previews."""
    env = {k: v for k, v in os.environ.items() if k.upper() in HOST_ENV_NAMES}
    path = next((v for k, v in os.environ.items() if k.lower() == "path"), "")
    prefix = [str(Path(sys.executable).parent)]
    if desktop_platform.runtime() == desktop_platform.MACOS:
        # A GUI app starts with a minimal PATH; local Node/Homebrew tools stay usable.
        prefix.extend(["/opt/homebrew/bin", "/usr/local/bin"])
    env.update(PATH=os.pathsep.join([*prefix, path]),
               PYTHONIOENCODING="utf-8", PYTHONUTF8="1")
    if extra_env:
        if set(extra_env) - SKILL_ENV_NAMES or any(not isinstance(value, str) or '\0' in value for value in extra_env.values()):
            raise ValueError('Unsupported native execution environment')
        env.update(extra_env)
    return env


def start_process(runtime, command, *, session_id=None, shell='auto', cwd='.', turn_id=None, port=None):
    from app.services.desktop_processes import start
    return start(runtime, command, session_id=session_id, shell=shell, cwd=cwd, turn_id=turn_id, port=port)


def process_status(runtime, process_id, *, session_id=None):
    from app.services.desktop_processes import status
    return status(runtime, process_id, session_id=session_id)


def stop_process(runtime, process_id, *, session_id=None):
    from app.services.desktop_processes import stop
    return stop(runtime, process_id, session_id=session_id)


def stop_all_processes():
    from app.services.desktop_processes import stop_all
    stop_all()


def command_steps(arguments):
    """Never split user shell syntax. Only explicit step boundaries enable fail-fast."""
    from app.core.errors import AppError
    if arguments.get('then') is None:
        return {k: v for k, v in arguments.items() if k != 'then'}
    if desktop_platform.runtime() != desktop_platform.WINDOWS:
        raise AppError(422, 'desktop_shell_invalid', 'Multi-step commands are only available on Windows')
    steps = arguments['then']
    if (arguments.get('shell') in ('cmd','python','javascript') or not isinstance(steps, list) or not 1 <= len(steps) <= 12
            or any(not isinstance(s, str) or not s.strip() or '\0' in s for s in [arguments.get('command'), *steps])):
        raise AppError(422, 'desktop_shell_invalid', 'Use nonempty PowerShell steps')
    boundary = '\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\n'
    command = boundary.join([arguments['command'], *steps])
    if len(command) > 16000:
        raise AppError(422, 'desktop_shell_invalid', 'Combined command exceeds 16000 characters')
    options = dict(arguments, command=command, shell='powershell')
    del options['then']
    return options


def execute(runtime, arguments, *, turn_id, cancel_check=None):
    from app.services import desktop_shell as shell
    from app.services import desktop_preparation
    from app.core.errors import AppError

    if not shell.enabled(runtime):
        return runtime._failure("desktop_shell_unavailable", "Only the signed-in local desktop owner can run commands.")
    # Some providers serialize omitted optional arguments as null.
    if isinstance(arguments, dict):
        arguments = {k: v for k, v in arguments.items()
                     if v is not None or k not in {'shell', 'cwd', 'timeout_seconds'}}
    if (not isinstance(arguments, dict) or set(arguments) - {"command", "shell", "cwd", "timeout_seconds", "then"}
            or not isinstance(arguments.get("command"), str) or not arguments["command"].strip()
            or len(arguments["command"]) > 16000 or "\0" in arguments["command"]
            or arguments.get("shell", "auto") not in shells()
            or not isinstance(arguments.get("cwd", "."), str) or len(arguments.get("cwd", ".")) > 255
            or type(arguments.get("timeout_seconds", 60)) is not int
            or not 1 <= arguments.get("timeout_seconds", 60) <= 60):
        return runtime._failure("desktop_shell_invalid", "Provide a command, relative cwd and timeout of 1-60 seconds.")
    if not turn_id:
        return runtime._failure("desktop_shell_noninteractive", "An interactive user turn is required.")
    try:
        arguments = command_steps(arguments)
    except AppError as error:
        return runtime._failure(error.code, error.message)
    relative=Path(arguments.get('cwd','.'))
    if relative.is_absolute() or relative.drive or '..' in relative.parts or any(c in str(relative) for c in '\0:'):
        return runtime._failure('desktop_shell_invalid','cwd must be inside the current project or terminal workspace.')
    try:
        session_id = getattr(runtime, "_result_session_id", None)
        prepared=desktop_preparation.directory(runtime,session_id,arguments.get('cwd','.'))
        cwd=Path(prepared['absolute_path'])
        binary, argv = shell_command(arguments["command"], arguments.get("shell", "auto"), shell._system_directory())
        with shell._approval:
            if not shell.enabled(runtime):
                return runtime._failure('desktop_command_canceled', 'The native owner session changed.')
            key = (shell._login[0], turn_id, hashlib.sha256(json.dumps([str(binary), str(cwd), argv]).encode()).hexdigest())
            if key in shell._prompted:
                return runtime._failure("desktop_shell_already_requested", "This command was already requested for this turn; do not retry.")
            if not shell._approve(binary, cwd, argv[-1]) or not shell.enabled(runtime):
                shell._prompted.append(key)  # Never re-prompt after denial; completed tests are repeatable.
                return runtime._failure("desktop_shell_declined", "Command not run (declined or timed out). Do not retry.")
        prepared=desktop_preparation.directory(runtime,session_id,arguments.get('cwd','.'),initial=prepared,create=True)
        is_cancelled = lambda: (not shell.enabled(runtime)) or bool(cancel_check and cancel_check())
        result = run_command(binary, argv, cwd, arguments.get("timeout_seconds", 60),
            cwd_info=desktop_preparation.launch_proof(prepared),cancel_check=is_cancelled)
        if cancel_check and cancel_check():
            return json.dumps({"error": "desktop_turn_cancelled"}), {"status": "cancelled"}, []
        if not shell.enabled(runtime):
            return runtime._failure('desktop_command_canceled','The native owner session changed during execution.')
        payload,meta,sources=runtime._success({**result,"shell":binary.name,"cwd":str(cwd)},{'tool':TOOL,'platform':desktop_platform.runtime_mode()},[])
        overflow = result.get('termination_reason') == 'output_limit'
        if result['exit_code'] == 0xffffffff and desktop_platform.runtime() == desktop_platform.WINDOWS:
            # Windows PowerShell can stop an upstream program on Select-Object -First.
            meta['exit_code_signed'] = -1
        meta['execution_status'] = 'timeout' if result['timed_out'] else 'completed'
        meta['exit_code'] = result.get('exit_code')
        meta['timed_out'] = bool(result.get('timed_out'))
        if result.get('termination_reason'):
            meta['termination_reason'] = result['termination_reason']
        if result['timed_out'] or overflow or result['exit_code'] != 0:
            reason = ('desktop_command_timeout' if result['timed_out'] else
                      'desktop_command_output_limit' if overflow else 'desktop_command_failed')
            meta.update(
                status='failed',
                reason=reason,
                error_code=reason,
                error_category='timeout' if result['timed_out'] else 'execution',
                retryable=bool(result['timed_out']),
                side_effects='unknown',
                task_status='failed',
            )
        else:
            meta['task_status'] = 'completed'
        return payload,meta,sources
    except AppError as error:
        code='desktop_shell_redirected' if error.code in {'project_directory_missing','session_file_not_found','native_path_redirected'} else error.code
        return runtime._failure(code,error.message)
    except (OSError, ValueError, subprocess.SubprocessError):
        return runtime._failure("desktop_shell_failed", "Native command execution failed; no Docker fallback was attempted.")
