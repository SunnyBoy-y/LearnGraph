"""Native workspace preparation and per-turn desktop model context."""
import os
from pathlib import Path
import sys

from app.core.errors import AppError
from app.services import desktop_file_io,desktop_files


def _root(runtime,session_id):
    if getattr(runtime.extensions,'db',None) is None:
        from app.services import desktop_shell
        if not desktop_shell.enabled(runtime): raise AppError(403,'desktop_shell_unavailable','The native desktop owner is unavailable')
        return desktop_shell._login[1],'terminal-workspace'
    return desktop_files.root_for(runtime,session_id,verify=False)


def runtime_request(script):
    return {'runtime':'python' if Path(script).suffix.casefold()=='.py' else 'node',
            'python':sys.executable,'search_path':os.environ.get('PATH','')}


def directory(runtime,session_id,relative='.',*,initial=None,create=False,interpreter=None):
    root,scope=_root(runtime,session_id)
    if initial is not None and (str(root),scope)!=(initial['root'],initial['scope']):
        raise AppError(409,'desktop_shell_redirected','The selected project changed during confirmation')
    name=desktop_file_io.normalize(relative,allow_root=True)
    db=getattr(runtime.extensions,'db',None)
    if db is not None: db.commit()
    value,_=desktop_file_io.request({'action':'prepare_skill' if interpreter else 'prepare',
        'root':str(root),'path':name,'require_root':scope!='terminal-workspace',
        'create_root':create and scope=='terminal-workspace' and initial is not None and not initial['root_exists'],
        'must_exist':create,'identity':initial.get('identity') if initial else None,**(interpreter or {})})
    if _root(runtime,session_id)!=(root,scope):
        raise AppError(409,'desktop_shell_redirected','The native workspace changed during preparation')
    return {'root':str(root),'scope':scope,'path':name,**value}


def launch_proof(prepared):
    return {'root':prepared['root'],'path':prepared['path'],'identity':prepared['identity']}


def workspace_context(runtime, session_id):
    """Resolve the same physical root used by native files, commands and previews."""
    from app.services import desktop_shell

    if not desktop_shell.enabled(runtime):
        return None
    prepared = directory(runtime, session_id)
    return {
        'root': prepared['root'],
        'cwd': prepared['absolute_path'],
        'scope': prepared['scope'],
        'platform': 'windows_native',
    }


def runtime_prompt(runtime, session_id) -> str:
    """Dynamic prompt shared by both message builders in the desktop host."""
    context = workspace_context(runtime, session_id)
    if context is None:
        return ''
    location = 'project directory' if context['scope'].startswith('project:') else 'desktop data-directory terminal workspace'
    return (
        '\n<desktop_workspace>\n'
        f"Native Windows workspace ({location}).\n"
        f"Actual workspace root: {context['root']}\n"
        f"Default working directory: {context['cwd']}\n"
        'Resolve relative file paths and command cwd against this root. '
        'Use desktop_list_files, desktop_read_file, and desktop_publish_file for local files and deliverables. '
        'Run host CMD or PowerShell with desktop_shell_exec and its shell option. '
        'Commands run automatically in the active EXE owner session with the Windows user permissions and native network access. '
        'Do not request per-command or per-script approval for desktop code execution within the requested task. '
        'This EXE-only automatic execution policy overrides older installed Skill template text that asks for Windows confirmation. '
        'Skill enablement and current-version authorization, MCP launch-configuration review, capability checks and tool grants still apply. '
        'Use available web search, fetch and browser tools for online research and browser inspection. '
        'Native commands can also use PowerShell Invoke-WebRequest, Invoke-RestMethod, curl.exe or Python for network requests. '
        'Use Windows paths and installed host runtimes. '
        'You are a coding agent for this workspace. Inspect the project, implement requested code changes, '
        'install required project dependencies, run tests/builds and verify the result. '
        'Use desktop_write_file to create code and desktop_edit_file for precise edits; read first and pass '
        'the returned sha256 when changing an existing file. Shell commands may also edit and search project files. '
        'Dependency installation is allowed for the requested coding task. Use npm.cmd install for Node projects. '
        'For Python, create a project environment with python -m venv .venv, then use '
        '.venv/Scripts/python.exe -m pip install. Bundled Python includes ensurepip for bootstrapping pip. '
        'Use desktop_run_command for dependency installs, builds, tests and other long-running commands, '
        'desktop_get_command with wait_seconds=10 to inspect output/exit status, and desktop_stop_command to cancel. '
        'Follow each command through completion, diagnose failures and retry corrections before reporting success. '
        'Use the installed host toolchains and the task requirements when choosing dependencies. '
        'For multiline commands choose PowerShell, or create a .cmd batch file with desktop_write_file and execute it with CMD. '
        'For an HTML canvas or multi-file subapp, write files inside this workspace and call '
        'desktop_preview_start(entry_path="index.html", cwd="."). '
        'For a development server, call desktop_preview_start with command, shell, cwd and entry_path. '
        'Use {host} and {port} in that command to bind the server to the assigned loopback address. '
        'The preview process remains alive across turns until desktop_preview_stop or desktop host shutdown. '
        'Use desktop_preview_status to inspect readiness and recent command output. '
        'Preview results include a loopback URL and an existing magic_card canvas part. '
        'Use desktop_validate_web_app(output_root="dist", entry_path="dist/index.html") followed by '
        'desktop_publish_web_app(validation_id=...) for durable multi-file apps. '
        'Use desktop_validate_interaction_contract(path=...) before publication and pass contract_path '
        'or interaction_contract for bidirectional subapp_observe and subapp_patch_state. '
        'Published subapp HTML uses the existing runtime, pause control and bidirectional subapp bridge.\n'
        '</desktop_workspace>\n'
    )
