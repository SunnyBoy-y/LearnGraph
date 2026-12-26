"""Unified sandbox execution scheduler (execution pool).

Design: doc/LearnGraph_沙箱执行池与统一调度设计_v1.0.md

The scheduler owns all capacity decisions. Agents never schedule; they submit
SandboxJob records and follow job state. Capacity shortage keeps a job QUEUED
(HTTP 202 semantics) instead of failing the caller, and the scheduler resumes
QUEUED jobs as capacity frees up.
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import timedelta
from typing import Any, Callable

from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import set_committed_value

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.models import (
    SandboxAgentEvent,
    SandboxAgentTask,
    SandboxAgentCommand,
    SandboxInstance,
    SandboxJob,
    SandboxReservation,
    SandboxSession,
    utc_now,
)
from app.providers.remote.sandbox import SandboxBackendUnavailable
from app.services.agent_execution_profiles import task_requires_sandbox_capacity

logger = logging.getLogger(__name__)

# AppError codes that mean "capacity shortage → queue, don't fail".
CAPACITY_CODES = {
    "sandbox_user_concurrency_limit",
    "sandbox_host_capacity_exhausted",
    "sandbox_host_memory_budget",
    "sandbox_host_cpu_budget",
    "sandbox_host_disk_reserve",
    "sandbox_session_busy",
    "sandbox_instance_saturated",
}

# Retryable backend failures (queue with backoff, bounded attempts).
RETRYABLE_CODES = {"sandbox_backend_unavailable"}

MAX_JOB_ATTEMPTS = 5
CLAIM_WAIT_SECONDS = 30
WORKER_LEASE_SECONDS = 90
WORKER_HEARTBEAT_SECONDS = 15


class JobOwnershipLost(RuntimeError):
    """A superseded worker must not execute tools or commit an outcome."""


def _task_matches_job(task, job) -> bool:
    return bool(task is not None and task.workspace_id == job.workspace_id
        and task.owner_user_id == job.owner_user_id and task.chat_session_id == job.chat_session_id
        and task.latest_job_id in (None, getattr(job, "id", None)))


@contextmanager
def _worker_heartbeat(job_id: str, token: str, settings: Settings):
    from app.core.database import SessionLocal

    stop = threading.Event()

    def renew():
        while not stop.wait(WORKER_HEARTBEAT_SECONDS):
            try:
                with SessionLocal() as db:
                    if not SandboxSchedulerService(db, settings)._renew_worker_lease(job_id, token):
                        return
            except Exception:
                logger.exception("sandbox worker lease renewal failed for %s", job_id)

    thread = threading.Thread(target=renew, name="sandbox-worker-lease", daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(timeout=1)

# Module-level executor so queued jobs run concurrently without blocking the
# scheduler tick; each worker uses its own DB session.
_SCHEDULER_EXECUTOR_LOCK = threading.Lock()
_SCHEDULER_EXECUTOR: ThreadPoolExecutor | None = None
_JOB_CHANGED = threading.Condition()
_DISPATCH_LOCK = threading.Lock()
_IN_FLIGHT = {}
# A child command must be able to complete even if every ordinary worker is waiting on a model turn.
_NESTED_COMMAND = ThreadPoolExecutor(max_workers=1, thread_name_prefix='sandbox-child')
_LAST_SWEEP = 0.0
_WAKEUPS = set()
_PRESSURE = {}


def request_dispatch():
    with _JOB_CHANGED:
        for loop, event in _WAKEUPS:
            if not loop.is_closed():
                loop.call_soon_threadsafe(event.set)


@contextmanager
def dispatch_notifications():
    pair = asyncio.get_running_loop(), asyncio.Event()
    with _JOB_CHANGED:
        _WAKEUPS.add(pair)
    try:
        yield pair[1]
    finally:
        with _JOB_CHANGED:
            _WAKEUPS.discard(pair)


def _completed(future):
    with _JOB_CHANGED:
        _IN_FLIGHT.pop(future, None)
    request_dispatch()


def host_pressure(sample):
    memory = sample.get('memory_bytes') or sample.get('host_memory_bytes') or 1
    used = max(sample.get('observed_memory_bytes') or 0, sample.get('host_used_memory_bytes') or 0)
    return max(used / memory, (sample.get('observed_cpu_percent') or 0) / 100,
               (sample.get('cpu_pressure') or 0) / 100, (sample.get('memory_pressure') or 0) / 25,
               (sample.get('io_pressure') or 0) / 50)


def pressure_limited(settings, sample):
    ratio = host_pressure(sample)
    if not sample.get('sample_time'):
        return ratio >= settings.sandbox_probe_high_watermark
    key = settings.sandboxd_url
    with _JOB_CHANGED:
        blocked, rounds, previous = _PRESSURE.get(key, (False, 0, 0))
        if sample['sample_time'] > previous:
            if ratio >= settings.sandbox_probe_high_watermark:
                blocked, rounds = True, 0
            elif blocked:
                rounds = rounds + 1 if ratio <= settings.sandbox_probe_low_watermark else 0
                blocked = rounds < settings.sandbox_probe_low_recovery_rounds
            _PRESSURE[key] = blocked, rounds, sample['sample_time']
        return blocked


def instance_envelope(settings, runtime_kind, vector):
    # Leave room for the interpreter and the supervisor. Browser workloads get the full limit.
    memory = settings.sandbox_memory_bytes
    if runtime_kind == 'python-node':
        requested = int(vector.get('memory_bytes', 0))
        baseline = 256 * 1024**2 if 0 < requested <= 128 * 1024**2 else 1024**3
        memory = min(memory, max(baseline, requested + 128 * 1024**2))
    return dict(cpu=settings.sandbox_cpu_count, cpu_request=min(settings.sandbox_cpu_count,
                max(.1, float(vector.get('cpu', .5)))), memory_bytes=memory,
                pids=settings.sandbox_pids_max, disk_bytes=settings.sandbox_disk_bytes)


def notify_job_change() -> None:
    """Wake local waiters; persisted jobs remain authoritative across processes."""
    with _JOB_CHANGED:
        _JOB_CHANGED.notify_all()


def foreground_wait_seconds(settings: Settings) -> float:
    return float(settings.sandbox_queue_deadline_seconds + settings.sandbox_wall_time_seconds + 5)


def append_agent_event(db: Session, task: SandboxAgentTask, event_type: str, payload: dict[str, Any]) -> None:
    """Allocate the sequence under the database write lock, including control races."""
    db.flush()
    seq = db.execute(update(SandboxAgentTask).where(SandboxAgentTask.id == task.id)
        .values(event_seq=func.coalesce(SandboxAgentTask.event_seq, 0) + 1)
        .returning(SandboxAgentTask.event_seq)
        .execution_options(synchronize_session=False)).scalar_one()
    set_committed_value(task, "event_seq", seq)
    from app.services.task_part_projection import project_task_terminal
    project_task_terminal(db, task)
    db.add(
        SandboxAgentEvent(
            workspace_id=task.workspace_id,
            task_id=task.id,
            seq=seq,
            event_type=event_type,
            payload=payload,
        )
    )


def _get_executor(max_workers: int) -> ThreadPoolExecutor:
    global _SCHEDULER_EXECUTOR
    with _SCHEDULER_EXECUTOR_LOCK:
        if _SCHEDULER_EXECUTOR is None:
            _SCHEDULER_EXECUTOR = ThreadPoolExecutor(
                max_workers=max(1, int(max_workers or 4)),
                thread_name_prefix="sandbox-sched",
            )
        return _SCHEDULER_EXECUTOR


def workload_request_vector(
    settings: Settings, workload_class: str
) -> dict[str, Any]:
    """Server-authoritative resource hint for a workload class.

    Agents never supply raw resource numbers; the deployment maps a workload
    class to a bounded request vector.
    """
    classes = settings.sandbox_workload_classes or {}
    vector = classes.get(workload_class) or classes.get("python") or {
        "cpu": 0.5,
        "memory_bytes": 512 * 1024 * 1024,
        "pids": 64,
    }
    return {
        "cpu": min(settings.sandbox_cpu_count, max(.05, float(vector.get("cpu", 0.5)))),
        "memory_bytes": min(settings.sandbox_memory_bytes, max(8 * 1024**2,
                            int(vector.get("memory_bytes", 512 * 1024 * 1024)))),
        "pids": min(settings.sandbox_pids_max, max(8, int(vector.get("pids", 64)))),
    }


SANDBOX_SCHEDULING_POLICY_KEY = "sandbox.scheduling_policy"


def workspace_scheduling_policy(db: Session, workspace_id: str) -> dict[str, Any]:
    """Read the workspace-admin sandbox scheduling policy (clamped).

    Returns raw override fields; callers combine them with deployment defaults
    and platform hard caps (``min`` semantics — an override can never raise a
    cap, only lower it).
    """
    from app.domain.models import WorkspaceSetting

    record = db.scalar(
        select(WorkspaceSetting).where(
            WorkspaceSetting.workspace_id == workspace_id,
            WorkspaceSetting.key == SANDBOX_SCHEDULING_POLICY_KEY,
        )
    )
    if record is None or not isinstance(record.value, dict):
        return {}
    raw = record.value
    result: dict[str, Any] = {}
    for field in (
        "max_instances_per_user",
        "max_parallel_execs_per_instance",
        "queue_depth_per_user",
        "user_weight",
        "profiles",
    ):
        if field in raw and raw[field] is not None:
            result[field] = raw[field]
    return result


def effective_max_instances(
    settings: Settings, policy: dict[str, Any] | None = None
) -> int:
    policy = policy or {}
    override = policy.get("max_instances_per_user")
    if isinstance(override, int) and not isinstance(override, bool) and override > 0:
        override = min(override, settings.sandbox_hard_max_instances_per_user)
    else:
        override = settings.sandbox_default_max_instances_per_user
    return min(
        settings.sandbox_hard_max_instances_per_user,
        override,
        settings.sandbox_active_per_user,
    )


def effective_max_parallel(
    settings: Settings, policy: dict[str, Any] | None = None
) -> int:
    policy = policy or {}
    override = policy.get("max_parallel_execs_per_instance")
    if isinstance(override, int) and not isinstance(override, bool) and override > 0:
        override = min(override, settings.sandbox_hard_max_parallel_execs_per_instance)
    else:
        override = settings.sandbox_default_max_parallel_execs_per_instance
    return min(settings.sandbox_hard_max_parallel_execs_per_instance, override)


def effective_queue_depth(settings: Settings, policy: dict[str, Any] | None = None) -> int:
    policy = policy or {}
    override = policy.get("queue_depth_per_user")
    if isinstance(override, int) and not isinstance(override, bool) and override > 0:
        return max(1, override)
    return settings.sandbox_default_queue_depth_per_user


def queue_depth(db: Session, owner_user_id: str) -> int:
    return int(
        db.scalar(
            select(func.count(SandboxJob.id)).where(
                SandboxJob.owner_user_id == owner_user_id,
                SandboxJob.status.in_(("QUEUED", "STARTING")),
            )
        )
        or 0
    )


def evaluate_capacity(
    db: Session,
    settings: Settings,
    actor_id: str,
    *,
    exclude_session_id: str | None = None,
    workspace_id: str | None = None,
    runtime_kind: str | None = None,
    reuse_instance_id: str | None = None,
    request_vector: dict | None = None,
) -> tuple[bool, str | None, int]:
    """Evaluate whether a new execution can be admitted for the actor.

    Returns ``(ok, reason, retry_after_seconds)``. This mirrors the old
    ``_enforce_sandbox_capacity`` checks but returns a queueable result instead
    of raising; the unified scheduler uses it for both admission and queue
    reason reporting.
    """
    policy = (
        workspace_scheduling_policy(db, workspace_id)
        if workspace_id
        else {}
    )
    active_states = ("STARTING", "RUNNING", "WARM_IDLE")
    # Count physical runtimes once. A pooled session is a namespace within an
    # instance, not an additional container. Unallocated failed sessions do not
    # consume capacity merely because they still have a command lease.
    instances = list(db.scalars(select(SandboxInstance).where(
        SandboxInstance.state.in_(("PROVISIONING", "READY", "BUSY", "SATURATED")))))
    pooled_refs = select(SandboxInstance.backend_resource_ref).where(
        SandboxInstance.backend_resource_ref.is_not(None), SandboxInstance.state != 'DESTROYED')
    legacy = list(db.execute(select(SandboxSession.id, SandboxSession.owner_user_id).where(
        SandboxSession.lifecycle_state.in_(active_states), SandboxSession.backend_session_ref.is_not(None),
        SandboxSession.backend_session_ref.not_in(pooled_refs))))
    reusable = next((i for i in instances if i.id == reuse_instance_id), None)
    if reusable is None and runtime_kind and workspace_id and settings.sandbox_instance_pooling_enabled:
        reusable = next((i for i in instances if i.owner_user_id == actor_id
            and i.workspace_id == workspace_id and i.runtime_profile == runtime_kind
            and i.backend_resource_ref and i.active_executions < i.max_parallel_execs), None)
    reuse_legacy = any(s.id == exclude_session_id for s in legacy)
    additional = 0 if reusable is not None or reuse_legacy else 1
    if reusable is not None and reusable.active_executions >= reusable.max_parallel_execs:
        return False, "waiting_capacity", 1
    user_active = sum(i.owner_user_id == actor_id for i in instances) + sum(s.owner_user_id == actor_id for s in legacy)
    max_instances = effective_max_instances(settings, policy)
    if user_active + additional > max_instances:
        return False, "waiting_capacity", 1

    host_active = len(instances) + len(legacy)
    if host_active + additional > settings.sandbox_host_max_active:
        return False, "waiting_capacity", 10

    from app.services.sandbox import _sandbox_workspace_root

    host_cpus = getattr(settings, "sandbox_host_cpus", 0) or 0
    host_memory = getattr(settings, "sandbox_host_memory_bytes", 0) or 0
    pressure = None
    combined_probe = False
    # sandboxd returns both totals and pressure. Fetch it once instead of
    # requesting /capacity twice (each request used to resample all runners).
    try:
        from app.providers.sandbox_registry import get_sandbox_backend_registry

        backend = get_sandbox_backend_registry().default(settings)
        snapshot = getattr(backend, "host_capacity_snapshot", None)
        if callable(snapshot):
            combined_probe = True
            pressure = snapshot()
            host_cpus = int(pressure.get("cpu_count") or 0)
            host_memory = int(pressure.get("memory_bytes") or 0)
        else:
            host_cpus, host_memory = backend.host_capacity()
    except Exception:  # noqa: BLE001 - probe is best-effort
        pass
    vector = request_vector or {}
    envelope = instance_envelope(settings, runtime_kind, vector) if runtime_kind and settings.sandbox_instance_pooling_enabled else {}
    memory = (len(legacy) * settings.sandbox_memory_bytes +
              sum((i.resource_envelope or {}).get('memory_bytes', settings.sandbox_memory_bytes) for i in instances))
    cpu = (len(legacy) * settings.sandbox_cpu_count +
           sum((i.resource_envelope or {}).get('cpu_request', settings.sandbox_cpu_count) for i in instances))
    if additional:
        memory += envelope.get('memory_bytes', settings.sandbox_memory_bytes)
        cpu += envelope.get('cpu_request', settings.sandbox_cpu_count)
    if vector and (vector.get('cpu', 0) > settings.sandbox_cpu_count or
                   vector.get('memory_bytes', 0) > settings.sandbox_memory_bytes or
                   vector.get('pids', 0) > settings.sandbox_pids_max):
        return False, 'sandbox_request_too_large', 0
    if host_memory > 0 and memory > host_memory * settings.sandbox_host_max_allocated_memory_ratio:
        return False, 'waiting_capacity', 2
    if host_cpus > 0 and cpu > host_cpus * settings.sandbox_host_max_allocated_cpu_ratio:
        return False, 'waiting_capacity', 2

    import shutil

    free = shutil.disk_usage(_sandbox_workspace_root(settings)).free
    if free < settings.sandbox_host_minimum_free_disk_bytes:
        return False, "waiting_capacity", 30

    # Real-time pressure probe: high watermark tightens admission. Hard
    # reservations above remain the primary gate; the probe only lowers the
    # effective concurrency (never raises it).
    try:
        from app.providers.sandbox_registry import get_sandbox_backend_registry

        if not combined_probe:
            pressure_backend = get_sandbox_backend_registry().default(settings)
            probe = getattr(pressure_backend, "observed_pressure", None)
            pressure = probe() if callable(probe) else None
        if pressure and pressure_limited(settings, pressure):
            return False, 'waiting_resource_pressure', 2
    except Exception:  # noqa: BLE001 - probe is best-effort
        pass

    return True, None, 0


def wake_capacity_waiters(db: Session, owner_user_id: str) -> None:
    """Make this owner's capacity waiters eligible in the release transaction.

    Admission still rechecks every quota. Backend-error backoff and pressure
    backoff remain intact; a released slot only ends capacity retry delays.
    """
    db.execute(update(SandboxJob).where(
        SandboxJob.owner_user_id == owner_user_id,
        SandboxJob.status == "QUEUED",
        SandboxJob.reason == "waiting_capacity",
    ).values(available_at=utc_now()).execution_options(synchronize_session=False))


class SandboxSchedulerService:
    """Persistent job queue + fair-ish admission for sandbox work."""

    def __init__(self, db: Session, settings: Settings) -> None:
        self.db = db
        self.settings = settings
        self._claim_token: str | None = None

    def _renew_worker_lease(self, job_id: str, token: str) -> bool:
        now = utc_now()
        changed = self.db.execute(update(SandboxJob).where(
            SandboxJob.id == job_id, SandboxJob.claim_token == token,
            SandboxJob.status.in_(("STARTING", "RUNNING")),
            SandboxJob.worker_lease_until > now,
        ).values(worker_lease_until=now + timedelta(seconds=WORKER_LEASE_SECONDS))
            .execution_options(synchronize_session=False))
        if changed.rowcount == 1:
            self.db.execute(update(SandboxReservation).where(SandboxReservation.job_id == job_id,
                SandboxReservation.status.in_(('PENDING', 'HELD'))).values(
                expires_at=now + timedelta(seconds=max(WORKER_LEASE_SECONDS, self.settings.sandbox_reservation_ttl_seconds))))
        self.db.commit()
        return changed.rowcount == 1

    def _lock_owned_job(self, job: SandboxJob) -> None:
        token = getattr(self, "_claim_token", None)
        if token is None:
            return
        changed = self.db.execute(update(SandboxJob).where(
            SandboxJob.id == job.id, SandboxJob.claim_token == token,
            SandboxJob.worker_lease_until > utc_now(),
            SandboxJob.status.in_(("STARTING", "RUNNING")),
        ).values(claim_token=token).execution_options(synchronize_session=False))
        if changed.rowcount != 1:
            self.db.rollback()
            raise JobOwnershipLost("Sandbox worker no longer owns this execution")

    # ── submission ─────────────────────────────────────────────────────

    def submit_job(
        self,
        *,
        workspace_id: str,
        owner_user_id: str,
        chat_session_id: str,
        kind: str,
        payload: dict[str, Any],
        workload_class: str = "default",
        idempotency_key: str | None = None,
        deadline_seconds: int | None = None,
        commit: bool = True,
    ) -> SandboxJob:
        key_hash = (
            hashlib.sha256(idempotency_key.encode()).hexdigest()
            if idempotency_key
            else None
        )
        if key_hash:
            existing = self.db.scalar(
                select(SandboxJob).where(
                    SandboxJob.workspace_id == workspace_id,
                    SandboxJob.owner_user_id == owner_user_id,
                    SandboxJob.idempotency_key_hash == key_hash,
                )
            )
            if existing is not None:
                if (existing.chat_session_id!=chat_session_id or existing.kind!=kind or
                    {k:v for k,v in (existing.payload_json or {}).items() if not k.startswith('_')} !=
                    {k:v for k,v in (payload or {}).items() if not k.startswith('_')}):
                    raise AppError(409,'idempotency_key_conflict','Execution key has a different payload')
                return existing
        now = utc_now()
        if queue_depth(self.db, owner_user_id) >= effective_queue_depth(
            self.settings, workspace_scheduling_policy(self.db, workspace_id)
        ):
            raise AppError(429, "sandbox_queue_depth_exceeded", "Sandbox job queue is full")
        deadline = deadline_seconds or self.settings.sandbox_queue_deadline_seconds
        if kind == 'agent_command':
            from app.services.sandbox import _workload_class_for_argv
            if workload_class == 'default':
                workload_class = _workload_class_for_argv(payload.get('argv') or ())
            if payload.get('runtime') == 'python-node-browser':
                workload_class = 'browser'
        job = SandboxJob(
            workspace_id=workspace_id,
            owner_user_id=owner_user_id,
            chat_session_id=chat_session_id,
            kind=kind,
            workload_class=workload_class,
            request_vector=workload_request_vector(self.settings, workload_class),
            payload_json=payload or {},
            status="QUEUED",
            idempotency_key_hash=key_hash,
            queued_at=now,
            available_at=now,
            deadline_at=None if kind == "subagent" else now + timedelta(seconds=deadline),
        )
        self.db.add(job)
        if commit:
            self.db.commit()
            self.db.refresh(job)
            request_dispatch()
        else:
            self.db.flush()
        return job

    def get_job(self, job_id: str, *, workspace_id: str, owner_user_id: str) -> SandboxJob:
        job = self.db.scalar(
            select(SandboxJob).where(
                SandboxJob.id == job_id,
                SandboxJob.workspace_id == workspace_id,
                SandboxJob.owner_user_id == owner_user_id,
            )
        )
        if job is None:
            raise AppError(404, "sandbox_job_not_found", "Sandbox job was not found")
        return job

    def cancel_job(self, job: SandboxJob) -> SandboxJob:
        now = utc_now()
        if job.status in ("SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED"):
            return job
        if job.status in ("QUEUED", "STARTING", "PAUSED"):
            claimed = self.db.execute(
                update(SandboxJob)
                .where(
                    SandboxJob.id == job.id,
                    SandboxJob.status.in_(("QUEUED", "STARTING", "PAUSED")),
                )
                .values(
                    status="CANCELLED",
                    cancel_requested=True,
                    reason="cancelled_by_user",
                    finished_at=now,
                )
            )
            if claimed.rowcount == 1:
                self.db.commit()
                self.db.refresh(job)
                notify_job_change()
                return job
            self.db.rollback()
        # RUNNING (or races): mark cancel-requested; the execution terminates it.
        job.cancel_requested = True
        job.reason = "cancel_requested"
        self.db.commit()
        self.db.refresh(job)
        notify_job_change()
        return job

    def wait_job(self, job: SandboxJob, seconds: float, cancel_check: Callable[[], bool] | None = None) -> SandboxJob:
        """Wait on the server, releasing DB transactions between state checks.

        Local completion wakes immediately; the one-second fallback observes
        other processes/restarts and also drives persisted queued jobs when no
        periodic scheduler is running in this process.
        """
        deadline = time.monotonic() + max(0, seconds)
        last_schedule_at: float | None = None
        while job.status in {"QUEUED", "STARTING", "RUNNING"}:
            if cancel_check and cancel_check():
                job = self.cancel_job(job)
                if job.status not in {'QUEUED','STARTING','RUNNING'}:
                    return job
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            now_mono = time.monotonic()
            if job.status == "QUEUED" and (
                last_schedule_at is None or (now_mono - last_schedule_at >= 0.75)
            ):
                last_schedule_at = now_mono
                if not _WAKEUPS:
                    self.schedule_once()
                self.db.refresh(job)
                if job.status not in {"QUEUED", "STARTING", "RUNNING"}:
                    return job
            self.db.commit()
            with _JOB_CHANGED:
                _JOB_CHANGED.wait(timeout=min(1, remaining))
            self.db.refresh(job)
        return job

    # ── scheduling tick ────────────────────────────────────────────────

    def _recover_stale_starting_jobs(self, now) -> int:
        """Recover expired claims and crashed subagents, never a live worker."""
        abandoned = or_(
            SandboxJob.worker_lease_until <= now,
            and_(SandboxJob.worker_lease_until.is_(None), or_(
                and_(SandboxJob.status == "STARTING",
                     SandboxJob.available_at <= now - timedelta(seconds=CLAIM_WAIT_SECONDS)),
                and_(SandboxJob.status == "RUNNING",
                     SandboxJob.updated_at <= now - timedelta(seconds=WORKER_LEASE_SECONDS)),
            )),
        )
        stale_jobs = list(self.db.scalars(select(SandboxJob).where(
            or_(SandboxJob.status == "STARTING", and_(
                SandboxJob.kind == "subagent", SandboxJob.status == "RUNNING")),
            abandoned,
        )).all())
        recovered = 0
        for job in stale_jobs:
            previous_status = job.status
            claimed = self.db.execute(update(SandboxJob).where(
                SandboxJob.id == job.id, SandboxJob.status == previous_status,
                SandboxJob.claim_token == job.claim_token, abandoned,
            ).values(claim_token=None, worker_lease_until=None).execution_options(synchronize_session=False))
            if claimed.rowcount != 1:
                self.db.rollback()
                continue
            self.db.refresh(job)
            payload = job.payload_json if isinstance(job.payload_json, dict) else {}
            task_id = payload.get("task_id")
            task = self.db.get(SandboxAgentTask, task_id) if isinstance(task_id, str) else None
            mismatched_task = task is not None and not _task_matches_job(task, job)
            if mismatched_task:
                task = None
            spec = (task.spec_json or {}) if task else {}
            checkpoint = payload.get("_resume_checkpoint") or {}
            status, reason = "QUEUED", "stale_starting_recovered" if previous_status == "STARTING" else "worker_lease_expired"
            if mismatched_task:
                status, reason = "FAILED", "invalid_job"
            elif job.cancel_requested or (task and task.status == "CANCELLED"):
                status, reason = "CANCELLED", "cancelled_by_user"
            elif task and task.status not in {"QUEUED", "STARTING", "RUNNING", "PAUSED"}:
                status, reason = task.status, "task_already_finished"
            elif spec.get("pause_requested") or spec.get("voice_pause_requested") or (task and task.status == "PAUSED"):
                status, reason = "PAUSED", "pause_requested"
            elif checkpoint.get("inflight_call_id"):
                status, reason = "PARTIAL", "UncertainToolExecution"
            elif previous_status == "RUNNING" and job.attempt >= MAX_JOB_ATTEMPTS:
                status, reason = "FAILED", "max_attempts_reached"
            job.status, job.reason = status, reason
            job.available_at = now
            job.finished_at = None if status in {"QUEUED", "PAUSED"} else now
            if previous_status == "STARTING":
                job.attempt = max(0, job.attempt - 1)
            if status == "QUEUED":
                job.started_at = None
            if task is not None:
                task.status, task.status_reason, task.finished_at = status, reason, job.finished_at
                if checkpoint.get("inflight_call_id"):
                    task.deliverables_json = {**(task.deliverables_json or {}), "_checkpoint": checkpoint}
                child_id = spec.get("agent_session_id")
                if child_id:
                    from app.domain.models import ChatSession, Message
                    from app.services.chat import InterruptedStreamRecovery, _terminalize_orphaned_message
                    recovery = InterruptedStreamRecovery()
                    for message in self.db.scalars(select(Message).where(
                            Message.session_id == child_id, Message.role == "assistant",
                            Message.status.in_(("pending", "streaming")))):
                        _terminalize_orphaned_message(self.db, message, recovery)
                    if status == "PAUSED" and spec.get("takeover_requested"):
                        child = self.db.get(ChatSession, child_id)
                        if child and child.workspace_id == task.workspace_id:
                            binding = dict((child.context_capsule or {}).get("managed_agent") or {})
                            binding["controller"] = "user"
                            child.context_capsule = {**(child.context_capsule or {}), "managed_agent": binding}
                append_agent_event(self.db, task, "retry_scheduled" if status == "QUEUED" else status.lower(),
                    {"job_id": job.id, "reason": reason, "status": status.lower()})
            self.db.commit()
            recovered += 1
        return recovered

    def _sync_expired_subagent_tasks(self, now) -> int:
        """Mirror queue expiry onto the durable sub-agent task row."""
        expired_jobs = list(
            self.db.scalars(
                select(SandboxJob).where(
                    SandboxJob.kind == "subagent",
                    SandboxJob.status == "EXPIRED",
                    SandboxJob.reason == "queue_deadline",
                )
            ).all()
        )
        terminal_task_statuses = {
            "SUCCEEDED",
            "PARTIAL",
            "FAILED",
            "TIMED_OUT",
            "CANCELLED",
            "STALE",
            "INTERRUPTED",
        }
        synced = 0
        for job in expired_jobs:
            payload = job.payload_json if isinstance(job.payload_json, dict) else {}
            task_id = payload.get("task_id")
            task = self.db.get(SandboxAgentTask, task_id) if isinstance(task_id, str) else None
            if not _task_matches_job(task, job) or task.status in terminal_task_statuses:
                continue
            task.status = "TIMED_OUT"
            task.status_reason = "queue_deadline"
            task.finished_at = now
            append_agent_event(
                self.db,
                task,
                "timed_out",
                {"job_id": job.id, "reason": "queue_deadline"},
            )
            synced += 1
        if synced:
            self.db.commit()
        return synced

    def _fair_candidates(self, now, slots, *, commands_only=False):
        # Rank within each user first so one long queue cannot hide a new tenant.
        rank = func.row_number().over(partition_by=SandboxJob.owner_user_id,
            order_by=(SandboxJob.priority.desc(), SandboxJob.queued_at, SandboxJob.id))
        statement = select(SandboxJob.id, rank.label('position')).where(
            SandboxJob.status == 'QUEUED', SandboxJob.available_at <= now,
            or_(SandboxJob.kind == 'subagent', SandboxJob.deadline_at.is_(None), SandboxJob.deadline_at > now))
        if commands_only:
            statement = statement.where(SandboxJob.kind == 'agent_command')
        ready = statement.subquery()
        rows = self.db.execute(select(SandboxJob, ready.c.position).join(ready, ready.c.id == SandboxJob.id)
            .order_by(ready.c.position, SandboxJob.queued_at).limit(max(64, slots * 4))).all()
        if not rows:
            return []
        active = dict(self.db.execute(select(SandboxJob.owner_user_id, func.count()).where(
            SandboxJob.status.in_(('STARTING', 'RUNNING'))).group_by(SandboxJob.owner_user_id)).all())
        weights = {}
        for job, _ in rows:
            if job.workspace_id not in weights:
                weight = workspace_scheduling_policy(self.db, job.workspace_id).get('user_weight', 1)
                weights[job.workspace_id] = min(16, max(1, weight)) if isinstance(weight, int) else 1

        def score(row):
            job, position = row
            age = max(0, (now - job.queued_at.replace(tzinfo=now.tzinfo)).total_seconds())
            share = (active.get(job.owner_user_id, 0) + position - 1) / weights[job.workspace_id]
            return (share - job.priority - int(age / 30), job.queued_at, job.id)
        return [job for job, _ in sorted(rows, key=score)[:slots]]

    def signal_or_dispatch(self):
        if _WAKEUPS:
            request_dispatch()
        else:
            self.schedule_once()

    def schedule_once(self, *, maintain=True) -> dict[str, int]:
        if not _DISPATCH_LOCK.acquire(blocking=False):
            return {'claimed': 0}
        try:
            return self._dispatch(maintain)
        finally:
            _DISPATCH_LOCK.release()

    def _dispatch(self, maintain) -> dict[str, int]:
        """Run one scheduling round. Returns counters for observability.

        The tick only expires stale jobs, releases expired reservations, and
        CAS-claims candidates; actual execution is dispatched to a thread pool
        (each job gets its own DB session), so one long command never blocks
        the tick or other queued jobs.
        """
        counters = {"expired": 0, "started": 0, "requeued": 0, "failed": 0, "claimed": 0}
        now = utc_now()
        if maintain:
            counters['commands_reconciled'] = self.reconcile_commands()
            counters["recovered"] = self._recover_stale_starting_jobs(now)
            # 1. Expire jobs past their queue deadline.
            expired = self.db.execute(
                update(SandboxJob)
                .where(
                    SandboxJob.status == "QUEUED",
                    SandboxJob.kind != "subagent",
                    SandboxJob.deadline_at.is_not(None),
                    SandboxJob.deadline_at <= now,
                )
                .values(status="EXPIRED", reason="queue_deadline", finished_at=now)
                .execution_options(synchronize_session=False)
            )
            counters["expired"] = int(expired.rowcount or 0)
            self.db.commit()
            counters["synced_expired_tasks"] = self._sync_expired_subagent_tasks(now)
            # 2. Release expired reservations.
            released = self.db.execute(
                update(SandboxReservation)
                .where(
                    SandboxReservation.status.in_(('PENDING', 'HELD')),
                    SandboxReservation.expires_at <= now,
                    ~select(SandboxAgentCommand.id).where(SandboxAgentCommand.job_id == SandboxReservation.job_id,
                        SandboxAgentCommand.status == 'running').exists(),
                )
                .values(status="EXPIRED", released_at=now)
                .execution_options(synchronize_session=False)
            )
            if released.rowcount:
                self.db.commit()
        # 3. Claim candidate jobs with CAS.
        executor = _get_executor(self.settings.sandbox_scheduler_workers)
        with _JOB_CHANGED:
            slots = min(self.settings.sandbox_scheduler_workers,
                        getattr(executor, '_max_workers', self.settings.sandbox_scheduler_workers)) - len(_IN_FLIGHT)
            commands_only = slots == 0 and 'subagent' in _IN_FLIGHT.values() and 'nested' not in _IN_FLIGHT.values()
        if commands_only:
            executor = _NESTED_COMMAND
            slots = 1
        candidates = self._fair_candidates(now, slots, commands_only=commands_only) if slots > 0 else []
        self.db.commit()
        for job in candidates:
            token = secrets.token_hex(24)
            claimed = self.db.execute(
                update(SandboxJob)
                .where(SandboxJob.id == job.id, SandboxJob.status == "QUEUED", SandboxJob.available_at <= now,
                       or_(SandboxJob.kind == 'subagent', SandboxJob.deadline_at.is_(None), SandboxJob.deadline_at > now))
                .values(status="STARTING", attempt=SandboxJob.attempt + 1, available_at=now,
                        started_at=None, claim_token=token,
                        worker_lease_until=now + timedelta(seconds=CLAIM_WAIT_SECONDS))
                .execution_options(synchronize_session="fetch")
            )
            if claimed.rowcount != 1:
                self.db.rollback()
                continue
            self.db.commit()
            counters["claimed"] += 1
            try:
                future = executor.submit(self._run_job_isolated, job.id, token)
            except RuntimeError:
                self.db.execute(update(SandboxJob).where(SandboxJob.id == job.id,
                    SandboxJob.claim_token == token, SandboxJob.status == 'STARTING').values(
                    status='QUEUED', attempt=SandboxJob.attempt - 1, claim_token=None, worker_lease_until=None))
                self.db.commit()
                raise
            if future is not None:
                with _JOB_CHANGED:
                    _IN_FLIGHT[future] = 'nested' if commands_only else job.kind
                future.add_done_callback(_completed)
        return counters

    def reconcile_commands(self) -> int:
        from app.services.sandbox import SandboxAgentWorkspaceService
        stale_cutoff=utc_now()-timedelta(seconds=max(60,self.settings.sandbox_wall_time_seconds+30))
        # Older versions could leave a pre-dispatch command and its namespace
        # lease behind. 'created' is before the native-dispatch commit.
        for abandoned in list(self.db.scalars(select(SandboxAgentCommand).where(
            SandboxAgentCommand.status=='created',SandboxAgentCommand.updated_at<stale_cutoff))):
            abandoned.status='failed'
            abandoned.error_class='execution_not_started'
            abandoned.error_message='Worker stopped before native dispatch'
            abandoned.idempotency_key_hash=None
            self.db.execute(update(SandboxSession).where(SandboxSession.active_command_id==abandoned.id).values(
                active_command_id=None,lease_token_hash=None,lease_expires_at=None,lifecycle_state='COLD'))
            if abandoned.job_id:
                pending=self.db.get(SandboxJob,abandoned.job_id)
                if pending and pending.status in {'STARTING','RUNNING'} and not pending.cancel_requested:
                    pending.status='QUEUED';pending.started_at=None;pending.available_at=utc_now()
        self.db.commit()
        commands = list(self.db.scalars(select(SandboxAgentCommand).where(
            SandboxAgentCommand.status=='running')))
        count = 0
        for command in commands:
            try:
                SandboxAgentWorkspaceService(self.db,command.workspace_id,command.owner_user_id,
                    self.settings).reconcile_command(command)
                count += 1
            except SandboxBackendUnavailable:
                self.db.rollback()
            except Exception:
                self.db.rollback()
                logger.exception('Command reconciliation failed for %s',command.id)
        # A claim can die before creating its command. No native execution can
        # exist in that window: dispatch is after the durable command commit.
        cutoff = utc_now()-timedelta(seconds=30)
        self.db.execute(update(SandboxJob).where(
            SandboxJob.kind=='agent_command',SandboxJob.status.in_(('RUNNING','STARTING')),
            SandboxJob.available_at<cutoff,
            or_(SandboxJob.worker_lease_until.is_(None), SandboxJob.worker_lease_until <= utc_now()),
            ~select(SandboxAgentCommand.id).where(SandboxAgentCommand.job_id==SandboxJob.id).exists()
        ).values(status='QUEUED',started_at=None,available_at=utc_now(),reason='claim_recovered'))
        self.db.commit()
        # Repair legacy/leaked counters using one correlated SQL statement.
        # A separate read-then-write would race with a concurrent slot borrow.
        active=select(func.count(SandboxAgentCommand.id)).join(SandboxSession,
            SandboxSession.id==SandboxAgentCommand.sandbox_session_id).where(
            SandboxAgentCommand.status=='running',
            (SandboxAgentCommand.instance_id==SandboxInstance.id) | (
                SandboxAgentCommand.instance_id.is_(None) &
                (SandboxSession.backend_session_ref==SandboxInstance.backend_resource_ref))
        ).correlate(SandboxInstance).scalar_subquery()
        from sqlalchemy import case
        self.db.execute(update(SandboxInstance).where(
            SandboxInstance.state.in_(('READY','BUSY','SATURATED','ERROR')),
            SandboxInstance.backend_resource_ref.is_not(None) | (SandboxInstance.state=='ERROR'),
            SandboxInstance.active_executions!=active
        ).values(active_executions=active,state=case((SandboxInstance.state=='ERROR','ERROR'),
            (active>0,'BUSY'),else_='READY')))
        self.db.execute(update(SandboxReservation).where(SandboxReservation.status=='HELD',
            select(SandboxJob.id).where(SandboxJob.id==SandboxReservation.job_id,
                SandboxJob.status.in_(('SUCCEEDED','FAILED','CANCELLED','EXPIRED'))).exists()
        ).values(status='RELEASED',released_at=utc_now()))
        self.db.commit()
        return count

    def _run_job_isolated(self, job_id: str, claim_token: str) -> None:
        """Worker-thread entry: run one claimed job with its own DB session.

        Uses a fresh ``SandboxSchedulerService`` bound to the worker session so
        no ORM object is shared across threads.
        """
        from app.core.database import SessionLocal

        try:
            with SessionLocal() as db:
                run_token = secrets.token_hex(24)
                claimed = db.execute(update(SandboxJob).where(
                    SandboxJob.id == job_id, SandboxJob.status == "STARTING",
                    SandboxJob.claim_token == claim_token, SandboxJob.worker_lease_until > utc_now(),
                ).values(claim_token=run_token,
                         worker_lease_until=utc_now() + timedelta(seconds=WORKER_LEASE_SECONDS)))
                db.commit()
                if claimed.rowcount != 1:
                    return
                job = db.get(SandboxJob, job_id)
                if job is None:
                    return
                worker = SandboxSchedulerService(db, self.settings)
                worker._claim_token = run_token
                with _worker_heartbeat(job_id, run_token, self.settings):
                    try:
                        worker._run_job(job)
                    except JobOwnershipLost:
                        db.rollback()
                    except Exception as exc:  # noqa: BLE001 - bounded worker failure
                        db.rollback()
                        try:
                            worker._recover_worker_failure(job, exc)
                        except JobOwnershipLost:
                            db.rollback()
                    finally:
                        db.execute(update(SandboxJob).where(
                            SandboxJob.id == job_id, SandboxJob.claim_token == run_token,
                            SandboxJob.status.notin_(("STARTING", "RUNNING")),
                        ).values(claim_token=None, worker_lease_until=None))
                        db.commit()
        except Exception:  # noqa: BLE001 - recovery must not escape the worker
            logger.exception("sandbox scheduler worker failed for job %s", job_id)

    def _recover_worker_failure(self, job: SandboxJob, exc: Exception) -> None:
        """Close the state transition when a worker fails outside ``_run_job``.

        Admission and job dispatch happen before ``_run_job`` enters its normal
        error boundary.  A bug in either phase used to leave the CAS-claimed job
        in ``STARTING`` forever, which also left its durable sub-agent task in
        ``QUEUED``.  Retry boundedly while the job still has attempts left;
        otherwise persist a terminal failure for both the job and its task.
        """
        self._lock_owned_job(job)
        logger.exception("sandbox scheduler worker failed for job %s", job.id)
        if job.status in {"SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED"}:
            return

        now = utc_now()
        error_class = type(exc).__name__
        error_message = " ".join(str(exc).split())[:500] or "sandbox scheduler worker failed"
        retry = job.attempt < MAX_JOB_ATTEMPTS and not job.cancel_requested
        task = None
        payload = job.payload_json if isinstance(job.payload_json, dict) else {}
        task_id = payload.get("task_id")
        if isinstance(task_id, str) and task_id:
            task = self.db.get(SandboxAgentTask, task_id)
            if not _task_matches_job(task, job):
                task = None

        if retry:
            job.status = "QUEUED"
            job.reason = "worker_retry"
            job.error_class = error_class
            job.error_message = error_message
            job.available_at = now + timedelta(seconds=min(30, 5 * job.attempt))
            if task is not None and task.status not in {
                "SUCCEEDED",
                "PARTIAL",
                "FAILED",
                "TIMED_OUT",
                "CANCELLED",
                "STALE",
                "INTERRUPTED",
            }:
                task.status = "QUEUED"
                task.status_reason = "worker_retry"
                append_agent_event(
                    self.db,
                    task,
                    "retry_scheduled",
                    {
                        "job_id": job.id,
                        "attempt": job.attempt + 1,
                        "error_class": error_class,
                    },
                )
        else:
            job.status = "FAILED"
            job.reason = "sandbox_scheduler_worker_failed"
            job.error_class = error_class
            job.error_message = error_message
            job.finished_at = now
            if task is not None and task.status not in {
                "SUCCEEDED",
                "PARTIAL",
                "FAILED",
                "TIMED_OUT",
                "CANCELLED",
                "STALE",
                "INTERRUPTED",
            }:
                task.status = "FAILED"
                task.status_reason = error_class
                task.finished_at = now
                append_agent_event(
                    self.db,
                    task,
                    "failed",
                    {
                        "job_id": job.id,
                        "error_class": error_class,
                        "error_message": error_message,
                    },
                )
        self.db.commit()

    # ── execution ──────────────────────────────────────────────────────

    def _run_job(self, job: SandboxJob) -> str:
        """Attempt to run one claimed job.

        Returns the outcome key: started / requeued / failed.
        """
        if isinstance(job, SandboxJob):
            self.db.refresh(job)
        if getattr(job, "status", None) == "CANCELLED":
            return "failed"
        if job.cancel_requested:
            self._finish(job, "CANCELLED", "cancelled_by_user")
            return "failed"
        if isinstance(job, SandboxJob) and job.status != "STARTING":
            return "skipped"
        if job.attempt > MAX_JOB_ATTEMPTS:
            self._finish(job, "FAILED", "max_attempts_reached")
            return "failed"
        payload = job.payload_json if isinstance(job.payload_json, dict) else {}
        requires_container = True
        if job.kind == "subagent":
            try:
                requires_container = task_requires_sandbox_capacity(
                    payload.get("role_key"),
                    tools=payload.get("tools"),
                    execution_lane=payload.get("execution_lane"),
                )
            except (TypeError, ValueError):
                requires_container = True
        reservation = None
        if requires_container:
            # A warm sandbox in this conversation is reused by the executor;
            # it must not block its own next task at the per-user limit.
            reusable_session_id = self.db.scalar(select(SandboxSession.id).where(
                SandboxSession.owner_user_id == job.owner_user_id,
                SandboxSession.workspace_id == job.workspace_id,
                SandboxSession.chat_session_id == job.chat_session_id,
                SandboxSession.lifecycle_state == "WARM_IDLE",
                SandboxSession.active_command_id.is_(None),
            ).order_by(SandboxSession.created_at.desc()).limit(1))
            ok, reason, retry_after = evaluate_capacity(
                self.db,
                self.settings,
                job.owner_user_id,
                exclude_session_id=reusable_session_id,
                **({'request_vector': job.request_vector} if getattr(job, 'request_vector', None) else {}),
                workspace_id=job.workspace_id,
                runtime_kind=(payload.get("runtime") or "python-node") if job.kind in {"agent_command", "subagent"} else None,
            )
            if not ok:
                if reason in ("sandbox_queue_depth_exceeded", "sandbox_request_too_large"):
                    self._finish(job, "FAILED", reason)
                    return "failed"
                job.status = "QUEUED"
                job.reason = reason
                job.attempt = max(0, int(job.attempt or 0) - 1)
                job.available_at = utc_now() + timedelta(seconds=retry_after)
                self.db.commit()
                return "requeued"
            # Model/network phases consume no physical runner. Nested commands reserve their own resources.
            if job.kind != 'subagent':
                reservation = self._reserve(job)
        try:
            if isinstance(job, SandboxJob):
                self.db.refresh(job)
                if job.cancel_requested or job.status == "CANCELLED":
                    self._finish(job, "CANCELLED", "cancelled_by_user")
                    return "failed"
            self._execute_job(job)
            return "started"
        except JobOwnershipLost:
            self.db.rollback()
            return "lost_ownership"
        except AppError as exc:
            if exc.code in CAPACITY_CODES:
                job.status = "QUEUED"
                job.reason = "waiting_capacity"
                job.attempt = max(0, int(job.attempt or 0) - 1)
                job.available_at = utc_now() + timedelta(seconds=1)
                self.db.commit()
                return "requeued"
            if exc.code in RETRYABLE_CODES:
                job.status = "QUEUED"
                job.reason = "backend_unavailable"
                job.available_at = utc_now() + timedelta(seconds=min(30, 5 * job.attempt))
                self.db.commit()
                return "requeued"
            self._finish(job, "FAILED", exc.code, exc.message)
            return "failed"
        except SandboxBackendUnavailable:
            job.status = "QUEUED"
            job.reason = "backend_unavailable"
            job.available_at = utc_now() + timedelta(seconds=min(30, 5 * job.attempt))
            self.db.commit()
            return "requeued"
        except Exception as exc:  # noqa: BLE001 - bounded job failure
            logger.exception("sandbox job %s failed unexpectedly", job.id)
            self._finish(job, "FAILED", "sandbox_job_failed", " ".join(str(exc).split())[:300])
            return "failed"
        finally:
            if reservation is not None and not (job.kind == 'agent_command' and job.status == 'RUNNING'):
                self._release_reservation(reservation.id)
            notify_job_change()

    def _reserve(self, job: SandboxJob) -> SandboxReservation:
        """Record intent. Only instance binding under the row lock promotes it to HELD."""
        now = utc_now()
        reservation = SandboxReservation(
            workspace_id=job.workspace_id,
            job_id=job.id,
            instance_id="",
            resource_vector=dict(job.request_vector or {}),
            token_hash=secrets.token_hex(16),
            generation=0,
            status="PENDING",
            expires_at=now + timedelta(seconds=self.settings.sandbox_reservation_ttl_seconds),
        )
        self.db.add(reservation)
        self.db.commit()
        self.db.refresh(reservation)
        return reservation

    def _release_reservation(self, reservation_id: str) -> None:
        if not reservation_id:
            return
        try:
            self.db.execute(
                update(SandboxReservation)
                .where(
                    SandboxReservation.id == reservation_id,
                    SandboxReservation.status.in_(('PENDING', 'HELD')),
                )
                .values(status="RELEASED", released_at=utc_now())
            )
            self.db.commit()
        except Exception:  # noqa: BLE001 - release is best-effort
            self.db.rollback()
            logger.exception("failed to release sandbox reservation %s", reservation_id)

    def _execute_job(self, job: SandboxJob) -> None:
        """Dispatch a claimed job to the matching executor."""
        if job.kind == "agent_command":
            self._execute_agent_command(job)
            return
        if job.kind == "subagent":
            self._execute_subagent(job)
            return
        if job.kind == "fixed_task":
            # Fixed-task (file parsing) submissions keep their existing
            # synchronous path for now; they are not routed through the queue
            # until the executor is split from create_task. Reject queued
            # fixed_task jobs explicitly instead of silently dropping them.
            self._finish(
                job,
                "FAILED",
                "sandbox_job_kind_unsupported",
                "fixed_task jobs are not queued yet; submit via the synchronous task API",
            )
            return
        raise AppError(422, "sandbox_job_kind_unsupported", f"Unsupported job kind: {job.kind}")

    def _subagent_active_count(
        self, *, workspace_id: str | None = None, owner_user_id: str | None = None,
        chat_session_id: str | None = None, exclude_job_id: str | None = None,
    ) -> int:
        # Claims waiting in the executor must not reserve each other's quota.
        conditions = [SandboxJob.kind == "subagent", SandboxJob.status == "RUNNING"]
        if exclude_job_id is not None:
            conditions.append(SandboxJob.id != exclude_job_id)
        if workspace_id is not None:
            conditions.append(SandboxJob.workspace_id == workspace_id)
        if owner_user_id is not None:
            conditions.append(SandboxJob.owner_user_id == owner_user_id)
        if chat_session_id is not None:
            conditions.append(SandboxJob.chat_session_id == chat_session_id)
        return int(self.db.scalar(select(func.count(SandboxJob.id)).where(*conditions)) or 0)

    def _subagent_quota_exceeded(self, job: SandboxJob) -> str | None:
        """Count other executing jobs; queued jobs do not occupy a lane."""
        settings = self.settings
        if (
            settings.sandbox_subagent_max_concurrent_chat > 0
            and self._subagent_active_count(chat_session_id=job.chat_session_id, exclude_job_id=job.id) >= settings.sandbox_subagent_max_concurrent_chat
        ):
            return "subagent_chat_quota"
        if (
            settings.sandbox_subagent_max_concurrent_user > 0
            and self._subagent_active_count(owner_user_id=job.owner_user_id, exclude_job_id=job.id) >= settings.sandbox_subagent_max_concurrent_user
        ):
            return "subagent_user_quota"
        if (
            settings.sandbox_subagent_max_concurrent_workspace > 0
            and self._subagent_active_count(workspace_id=job.workspace_id, exclude_job_id=job.id) >= settings.sandbox_subagent_max_concurrent_workspace
        ):
            return "subagent_workspace_quota"
        return None

    def _execute_subagent(self, job: SandboxJob) -> None:
        """Run one claimed sub-agent job through the durable executor."""
        from app.services.sandbox_agent_executor import execute_subagent_job

        self._lock_owned_job(job)
        payload = job.payload_json or {}
        task_id = payload.get("task_id")
        if not isinstance(task_id, str) or not task_id:
            self._finish(job, "FAILED", "invalid_job", "subagent payload missing task_id")
            return
        task = self.db.get(SandboxAgentTask, task_id)
        if not _task_matches_job(task, job):
            self._finish(job, "FAILED", "invalid_job", "subagent task not found")
            return
        if getattr(self, "_claim_token", None):
            from app.domain.models import User, Workspace
            # Serialize admission across all of this user's/workspace's jobs on
            # PostgreSQL too; SQLite is already serialized by the claim write.
            self.db.execute(select(User.id).where(User.id == job.owner_user_id).with_for_update())
            self.db.execute(select(Workspace.id).where(Workspace.id == job.workspace_id).with_for_update())
        quota_reason = self._subagent_quota_exceeded(job)
        if quota_reason:
            job.status = "QUEUED"
            job.reason = quota_reason
            job.attempt = max(0, int(job.attempt or 0) - 1)
            job.available_at = utc_now() + timedelta(seconds=5)
            self.db.commit()
            return
        if isinstance(job, SandboxJob):
            claimed = self.db.execute(update(SandboxJob).where(
                SandboxJob.id == job.id, SandboxJob.status == "STARTING",
                SandboxJob.cancel_requested.is_(False),
            ).values(status="RUNNING", started_at=utc_now()))
            if claimed.rowcount != 1:
                self.db.rollback()
                return
            self.db.refresh(job)
        else:
            job.status, job.started_at = "RUNNING", utc_now()
        task.status = "RUNNING"
        task.latest_job_id = job.id
        task.started_at = utc_now()
        self.db.commit()

        def _emit(event_type: str, event_payload: dict[str, Any]) -> None:
            try:
                self._lock_owned_job(job)
                append_agent_event(self.db, task, event_type, event_payload)
                self.db.commit()
            except JobOwnershipLost:
                self.db.rollback()
                raise
            except Exception:  # noqa: BLE001 - event persistence must not kill the run
                self.db.rollback()
                logger.exception("failed to persist sub-agent event %s", event_type)

        claimed_attempt = job.attempt

        def _save_checkpoint(checkpoint: dict[str, Any]) -> None:
            self._lock_owned_job(job)
            payload = {**dict(job.payload_json or {}), "_resume_checkpoint": checkpoint}
            changed = self.db.execute(update(SandboxJob).where(
                SandboxJob.id == job.id, SandboxJob.status == "RUNNING",
                SandboxJob.attempt == claimed_attempt,
            ).values(payload_json=payload))
            if changed.rowcount != 1:
                self.db.rollback()
                raise RuntimeError("Sub-agent checkpoint lost execution ownership")
            self.db.commit()

        outcome = execute_subagent_job(
            self.settings, job, task, emit_event=_emit, save_checkpoint=_save_checkpoint
        )
        retry = outcome.status == "RETRYING" and job.attempt < MAX_JOB_ATTEMPTS
        status = "QUEUED" if retry else ("FAILED" if outcome.status == "RETRYING" else outcome.status)
        # Cancellation/revision may have arrived while the model was disconnected.
        self._lock_owned_job(job)
        self.db.refresh(job)
        self.db.refresh(task)
        if not _task_matches_job(task, job):
            self._finish(job, "CANCELLED", "superseded_job")
            return
        if job.cancel_requested or job.status == "CANCELLED" or task.status == "CANCELLED":
            retry, status = False, "CANCELLED"
        task.status = status
        task.status_reason = outcome.error_class
        if status == "PAUSED" and ((task.spec_json or {}).get("takeover_requested") or outcome.error_class == "WaitingApproval"):
            from app.services.managed_agent_session import ensure_child_session
            child = ensure_child_session(self.db, task, job)
            child.context_capsule = {**child.context_capsule, "managed_agent": {
                **child.context_capsule["managed_agent"], "controller": "user"}}
        task.deliverables_json = outcome.deliverables
        task.result_text = (outcome.summary or "")[:16_000]
        record = dict(outcome.attempt_record)
        record.update(
            {
                "status": "RETRYING" if retry else status,
                "error_class": outcome.error_class,
                "error_message": outcome.error_message,
            }
        )
        attempts = list(task.attempts_json or [])
        attempts.append(record)
        task.attempts_json = attempts
        task.finished_at = None if status in {"PAUSED", "QUEUED"} else utc_now()
        if retry:
            delay = min(30, 2 ** max(0, job.attempt - 1))
            job.status, job.reason = "QUEUED", "model_transport_retry"
            job.error_class, job.error_message = outcome.error_class, outcome.error_message
            job.finished_at = None
            job.available_at = utc_now() + timedelta(seconds=delay)
            append_agent_event(self.db, task, "retry_scheduled", {
                "attempt": job.attempt + 1, "max_attempts": MAX_JOB_ATTEMPTS,
                "delay_seconds": delay, "error_class": outcome.error_class,
                "completed_tool_calls": outcome.attempt_record.get("tool_calls", 0),
                "progress_summary": "模型连接暂时中断，将自动重试并从已完成的操作继续。",
            })
            self.db.commit()
            notify_job_change()
            return
        if outcome.status == "RETRYING":
            append_agent_event(self.db, task, status.lower(), {
                "error_class": outcome.error_class, "reason": "model_retry_exhausted" if status == "FAILED" else "cancelled_by_user",
            })
        from app.services.task_part_projection import project_task_terminal
        project_task_terminal(self.db, task)
        self.db.commit()
        try:
            from app.voice.coordinator import capture_voice_task_outcome

            capture_voice_task_outcome(self.db, task)
            self.db.commit()
        except Exception:
            self.db.rollback()
            logger.exception("failed to capture voice result for task %s", task.id)
        self._finish(job, status, outcome.error_class, outcome.error_message)

    def _execute_agent_command(self, job: SandboxJob) -> None:
        self._lock_owned_job(job)
        from app.domain.schemas.sandbox import SandboxAgentCommandRequest
        from app.services.sandbox import SandboxAgentWorkspaceService

        payload = job.payload_json or {}
        try:
            request = SandboxAgentCommandRequest.model_validate(payload)
        except Exception as exc:  # noqa: BLE001
            raise AppError(422, "invalid_job", f"Stored job payload is invalid: {exc}") from exc
        svc = SandboxAgentWorkspaceService(
            self.db,
            job.workspace_id,
            job.owner_user_id,
            self.settings,
        )
        svc._scheduled_job_id = job.id
        idempotency_key = job.idempotency_key_hash or f"job:{job.id}"
        claimed = self.db.execute(update(SandboxJob).where(
            SandboxJob.id==job.id,SandboxJob.status=='STARTING',SandboxJob.cancel_requested.is_(False)
        ).values(status='RUNNING',reason=None,started_at=utc_now()))
        if claimed.rowcount != 1:
            self.db.rollback()
            return
        self.db.commit()
        notify_job_change()
        try:
            command = svc.execute_command(request, idempotency_key=idempotency_key, job_id=job.id)
        except Exception:
            self.db.rollback()
            raise
        self.db.refresh(job)
        if command.job_id is None:
            command.job_id = job.id
        if job.cancel_requested:
            self._finish(job, "CANCELLED", "cancelled_by_user")
        elif command.status == "completed":
            self._finish(job, "SUCCEEDED", None)
        elif command.status == "failed":
            self._finish(
                job,
                "FAILED",
                command.error_class or "sandbox_command_failed",
                command.error_message,
            )
        else:
            # Synchronous executor should always reach a terminal command state;
            # treat anything else as still-active (polled by later ticks).
            job.status = "RUNNING"
            job.reason = None
        self.db.commit()

    def _finish(
        self,
        job: SandboxJob,
        status: str,
        error_class: str | None,
        error_message: str | None = None,
    ) -> None:
        self._lock_owned_job(job)
        job.status = status
        job.reason = error_class
        job.error_class = error_class
        job.error_message = error_message
        if job.started_at is None:
            job.started_at = utc_now()
        job.finished_at = utc_now()
        if job.kind == "subagent" and status in {"FAILED", "CANCELLED"}:
            task_id = (job.payload_json or {}).get("task_id")
            task = self.db.get(SandboxAgentTask, task_id) if task_id else None
            if _task_matches_job(task, job) and task.status in {"QUEUED", "STARTING", "RUNNING", "PAUSED"}:
                task.status, task.status_reason = status, error_class
                task.finished_at = job.finished_at
                append_agent_event(self.db, task, status.lower(), {
                    "job_id": job.id, "reason": error_class,
                })
        self.db.commit()


def run_scheduler_tick() -> dict[str, int]:
    """Entry point for the periodic scheduler loop (see scheduler.py)."""
    from app.core.database import SessionLocal

    global _LAST_SWEEP
    settings = get_settings_cached()
    # A completion burst only refills free workers. Reconciliation runs at the periodic cadence.
    now = time.monotonic()
    maintain = now - _LAST_SWEEP >= min(5, settings.sandbox_scheduler_interval_seconds)
    with SessionLocal() as db:
        result = SandboxSchedulerService(db, settings).schedule_once(maintain=maintain)
        if 'commands_reconciled' in result:
            _LAST_SWEEP = now
        return result


def get_settings_cached():
    from app.core.config import get_settings

    return get_settings()
