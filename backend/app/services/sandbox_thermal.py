"""Keep frequently reused sandboxes warm, within the normal admission budgets."""
from __future__ import annotations

import logging
import re
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timezone

from sqlalchemy import select, update

from app.domain.models import FileRecord, SandboxInstance, SandboxJob, SandboxSession, utc_now
from app.providers.ports.sandbox import SandboxCreateSpec
from app.providers.sandbox_registry import get_sandbox_backend_registry
from app.services.sandbox_scheduler import evaluate_capacity, host_pressure, instance_envelope

logger = logging.getLogger(__name__)
_WORKERS = ThreadPoolExecutor(max_workers=2, thread_name_prefix='sandbox-predict')
_LOCK = threading.Lock()
_PENDING = set()
_RECENT = {}
_TOOLS = {'sandbox_exec', 'sandbox_bash', 'sandbox_write_file', 'sandbox_edit_file',
          'sandbox_pipeline', 'sandbox_run_notebook', 'sandbox_append_file'}
_INTENT = re.compile(r'(?:运行|执行|调试|编译|编写|生成|导出|制作|修改|分析|处理|转换|继续改).{0,24}'
                     r'(?:代码|脚本|程序|报表|表格|文档|压缩包|演示文稿|幻灯片|文件|python|excel|csv|ppt|word|pdf)'
                     r'|(?:run|execute|build|generate|create|edit|analyze|convert)\b.{0,32}'
                     r'\b(?:code|script|python|excel|csv|pptx?|word|pdf|spreadsheet)\b', re.I)


def record_use(instance, now):
    stats = dict(instance.observed_metrics or {})
    stamp = now.timestamp()
    gap = stamp - stats.get('used_at', 0)
    if gap > 1800:
        stats.update(burst=0, rebounds=0)
    if instance.state == 'SUSPENDED' or stats.get('predicted_at'):
        quick = 0 <= stamp - stats.get('stopped_at', 0) <= 300
        stats['rebounds'] = min(4, stats.get('rebounds', 0) + 1) if quick else 0
    stats['burst'] = min(12, stats.get('burst', 0) + 1) if gap < 180 else 1
    if 0 < gap < 1800:
        stats['interval'] = round(.7 * stats.get('interval', gap) + .3 * gap, 2)
    stats['used_at'] = stamp
    stats.pop('predicted_at', None)
    return stats


def retention(settings, instance, pressure, waiting):
    base = settings.sandbox_container_idle_ttl_seconds
    if not settings.sandbox_adaptive_idle:
        return base
    stats = instance.observed_metrics or {}
    if pressure >= settings.sandbox_probe_high_watermark:
        return min(base, 5)
    if waiting:
        return min(base, 10)
    if pressure >= settings.sandbox_probe_low_watermark or stats.get('predicted_at'):
        return min(base, 30)
    if not stats.get('used_at') or base < 120:
        return base
    ceiling = 1800 if pressure < .2 else 900 if pressure < .4 else 300
    if instance.runtime_profile == 'python-node-browser':
        ceiling = min(ceiling, 300)
    rebound = (0, 300, 600, 1200, 1800)[min(4, stats.get('rebounds', 0))]
    burst = stats.get('burst', 0)
    reuse = 1800 if burst >= 8 else 900 if burst >= 4 else 300 if burst >= 2 else 0
    return max(base, min(settings.sandbox_max_keepalive_seconds, ceiling, max(rebound, reuse)))


def eviction_score(instance, now, memory):
    stats = instance.observed_metrics or {}
    last = instance.idle_since or instance.updated_at or instance.created_at
    age = (now - last.replace(tzinfo=timezone.utc)).total_seconds()
    mib = memory.get(instance.backend_resource_ref, 0) / 1024**2
    return (age + mib + 300 * bool(stats.get('predicted_at')) - 60 * stats.get('burst', 0)
            - 120 * stats.get('rebounds', 0) - 1000 / max(1, stats.get('interval', 180))
            - min(120, stats.get('resume_ms', 0) / 10))


def hint(runtime, chat_id, allowed, *, text='', file_ids=(), tool=None):
    settings = getattr(runtime, 'settings', None)
    if (not getattr(settings, 'sandbox_predictive_prewarm', False) or not chat_id
            or settings.deployment_profile == 'personal_desktop' or not settings.sandbox_enabled
            or not settings.sandbox_agent_enabled or not settings.sandbox_instance_pooling_enabled
            or settings.sandbox_backend != 'sandboxd' or not getattr(runtime, 'sandbox_authorized', False)
            or getattr(runtime, 'sandbox', None) is None or not _TOOLS.intersection(allowed)):
        return
    explicit = tool in _TOOLS and tool in allowed
    intent = explicit or bool(_INTENT.search(text[:4096]))
    if not intent and not file_ids:
        return
    key = (runtime.workspace_id, runtime.actor_id, chat_id)
    now = time.monotonic()
    with _LOCK:
        if key in _PENDING or len(_PENDING) >= 2 or now - _RECENT.get(key, -60) < 15:
            return
        _PENDING.add(key)
    try:
        _WORKERS.submit(_prepare, settings, key, intent, tuple(file_ids or ())[:32])
    except RuntimeError:
        with _LOCK:
            _PENDING.discard(key)


