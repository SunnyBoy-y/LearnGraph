"""Small turn-local controller backed by durable, scoped tool records, not model history."""
from collections import deque
from hashlib import sha256
import json
import os
import time
import uuid
from pathlib import PurePosixPath
import re

from sqlalchemy import select


def check_digest(data, expected):
    from app.core.errors import AppError
    digest = sha256(data).hexdigest()
    if expected is not None and (not isinstance(expected, str) or digest != expected.lower()):
        raise AppError(409, 'artifact_digest_mismatch',
                       'The submitted SHA-256 does not match the snapshot. Verify these bytes again.')
    return {'sha256': digest, 'delivery_match': 'matched' if expected else 'not_verified',
            'runtime_verification': 'not_attested'}


def intent(text):
    text = text.strip().casefold()
    if len(text) > 160 or re.search(r'不要发|别发|不用发|不要打包|不要交付|先不发|不需要发', text):
        return 'normal'
    if re.search(r'(?<!不要)(?<!别)重新做|从头开始|从零重写|^restart$', text):
        return 'restart'
    if re.search(r'单文件|单个html|single[- ]html', text) and re.search(r'发我|发给我|交付|打包|导出|给我|直接发', text):
        return 'transform'
    if re.fullmatch(r'(?:请|麻烦|快点|现在|直接|就|不要优化了|别改了|停止优化|把|这个|文件|项目|成品|给我|发给我|发我|交付|吧|[，。,！!\s])+', text) and re.search('发我|发给我|交付', text):
        return 'deliver'
    if text.startswith(('继续', '接着', 'resume', '快点', '不要优化', '换个风格')):
        return 'resume'
    return 'normal'


def recent_paths(db, workspace, session, before=None):
    from app.services.chat import Message, MessagePartRecord as Part, MessageVersion as Version
    # Select paths only. Cancelled turns often contain finished writes. Never replay source or argv.
    name = Part.data['tool_name'].as_string()
    path = Part.data['input']['path'].as_string()
    query = (select(path).select_from(Part)
             .join(Version, Version.id == Part.message_version_id)
             .join(Message, Message.id == Version.message_id)
             .where(Message.workspace_id == workspace, Message.session_id == session,
                    Part.workspace_id == workspace, Version.workspace_id == workspace,
                    Version.version == Message.version, Message.role == 'assistant',
                    Part.part_type == 'tool_call', Part.status == 'completed',
                    name.in_(['sandbox_write_file', 'desktop_write_file', 'desktop_edit_file',
                              'sandbox_publish_file', 'desktop_publish_file']))
             .order_by(Message.created_at.desc(), Part.ordinal.desc()).limit(48))
    if before:
        cutoff = select(Message.created_at).where(Message.id == before,
            Message.workspace_id == workspace, Message.session_id == session).scalar_subquery()
        query = query.where(Message.created_at < cutoff)
    paths = []
    for raw in db.scalars(query):
        if not isinstance(raw, str) or len(raw) > 220 or any(ord(c) < 32 for c in raw):
            continue
        p = PurePosixPath(raw.replace('\\', '/'))
        if not p.is_absolute() and not any(x.startswith('.') for x in p.parts) and str(p) not in paths:
            paths.append(str(p))
    return paths


def arguments(function):
    value = function.get('arguments')
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


def task_directory(settings, workspace, actor, session):
    from app.services.tool_results import ToolResultStore
    storage = getattr(settings, 'storage_root', None)
    if not storage or not session:
        return None
    return ToolResultStore(storage, workspace, actor, session).root / 'execution'


def persist(file, value):
    file.parent.mkdir(parents=True, exist_ok=True)
    temp = file.with_name(uuid.uuid4().hex + '.tmp')
    try:
        temp.write_text(json.dumps(value, ensure_ascii=False), encoding='utf-8')
        os.replace(temp, file)
    finally:
        temp.unlink(missing_ok=True)


