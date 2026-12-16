"""Native original-package runs in the active desktop owner session."""
from __future__ import annotations

import hashlib
import json
import subprocess
import threading
from pathlib import Path
from types import SimpleNamespace as NS

from app.core.errors import AppError
from app.domain.extension_models import ExtensionInvocation
from app.domain.models import new_id, utc_now
from app.domain.schemas.extensions import SkillSandboxRunResponse
from app.services import desktop_platform, desktop_commands, desktop_files, desktop_shell, desktop_file_io, desktop_preparation
from app.services.sandbox import _redact_agent_text, _redacted_agent_argv

_active: set[str] = set()
_active_lock = threading.Lock()


def is_running(invocation_id):
    with _active_lock:
        return invocation_id in _active


def _context(service):
    runtime = NS(settings=service.settings, workspace_id=service.workspace_id, actor_id=service.actor_id,
                 extensions=NS(db=service.db, principal=service.principal))
    if service.workspace is None or service.principal is None or not desktop_shell.enabled(runtime):
        raise AppError(403, 'desktop_skill_unavailable', 'Only the active native desktop owner may run Skill code')
    return runtime


def run(service, skill, payload, script_path, expected_hash, *, require_authorization, turn_id=None):
    runtime = _context(service)
    timeout = payload.timeout_seconds or 60
    if timeout > 60:
        raise AppError(422, 'desktop_skill_timeout', 'Native Skill runs currently support a maximum of 60 seconds')
    input_json = {'skill_id': skill.id, 'script_path': script_path, 'content_hash': expected_hash,
                  'cwd_mode': payload.cwd_mode, 'argv_redacted': _redacted_agent_argv(tuple(payload.argv_extra))}
    invocation = ExtensionInvocation(id=new_id(), workspace_id=service.workspace_id, target_type='skill_native',
        target_id=skill.id, skill_id=skill.id, tool_name='skill.native_run', status='pending',
        input_json=input_json, input_size_bytes=len(json.dumps(input_json).encode('utf-8')),
        input_hash=hashlib.sha256(json.dumps(input_json, sort_keys=True).encode('utf-8')).hexdigest(),
        timeout_ms=timeout*1000, started_at=utc_now())
    service.db.add(invocation)
    service.db.flush()
    with _active_lock:
        _active.add(invocation.id)
    acquired = False
    result = {}
    chat_id = None
    package_relative = None
    error_code = error_message = None
    available = True
    approved = False
    argv_redacted = []
    try:
        chat_id = service._resolve_chat_session_id(payload.chat_session_id)
        preparation=desktop_preparation.directory(runtime,chat_id,interpreter=desktop_preparation.runtime_request(script_path))
        root=Path(preparation['root'])
        binary=Path(preparation['runtime']['binary'])
        skill_key = hashlib.sha256(skill.id.encode('utf-8')).hexdigest()[:20]
        package_relative = f'skills/{skill_key}/{invocation.id}'
        package_root = root.joinpath(*package_relative.split('/'))
        script = package_root.joinpath(*script_path.split('/'))
        cwd = package_root if payload.cwd_mode == 'package' else root
        argv = [str(script), *payload.argv_extra]
        argv_redacted = _redacted_agent_argv((str(binary), *argv))
        store,entries=service.native_package_sources(skill)
        # Release the DB write transaction before supervised native preparation.
        invocation.status = 'running'
        invocation.result_json = {'runtime_mode': desktop_platform.runtime_mode(), 'chat_session_id': chat_id,
                                  'package_root': package_relative, 'cwd_mode': payload.cwd_mode,'phase':'preparing'}
        service.db.commit()
        acquired = desktop_shell._approval.acquire(timeout=5)
        if not acquired:
            raise AppError(409, 'desktop_shell_busy', 'Another native command is running')
        if turn_id:
            fingerprint = hashlib.sha256(json.dumps([skill.id, expected_hash, script_path, payload.argv_extra,
                                                    payload.cwd_mode, chat_id]).encode('utf-8')).hexdigest()
            key = (desktop_shell._login[0], turn_id, fingerprint)
            if key in desktop_shell._prompted:
                raise AppError(409, 'desktop_shell_already_requested', 'This Skill run was already requested for this turn; do not retry')
            desktop_shell._prompted.append(key)
        confirmation = (f'Skill: {skill.name}\nPackage SHA256: {expected_hash}\n\n'
                        + json.dumps([str(binary), *argv], ensure_ascii=False, indent=2))
        approved = desktop_shell._approve(binary, cwd, confirmation)
        if not approved or not desktop_shell.enabled(runtime):
            raise AppError(403, 'desktop_skill_declined', 'Skill code was not run (declined, expired or revoked); do not retry automatically')
        desktop_shell._approval.release()
        acquired = False
        service.db.refresh(skill)
        if (skill.content_hash or skill.manifest_hash) != expected_hash:
            raise AppError(409, 'skill_package_version_changed', 'The Skill package changed during confirmation')
        if require_authorization:
            from app.services.mcp_skills import MCPAndSkillService
            from app.services.skill_script_runtime import require_authorized_skill
            manager = MCPAndSkillService(service.db, service.workspace_id, service.actor_id, service.settings,
                                        workspace=service.workspace, principal=service.principal)
            _, grant = require_authorized_skill(manager, skill.id)
            invocation.grant_id = grant.id
            invocation.authorization_hash = manager._skill_authorization_hash(skill)
        current_root,current_scope = desktop_files.root_for(runtime, chat_id,verify=False)
        if current_root != root or current_scope!=preparation['scope']:
            raise AppError(409, 'desktop_shell_redirected', 'The project folder moved during confirmation; it was not recreated')
        invocation.result_json={**invocation.result_json,'phase':'preparing'}
        service.db.commit()
        staged,_=desktop_file_io.request({'action':'stage_skill','root':str(root),'require_root':current_scope!='terminal-workspace',
            'create_root':current_scope=='terminal-workspace' and not preparation['root_exists'],
            'root_identity':preparation['identity'],'package_root':package_relative,'store':store,'entries':entries,
            'tree_hash':expected_hash,'cwd_mode':payload.cwd_mode,**desktop_preparation.runtime_request(script_path),
            'runtime_identity':preparation['runtime']['identity']},timeout=desktop_file_io.TRANSFER_TIMEOUT,
            cancel_check=lambda:not desktop_shell.enabled(runtime))
        _context(service)
        service.db.refresh(skill)
        if (skill.content_hash or skill.manifest_hash)!=expected_hash or Path(staged['binary'])!=binary:
            raise AppError(409,'skill_package_version_changed','The Skill or interpreter changed during preparation')
        if desktop_files.root_for(runtime,chat_id,verify=False)!=(root,preparation['scope']):
            raise AppError(409,'desktop_shell_redirected','The native workspace changed during preparation')
        if require_authorization:
            require_authorized_skill(manager,skill.id)
        invocation.result_json={**invocation.result_json,'phase':'executing'}
        service.db.commit()
        def authorization_changed():
            if not desktop_shell.enabled(runtime): return True
            service.db.refresh(skill)
            if (skill.content_hash or skill.manifest_hash)!=expected_hash: return True
            if require_authorization: require_authorized_skill(manager,skill.id)
            return False
        result = desktop_commands.run_command(binary, argv, cwd, timeout, extra_env={
            'LEARNGRAPH_SKILL_ROOT': str(package_root), 'LEARNGRAPH_WORKSPACE_ROOT': str(root),
            'LEARNGRAPH_OUTPUT_DIR': str(root/'outputs'), 'PYTHONPATH': str(package_root),
        },cwd_info={'root':str(root),'path':package_relative if payload.cwd_mode=='package' else '',
                    'identity':staged['cwd_identity']},binary_identity=staged['runtime_identity'],cancel_check=authorization_changed)
        try:
            if authorization_changed():
                raise AppError(409,'desktop_command_canceled','The native authorization changed during execution')
        except AppError:
            result = {}
            raise
        if result['timed_out']:
            error_code, error_message = 'desktop_skill_timeout', 'Native Skill exceeded its execution deadline'
        elif result['truncated']:
            error_code, error_message = 'desktop_skill_output_limit', 'Native Skill exceeded the 64 KiB output limit'
        elif result['exit_code'] != 0:
            error_code, error_message = 'desktop_skill_failed', f"Native Skill exited with code {result['exit_code']}"
    except AppError as exc:
        error_code, error_message = exc.code, exc.message
        available = 'unavailable' not in exc.code
    except (OSError, ValueError, subprocess.SubprocessError):
        error_code, error_message = 'desktop_skill_failed', 'Could not run the native Skill; no Docker fallback was attempted'
    except BaseException:
        with _active_lock:
            _active.discard(invocation.id)
        raise
    finally:
        if acquired:
            desktop_shell._approval.release()
    try:
        response = SkillSandboxRunResponse(
            status='succeeded' if not error_code else 'failed' if available else 'unavailable', available=available,
            runtime_mode=desktop_platform.runtime_mode(), skill_id=skill.id, script_path=script_path, content_hash=expected_hash,
            chat_session_id=chat_id, package_root=package_relative, cwd_mode=payload.cwd_mode,
            argv_redacted=argv_redacted, exit_code=result.get('exit_code'), timed_out=result.get('timed_out', False),
            truncated=result.get('truncated', False), latency_ms=result.get('latency_ms', 0),
            stdout_summary=_redact_agent_text(result.get('output', ''), limit=65536),
            error_code=error_code, error_message=error_message, invocation_id=invocation.id,
        )
        invocation.status = 'succeeded' if not error_code else 'failed'
        invocation.error_code, invocation.error_message = error_code, error_message
        invocation.finished_at = utc_now()
        invocation.result_json = response.model_dump(mode='json')
        encoded = json.dumps(invocation.result_json, sort_keys=True).encode('utf-8')
        invocation.result_hash = hashlib.sha256(encoded).hexdigest()
        invocation.result_size_bytes = len(encoded)
        service.audit.record(actor_id=service.actor_id, action='skill.native_run', resource_type='skill',
            resource_id=skill.id, outcome=invocation.status, details={'script_path': script_path,
            'content_hash': expected_hash, 'host_execution': True, 'confirmed': False,
            'approval_mode': 'automatic', 'error_code': error_code})
        service.db.commit()
        return response
    finally:
        with _active_lock:
            _active.discard(invocation.id)