def _prepare(settings, key, intent, files):
    from app.core.database import SessionLocal
    from app.services.sandbox import SandboxAgentWorkspaceService, _effective_network_policy
    workspace, actor, chat = key
    try:
        with SessionLocal() as db:
            if not intent:
                names = db.scalars(select(FileRecord.original_name).where(
                    FileRecord.workspace_id == workspace, FileRecord.id.in_(files)))
                if not any(name.lower().endswith(('.csv', '.xlsx', '.xls', '.zip')) for name in names):
                    return
            with _LOCK:
                if len(_RECENT) >= 512:
                    _RECENT.pop(next(iter(_RECENT)))
                _RECENT[key] = time.monotonic()
            if db.scalar(select(SandboxJob.id).where(SandboxJob.status == 'QUEUED').limit(1)):
                return
            service = SandboxAgentWorkspaceService(db, workspace, actor, settings)
            service._require_chat_session(chat)
            profile = 'python-node'
            scope = (SandboxInstance.workspace_id == workspace, SandboxInstance.owner_user_id == actor,
                     SandboxInstance.runtime_profile == profile, SandboxInstance.backend_id == 'sandboxd')
            if db.scalar(select(SandboxInstance.id).where(*scope, SandboxInstance.state.in_(
                    ('READY', 'BUSY', 'PROVISIONING', 'SUSPENDING'))).limit(1)):
                return
            backend = get_sandbox_backend_registry().default(settings)
            sample = backend.host_capacity_snapshot()
            if (not sample.get('memory_bytes') or host_pressure(sample) >= settings.sandbox_probe_low_watermark
                    or sample.get('active_sandboxes', 0) + 1 >= sample.get('max_active', settings.sandbox_host_max_active)):
                return
            if not evaluate_capacity(db, settings, actor, workspace_id=workspace, runtime_kind=profile)[0]:
                return
            envelope = service._egress_envelope()
            preferred = db.scalar(select(SandboxSession.backend_session_ref).where(
                SandboxSession.workspace_id == workspace, SandboxSession.owner_user_id == actor,
                SandboxSession.chat_session_id == chat, SandboxSession.runtime_kind == profile,
                SandboxSession.status == 'ready').order_by(SandboxSession.last_used_at.desc()).limit(1))
            instance = db.scalar(select(SandboxInstance).where(*scope, SandboxInstance.state == 'SUSPENDED',
                SandboxInstance.backend_resource_ref.is_not(None), SandboxInstance.expires_at > utc_now())
                .order_by((SandboxInstance.backend_resource_ref == preferred).desc(),
                          SandboxInstance.updated_at.desc()).limit(1))
            if instance:
                if (instance.resource_envelope or {}).get('network_policy') == _effective_network_policy(envelope):
                    _wake(service, instance, backend)
                return
            db.commit()
            limits = instance_envelope(settings, profile, {})
            backend.prewarm(SandboxCreateSpec(session_id='warm-' + uuid.uuid4().hex, image_ref='',
                runtime_kind=profile, workspace_path='', egress=envelope, memory_bytes=limits['memory_bytes'],
                memory_swap_bytes=limits['memory_bytes'] + max(0, settings.sandbox_memory_swap_bytes - settings.sandbox_memory_bytes),
                cpu_count=limits['cpu'], cpu_request=limits['cpu_request'], pids_max=limits['pids'],
                disk_bytes=limits['disk_bytes']))
    except Exception:
        logger.debug('Speculative sandbox preparation skipped', exc_info=True)
    finally:
        with _LOCK:
            _PENDING.discard(key)


def _wake(service, instance, backend):
    from app.services.sandbox import _sandbox_workspace_root, InterProcessFileLock
    import hashlib
    db = service.db
    stripe = hashlib.sha256(instance.id.encode()).hexdigest()[:3]
    db.commit()
    with InterProcessFileLock(_sandbox_workspace_root(service.settings) / '.locks' / stripe):
        db.refresh(instance)
        if instance.state != 'SUSPENDED':
            return
        if db.get_bind().dialect.name == 'postgresql':
            from app.domain.models import User
            db.execute(select(User.id).where(User.id == service.actor_id).with_for_update())
        claimed = db.execute(update(SandboxInstance).where(SandboxInstance.id == instance.id,
            SandboxInstance.state == 'SUSPENDED', SandboxInstance.active_executions == 0).values(state='PROVISIONING'))
        if not claimed.rowcount:
            db.rollback()
            return
        service._check_instance_quota(('READY', 'BUSY', 'SATURATED', 'SUSPENDING'))
        db.commit()
        start = time.monotonic()
        try:
            backend.resume(instance.id, instance.backend_resource_ref)
        except Exception:
            instance.state = 'SUSPENDED'
            db.commit()
            raise
        now = utc_now()
        instance.state = 'READY'
        instance.idle_since = now
        instance.observed_metrics = {**(instance.observed_metrics or {}), 'predicted_at': now.timestamp(),
                                     'resume_ms': round(1000 * (time.monotonic() - start))}
        db.commit()
