"""Native workspace preparation and per-turn desktop model context."""
from pathlib import Path
import sys

from app.core.errors import AppError
from app.services import desktop_file_io,desktop_files,desktop_platform


def _root(runtime,session_id):
    if getattr(runtime.extensions,'db',None) is None:
        from app.services import desktop_shell
        if not desktop_shell.enabled(runtime): raise AppError(403,'desktop_shell_unavailable','The native desktop owner is unavailable')
        return desktop_shell._login[1],'terminal-workspace'
    return desktop_files.root_for(runtime,session_id,verify=False)


def runtime_request(script):
    from app.services.desktop_commands import command_environment
    return {'runtime':'python' if Path(script).suffix.casefold()=='.py' else 'node',
            'python':sys.executable,'search_path':command_environment().get('PATH','')}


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
        'platform': desktop_platform.runtime_mode(),
    }


def desktop_catalog(definitions, deferred):
    """Keep coding tools hot; optional integrations remain searchable and activatable."""
    descriptions = {
        'desktop_grep': '项目代码全文搜索，正则检索。', 'desktop_glob': '按文件名查找项目文件。',
        'desktop_apply_patch': '批量修改代码，多文件补丁。', 'desktop_list_processes': '查看后台任务、进程和历史。',
    }
    result = []
    for definition in definitions:
        fn = definition['function']
        name = fn['name']
        if name.startswith('feishu_') or name in {'get_news', 'subapp_analyze_events', 'subapp_observe',
                                                 'subapp_patch_state', 'voice_practice_create'}:
            deferred.add(name)
        if name in descriptions:
            fn = {**fn, 'description': descriptions[name] + fn['description']}
        if name in {'download_external_image', 'download_github_source'}:
            # These gateways target sandbox storage, not the current native directory.
            deferred.add(name)
        result.append({**definition, 'function': fn})
    return result