def restore(file):
    try:
        data = json.loads(file.read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def signature(name, args):
    shape = json.dumps(args, sort_keys=True, ensure_ascii=False)
    if len(str(args.get('command') or args.get('code') or args.get('script') or '')) > 80:
        shape = re.sub(r'(?<![\w.])-?\d+(?:\.\d+)?', '#', shape)
    return name, sha256(shape.encode()).digest()


class Control:
    def __init__(self, text, paths=(), directory=None):
        self.mode = intent(text)
        self.paths = list(paths) if self.mode in {'deliver', 'transform', 'resume'} else []
        self.entry = next((p for p in self.paths if PurePosixPath(p).name == 'index.html'), None)
        self.checked = False
        self.calls = deque(maxlen=5)
        self.count = 0
        self.phase = 'recovery' if self.paths else 'implementation'
        self.directory = directory
        self.previous = restore(directory / 'task.json') if directory and self.mode != 'restart' else {}
        if self.mode in {'deliver','transform','resume'} and self.previous.get('paths'):
            self.paths = list(dict.fromkeys(self.previous['paths'] + self.paths))[:48]
            self.entry = self.previous.get('entry') or self.entry
        self.started = time.monotonic()
        self.tokens = 0
        self.delivery_grace = 0
        self.report = None
        self.published = None
        self.turn = uuid.uuid4().hex
        self.dirty = False
        self.frozen = self.mode in {'deliver','transform'} and bool(self.paths)
        if self.mode == 'restart':
            self.dirty = True
            self.save()

    def save(self):
        if not self.directory or not self.dirty:
            return
        snapshot = dict(paths=self.paths[:48], entry=self.entry, phase=self.phase,
                        turn=self.turn, calls=self.count, tokens=self.tokens,
                        elapsed_s=round(time.monotonic()-self.started, 2), updated=time.time(),
                        last_verified=self.report.get('verification_id') if self.report and self.report.get('offline_smoke') == 'passed' else None,
                        published=self.published)
        try:
            persist(self.directory / 'task.json', snapshot)
        except OSError:
            self.directory = None  # SQL tool records are still available for recovery.

    def checkpoint(self, name, args, meta):
        if name == 'frontend_verify' and meta.get('verification'):
            self.report = meta['verification']
            self.phase = 'verification'
            self.dirty = True
        if self.limited() and name in {'sandbox_publish_file', 'sandbox_publish_image', 'desktop_publish_file'}:
            self.delivery_grace += 1
        if name in {'desktop_write_file','desktop_edit_file','sandbox_write_file','sandbox_edit_file',
                    'desktop_apply_patch','sandbox_apply_patch','desktop_publish_file','sandbox_publish_file','frontend_build'}:
            paths = [args.get('path')] + [f.get('path') for f in (args.get('files') or []) if isinstance(f,dict)]
            if name == 'frontend_build':
                paths = [meta.get('entry')]
            for path in paths:
                if not isinstance(path,str) or not path or len(path)>256:
                    continue
                path = str(PurePosixPath(path.replace('\\','/')))
                if name.endswith('publish_file'):
                    self.published = path
                    self.report = meta.get('verification') or None
                elif name != 'frontend_build':
                    self.phase = 'implementation'
                    self.report = self.published = None
                if path.lower().endswith('index.html') and name != 'frontend_build' and not name.endswith('publish_file'):
                    self.entry = path
                self.paths = list(dict.fromkeys([path, *self.paths]))[:48]
                self.dirty = True
        self.save()

    def limited(self):
        return self.count >= 120 or self.tokens >= 1500000 or time.monotonic()-self.started >= 1800

    def finish(self, text, trace):
        if not self.count:
            return text
        trace['execution'] = dict(phase=self.phase,calls=self.count,reported_tokens=self.tokens,
                                  elapsed_s=round(time.monotonic()-self.started,2), budget_exhausted=self.limited())
        self.save()
        if self.report:
            r = self.report
            trace['execution']['verification'] = r
            if r.get('offline_smoke') == 'unavailable':
                return text + '\n\n浏览器检查未完成，HTML 运行效果尚未验证。'
            status = '通过' if r.get('offline_smoke') == 'passed' else '未通过'
            return text + f"\n\n验收记录：离线冒烟{status}，错误 {r.get('error_count',0)}，警告 {r.get('warning_count',0)}；视觉：{r.get('visual')}；交互：{r.get('interaction')}。完整流程和持续性能未验收。"
        if self.published and self.published.lower().endswith(('.html','.htm')):
            return text + '\n\n验收记录：已交付文件，未取得对应版本的运行验证。'
        return text

    def state(self, origin):
        return dict(mode=self.mode, phase=self.phase, recent_paths=self.paths[:16], entry=self.entry,
                    previous_phase=self.previous.get('phase'), last_verified=self.previous.get('last_verified'),
                    preserve_existing_work=self.frozen, max_calls=120, max_seconds=1800, max_reported_tokens=1500000,
                    current_channel=origin, default_delivery=origin if origin in {'wechat','feishu'} else 'chat_attachment',
                    external_send='requires_current_turn_authorization', paths_are_hints_not_live_files=True)

    def block(self, name, args):
        if self.limited():
            is_pure_delivery = (
                name in {'sandbox_publish_file', 'sandbox_publish_image', 'desktop_publish_file'}
                and not (name == 'sandbox_publish_file' and args.get('content'))
            )
            if is_pure_delivery and self.delivery_grace < 3:
                return None
            return 'Task budget reached. Summarize completed work and pending checks.'
        if len(self.calls)==5 and len(set(self.calls))==1 and self.calls[-1][0]==signature(name,args):
            return 'Five equivalent results. Change strategy or report the blocker.'
        if self.frozen:
            allowed = {'desktop_list_files','desktop_glob','desktop_read_file','desktop_grep','sandbox_list_files',
                       'sandbox_read_file','sandbox_grep','desktop_publish_file','sandbox_publish_file',
                       'frontend_verify','frontend_build','read_tool_result','sandbox_read_result','agent_runtime_snapshot',
                       'list_session_files','lg_capability_search','lg_capability_activate','get_current_time',
                       'desktop_get_command','desktop_wait_commands','sandbox_get_job','analyze_image','read_session_file',
                       'desktop_file_outline','desktop_read_symbol','desktop_file_diff','desktop_file_summary'}
            if name not in allowed or (name=='sandbox_publish_file' and args.get('content')):
                return 'Delivery only. No mutation or shell. Inspect the existing entry, then use frontend_build and frontend_verify.'
            if name in {'frontend_build','frontend_verify'} and not self.checked:
                return 'Inspect the current project first.'
        if self.paths and self.mode in {'deliver', 'transform'}:
            path = str(args.get('path', '')).replace('\\', '/')
            if name in {'sandbox_write_file','desktop_write_file','desktop_edit_file','sandbox_publish_file'}:
                if name != 'sandbox_publish_file' or args.get('content'):
                    if path in self.paths or path.lower().endswith(('.html','.htm','.jsx','.tsx','.css')):
                        return 'Preserve the existing project. Inspect its entry, then bundle to a new path using the build tool. Do not rewrite HTML.'
            if not self.checked and name in {'sandbox_bash','sandbox_exec','desktop_shell_exec','desktop_run_command',
                                             'desktop_publish_file','sandbox_publish_file','desktop_apply_patch','sandbox_apply_patch'}:
                return 'Inspect the current project with list_files, glob or read_file before packaging or delivery.'
        return None

    def observe(self, name, args, output, ok):
        self.count += 1
        if ok and name in {'desktop_list_files','desktop_glob','desktop_read_file','sandbox_list_files','sandbox_read_file'}:
            self.checked = True
            self.phase = 'packaging' if self.mode == 'transform' else 'inspection'
        if ok and name in {'desktop_publish_file','sandbox_publish_file'}:
            self.phase = 'published'
        if name not in {'desktop_shell_exec','desktop_run_command','sandbox_bash','sandbox_exec',
                        'desktop_read_file','sandbox_read_file','desktop_grep','sandbox_grep'}:
            self.calls.clear()
            return None
        try:
            data = json.loads(output)
        except (TypeError, ValueError):
            data = output
        if isinstance(data, dict):
            data = {k:v for k,v in data.items() if k not in {'duration_ms','latency_ms','elapsed_ms','result_ref','job_id','process_id'}}
        key = signature(name, args)
        if self.calls and self.calls[-1][0] != key:
            self.calls.clear()
        self.calls.append((key, sha256(json.dumps(data, sort_keys=True).encode()).digest()))
        if len(self.calls) == 5 and len(set(self.calls)) == 1:
            return 'Five equivalent calls with unchanged results. Stop this strategy; inspect the cause or report the blocker.'
        if len(self.calls) >= 3:
            return 'Similar calls: reuse one script, batch parameters and compare results against an explicit target.'


def model_result(service, session, call, output, meta):
    fn = call.get('function') or {}
    name = fn.get('name')
    control = getattr(service, '_turn_control', None)
    if not control or not isinstance(name, str) or not isinstance(output, str):
        return output
    warning = control.observe(name, arguments(fn), output, meta.get('status') != 'failed')
    if meta.get('status','completed') == 'completed':
        control.checkpoint(name, arguments(fn), meta)
    if name in {'analyze_image','desktop_read_file','desktop_shell_exec','sandbox_read_file','sandbox_exec','sandbox_bash'}:
        limit = 3500 if name == 'analyze_image' else 14000
        if len(output) > limit and '"result_ref"' not in output:
            store = service._tool_result_store(session)
            if store:
                try:
                    ref = store.save({'raw':output})
                    output = json.dumps(dict(result_ref=ref, truncated=True, head=output[:limit//2], tail=output[-limit//2:],
                        recovery='read_tool_result(field=raw, result_ref=..., pattern=...)'), ensure_ascii=False)
                except OSError:
                    pass  # Never lose the only copy on an offload failure.
    if warning or name.startswith('desktop_'):
        try:
            data = json.loads(output)
        except ValueError:
            return output + ('\nHarness: ' + warning if warning else '')
        if not isinstance(data, dict):
            return output
        if name == 'desktop_wait_commands' and data.get('running_ids'):
            warning = 'Jobs are still running. Wait only on running_ids with desktop_wait_commands; do not restart them.'
        elif name in {'desktop_apply_patch', 'desktop_edit_file', 'desktop_write_file'} and data.get('error') == 'native_code_changed':
            warning = 'Re-read the affected file with desktop_read_file, recheck the edit against current text and use its sha256. Never force an overwrite.'
        elif name in {'desktop_shell_exec', 'desktop_get_command'} and data.get('exit_code') not in (0, None):
            log = str(data.get('output', ''))
            if 'CommandNotFoundException' in log:
                warning = 'Check Get-Command first. For missing rg use desktop_grep or Select-String. Do not replay completed steps.'
            elif 'patch failed:' in log or 'patch does not apply' in log:
                warning = 'Read current text and use desktop_apply_patch with unique matches instead of piping a diff through PowerShell.'
        if warning:
            data.setdefault('harness_hint', warning)
            return json.dumps(data, ensure_ascii=False)
    return output
