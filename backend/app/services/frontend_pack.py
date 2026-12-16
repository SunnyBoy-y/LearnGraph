"""Bundle only inside the authorized project runner, never on the API host."""
import base64
from pathlib import PurePosixPath, Path
import re
import uuid
from app.core.errors import AppError


def source(path):
    entry = PurePosixPath(path.replace('\\','/'))
    if entry.is_absolute() or '..' in entry.parts or entry.name != 'index.html' or not re.fullmatch(r'[\w. /-]+',str(entry)):
        raise AppError(422,'frontend_entry','Expected project-relative index.html')
    output = 'single-' + uuid.uuid4().hex[:12]
    from app.skills.frontend_build_preview.scripts.build_frontend import bundle_script
    bundle = bundle_script(output)
    return bundle,str(entry.parent),str(entry.parent/output/'index.html')


def package(runtime, session, path, native, turn, cancel):
    script,root,entry = source(path)
    command = "node --input-type=module - <<'LG_BUNDLE'\n" + script + "\nLG_BUNDLE\n"
    if native:
        from app.services import desktop_commands, desktop_platform
        if desktop_platform.runtime() == desktop_platform.WINDOWS:
            encoded = base64.b64encode(script.encode()).decode('ascii')
            command = "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('"+encoded+"')) | node --input-type=module -"
        result = desktop_commands.execute(runtime,dict(command=command,shell='auto',cwd=root),turn_id=turn,cancel_check=cancel)
        if result[1].get('status')!='completed':
            return result
    else:
        command = "cd './" + root + "' && " + command
        result = runtime.sandbox.execute_agent_tool('sandbox_exec',dict(command=command,timeout_seconds=60),
            chat_session_id=session,agent_authorized=runtime.sandbox_authorized,cancel_check=cancel)
        if result.get('exit_code')!=0 or result.get('status') in ('failed','cancelled','timed_out'):
            return runtime._failure('frontend_build_incomplete','Check Vite and dependencies; do not replace the project.',data=result)
    return runtime._success(dict(entry=entry,next_tool='frontend_verify'),dict(tool='frontend_build',entry=entry),[])