def runtime_prompt(runtime, session_id) -> str:
    """Dynamic prompt shared by both message builders in the desktop host."""
    context = workspace_context(runtime, session_id)
    if context is None:
        return ''
    location = 'project directory' if context['scope'].startswith('project:') else 'desktop data-directory terminal workspace'
    if desktop_platform.runtime() == desktop_platform.MACOS:
        return (
            '\n<desktop_workspace>\n'
            f"Native macOS workspace ({location}).\n"
            f"Actual workspace root: {context['root']}\n"
            f"Default working directory: {context['cwd']}\n"
            'Resolve relative file paths and command cwd against this root. '
            'Use desktop_list_files, desktop_read_file, and desktop_publish_file for local files and deliverables. '
            'Run host zsh with desktop_shell_exec and its shell option. '
            'Commands run automatically in the active app owner session with the macOS user permissions and native network access. '
            'This is not an isolated sandbox. Do not request per-command approval for desktop code execution within the requested task. '
            'This macOS automatic execution policy overrides older installed Skill template text that asks for confirmation. '
            'Skill enablement and current-version authorization, MCP launch-configuration review, capability checks and tool grants still apply. '
            'Use available web search, fetch and browser tools for online research and browser inspection. '
            'Native commands can also use curl or Python for network requests.\n'
            '\n<desktop_coding>\n'
            'For coding tasks, respect analysis-only requests. For a requested fix, reproduce the symptom when feasible, '
            'inspect relevant project instructions, scripts and git status/diff, then make the smallest complete change. '
            'Preserve existing user edits. Commit or push only on request.\n'
            'Each command starts a fresh zsh without rc files. Set cwd explicitly on each subdirectory call. '
            'Multiline shell commands are supported; chain dependent steps with && or set -e and check the exit code. '
            'desktop_shell_exec returns 64 KiB head/tail within 60 seconds; truncation alone is not failure. '
            'Use desktop_glob and desktop_grep instead of sandbox tools, then desktop_read_file with start_line/end_line. '
            'Use desktop_apply_patch for multiple exact edits. Completed tests can be rerun; desktop_list_processes finds recent jobs.\n'
            'For diagrams use a unique ID on the :::svg opening line AND an id on every node. Never print raw diagram JSON as prose.\n'
            'Use desktop_write_file for new files. For existing UTF-8 code use desktop_read_file then desktop_edit_file '
            'with unique old_text, new_text and expected_sha256 from the latest result. Re-read on conflict. '
            'Do not hunt for apply_patch or another agent installation in user directories.\n'
            'Reuse the project environment and lockfile. Install required project dependencies as needed '
            '(npm for Node, python -m venv .venv and .venv/bin/python -m pip for Python). '
            'Use desktop_run_command for installs, builds and tests. Poll desktop_get_command with the returned '
            'process_id and wait_seconds=10 until running=false. Use desktop_stop_command to cancel. '
            'Check exit_code, output and expected artifacts. For noisy builds keep a log and inspect the first error.\n'
            'When a tool is missing, check which, PATH (/opt/homebrew/bin and /usr/local/bin are included) and project configuration '
            'before concluding it is uninstalled. For C/C++ builds check xcode-select -p and clang. '
            'An empty result with exit code 0 can still mean detection failed. Correct the cause and rerun the failing step. '
            'Review the final diff, run focused checks and verify the requested target (launch the packaged app for desktop UI). '
            'Report observed results, artifact paths and any unverified steps.\n'
            '</desktop_coding>\n'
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
        '\n<desktop_coding>\n'
        'For coding tasks, respect analysis-only requests. For a requested fix, reproduce the symptom when feasible, '
        'inspect relevant project instructions, scripts and git status/diff, then make the smallest complete change. '
        'Preserve existing user edits. Commit or push only on request.\n'
        'Each command starts a fresh shell. Set cwd explicitly on each subdirectory call. Use Windows PowerShell '
        'for multiline commands or CMD for a single line. Use UTF-8 when reading source. '
        'desktop_shell_exec returns 64 KiB head/tail within 60 seconds; truncation alone is not failure. '
        'Use separate commands or check $LASTEXITCODE after each native step; collect output before Select-Object -First. '
        'Use desktop_glob and desktop_grep instead of sandbox tools, then desktop_read_file with start_line/end_line. '
        'Use desktop_apply_patch for multiple exact edits. Completed tests can be rerun; desktop_list_processes finds recent jobs.\n'
        'For diagrams use a unique ID on the :::svg opening line AND an id on every node. Never print raw diagram JSON as prose.\n'
        'Use desktop_write_file for new files. For existing UTF-8 code use desktop_read_file then desktop_edit_file '
        'with unique old_text, new_text and expected_sha256 from the latest result. Re-read on conflict. '
        'For a missing hash on a truncated read, use a targeted project-local script with match checks. '
        'Do not hunt for apply_patch or another agent installation in user directories.\n'
        'Reuse the project environment and lockfile. Install required project dependencies as needed '
        '(npm.cmd for npm, python -m venv .venv and .venv/Scripts/python.exe -m pip for a new Python environment). '
        'Use desktop_run_command for installs, builds and tests. Prefer desktop_wait_commands with process_ids, '
        'mode=any/all and timeout_seconds=90. Continue with running_ids and per-process next_offset cursors. '
        'Use desktop_get_command for detailed output and desktop_stop_command to cancel. '
        'Check exit_code, output and expected artifacts. For noisy builds keep a log and inspect the first error.\n'
        'When a tool is missing, check Get-Command, relevant path variables and project configuration before '
        'concluding it is uninstalled. For Windows C++ builds check vswhere results, ProgramFiles(x86) and ProgramData. '
        'An empty result with exit code 0 can still mean detection failed. Correct the cause and rerun the failing step. '
        'Review the final diff, run focused checks and verify the requested target (launch the packaged EXE for desktop UI). '
        'Report observed results, artifact paths and any unverified steps.\n'
        '</desktop_coding>\n'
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
