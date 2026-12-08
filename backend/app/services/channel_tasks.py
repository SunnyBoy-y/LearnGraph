"""Persistence boundary for channel-owned work. No network or model calls here.

Queue rows, receipt rows, task changes and output intents commit together. Consumers
must use the detached DurableJob they actually claimed, not a later database lookup.
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from datetime import timedelta
from collections.abc import Iterable
from uuid import uuid4

from sqlalchemy import exists, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.errors import AppError
from app.domain.channel_task_models import ChannelTask, ChannelTaskReceipt
from app.domain.models import DurableJob, utc_now
from app.services.durable_queue import DurableQueue

RUN = "channel_task.run"
DELIVER = "channel_task.deliver"
ACTIVE = ("queued", "running", "watching", "blocked")


@dataclass(frozen=True)
class ChannelTaskScope:
    workspace_id: str
    owner_id: str
    channel: str
    binding_id: str
    conversation_id: str
    session_id: str
    project_id: str | None = None
    destination: dict = field(default_factory=dict)


_SCOPE_KEYS = ("workspace_id", "owner_id", "channel", "binding_id", "conversation_id", "session_id", "project_id")


def scope_for_task(task: ChannelTask) -> ChannelTaskScope:
    return ChannelTaskScope(**{name: getattr(task, name) for name in _SCOPE_KEYS}, destination=dict(task.destination or {}))


def _invalid(message: str):
    raise AppError(422, "channel_task_invalid", message)


def _conflict():
    raise AppError(409, "channel_task_conflict", "任务已更新或正在回传，请刷新后再操作。")


def _identity(scope: ChannelTaskScope):
    return [getattr(ChannelTask, key) == getattr(scope, key) for key in _SCOPE_KEYS]


def _clean_goal(goal: str):
    if not isinstance(goal, str) or not goal.strip() or len(goal) > 16000:
        _invalid("任务目标不能为空，且不能超过 16000 字。")
    return goal.strip()


def _resources(values: Iterable[str]):
    if isinstance(values, (str, bytes)) or not isinstance(values, (list, tuple)):
        _invalid("资料范围必须为文件 ID 列表。")
    result = list(dict.fromkeys(values)) if all(isinstance(v, str) for v in values) else None
    if result is None or len(result) > 40 or any(not v or len(v) > 256 for v in result):
        _invalid("资料范围无效，单个任务最多 40 项。")
    return result


def _digest(value: str):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _receipt_key(scope: ChannelTaskScope, event_id: str):
    if not isinstance(event_id, str) or not event_id.strip() or len(event_id) > 512:
        _invalid("缺少有效的消息标识。")
    return _digest(json.dumps([scope.workspace_id, scope.owner_id, scope.channel, scope.binding_id,
                               scope.conversation_id, event_id], ensure_ascii=False, separators=(",", ":")))


def _replay(db: Session, scope: ChannelTaskScope, key: str):
    target = db.scalar(select(ChannelTaskReceipt.task_id).where(ChannelTaskReceipt.key == key))
    return None if target is None else get_task(db, scope, target)


def get_task(db: Session, scope: ChannelTaskScope, task_id: str) -> ChannelTask:
    task = db.scalar(select(ChannelTask).where(ChannelTask.id == task_id, *_identity(scope))
                     .execution_options(populate_existing=True))
    if task is None:
        raise AppError(404, "channel_task_not_found", "没有找到此会话的任务。")
    return task


def list_tasks(db: Session, scope: ChannelTaskScope, *, limit: int = 100, active_only: bool = False):
    stmt = select(ChannelTask).where(*_identity(scope))
    if active_only:
        stmt = stmt.where((ChannelTask.status.in_(ACTIVE)) | (ChannelTask.delivery_status == "pending"))
    return list(db.scalars(stmt.order_by(ChannelTask.updated_at.desc(), ChannelTask.id.desc())
                           .limit(max(1, min(100, limit))).execution_options(populate_existing=True)))


def _enqueue(db: Session, kind: str, task: ChannelTask, *, version: int, cycle: int, delay: int = 0):
    DurableQueue(db, max_attempts=get_settings().durable_queue_max_attempts).enqueue(workspace_id=task.workspace_id, kind=kind,
        payload={"task_id": task.id, "version": version, "cycle": cycle},
        dedupe_key=f"{kind}:{task.id}:{version}:{cycle}", available_at=utc_now() + timedelta(seconds=delay), commit=False)


def create_task(db: Session, scope: ChannelTaskScope, *, event_id: str, goal: str,
                resources=(), budget: dict | None = None, watch_interval_seconds: int | None = None):
    key = _receipt_key(scope, event_id)
    if (existing := _replay(db, scope, key)) is not None:
        return existing, False
    if scope.channel not in {"feishu", "wechat"} or not all(getattr(scope, key) for key in _SCOPE_KEYS[:-1]):
        _invalid("渠道任务缺少原会话身份。")
    if watch_interval_seconds is not None and (type(watch_interval_seconds) is not int or not 60 <= watch_interval_seconds <= 31 * 86400):
        _invalid("检查间隔必须介于一分钟和 31 天之间。")
    if budget is not None and (not isinstance(budget, dict) or len(json.dumps(budget)) > 4000):
        _invalid("任务预算无效。")
    if not isinstance(scope.destination, dict) or any(
        key not in {"inbound_id", "connection", "receive_id", "receive_id_type", "thread_id", "reply_message_id"}
        or not isinstance(value, str) or len(value) > 512 for key, value in scope.destination.items()
    ):
        _invalid("原消息地址无效。")
    task = ChannelTask(id=str(uuid4()), **{key: getattr(scope, key) for key in _SCOPE_KEYS},
                       destination=dict(scope.destination), version=1, cycle=1, status="queued",
                       goal=_clean_goal(goal), resources=_resources(resources), budget=dict(budget or {}),
                       watch_interval_seconds=watch_interval_seconds)
    try:
        db.add(task)
        db.flush()
        db.add(ChannelTaskReceipt(key=key, task_id=task.id))
        db.flush()
        _enqueue(db, RUN, task, version=1, cycle=1)
        db.commit()
    except IntegrityError:
        db.rollback()
        if (existing := _replay(db, scope, key)) is not None:
            return existing, False
        raise
    return get_task(db, scope, task.id), True


def _mutate(db, scope, task_id, *, event_id, expected_version, goal=None, resources=None, cancel=False):
    key = _receipt_key(scope, event_id)
    if (existing := _replay(db, scope, key)) is not None:
        return existing, False
    task = get_task(db, scope, task_id)
    version = expected_version if expected_version is not None else task.version
    changes = dict(version=version + 1, cycle=1, status="cancelled" if cancel else "queued", checkpoint={},
                   result="", artifacts=[], delivery_status="none", delivery_token=None, observation_hash=None)
    if not cancel:
        changes["goal"] = _clean_goal(goal)
        if resources is not None:
            changes["resources"] = _resources(resources)
    try:
        db.add(ChannelTaskReceipt(key=key, task_id=task.id))
        db.flush()
        changed = db.execute(update(ChannelTask).where(
            ChannelTask.id == task.id, *_identity(scope), ChannelTask.version == version,
            ChannelTask.delivery_status != "sending",
            (ChannelTask.status.in_(ACTIVE)) | (ChannelTask.delivery_status == "pending"),
        ).values(**changes).execution_options(synchronize_session=False))
        if changed.rowcount != 1:
            db.rollback()
            _conflict()
        # Prune long-delayed wakes immediately. Already leased work is fenced by version.
        db.execute(update(DurableJob).where(
            DurableJob.workspace_id == scope.workspace_id, DurableJob.status == "queued",
            DurableJob.dedupe_key.in_([f"{kind}:{task_id}:{version}:{task.cycle}" for kind in (RUN, DELIVER)]),
        ).values(status="cancelled", completed_at=utc_now()).execution_options(synchronize_session=False))
        if not cancel:
            _enqueue(db, RUN, task, version=version + 1, cycle=1)
        db.commit()
    except IntegrityError:
        db.rollback()
        if (existing := _replay(db, scope, key)) is not None:
            return existing, False
        raise
    return get_task(db, scope, task_id), True


def revise_task(db, scope, task_id, *, event_id, goal, resources=None, expected_version=None):
    return _mutate(db, scope, task_id, event_id=event_id, goal=goal, resources=resources, expected_version=expected_version)


def cancel_task(db, scope, task_id, *, event_id, expected_version=None):
    return _mutate(db, scope, task_id, event_id=event_id, cancel=True, expected_version=expected_version)


def _guards(job: DurableJob, kind: str):
    p = job.payload or {}
    return (
        ChannelTask.id == p.get("task_id"), ChannelTask.version == p.get("version"),
        ChannelTask.cycle == p.get("cycle"), ChannelTask.workspace_id == job.workspace_id,
        exists(select(DurableJob.id).where(
            DurableJob.id == job.id, DurableJob.kind == kind, DurableJob.status == "leased",
            DurableJob.workspace_id == job.workspace_id, DurableJob.lease_owner == job.lease_owner,
            DurableJob.lease_token == job.lease_token, DurableJob.lease_token.is_not(None),
            DurableJob.lease_expires_at > utc_now(),
        )),
    )


def _cas(db, job, kind, conditions, **changes):
    changed = db.execute(update(ChannelTask).where(*_guards(job, kind), *conditions)
                         .values(**changes).execution_options(synchronize_session=False))
    if changed.rowcount != 1:
        db.rollback()
        return None
    return db.get(ChannelTask, job.payload["task_id"], populate_existing=True)


def claim_run(db: Session, job: DurableJob) -> ChannelTask | None:
    task = _cas(db, job, RUN, [ChannelTask.status.in_(("queued", "running", "watching"))], status="running")
    if task is not None:
        db.commit()
    return task


def save_checkpoint(db, job, checkpoint: dict) -> bool:
    if not isinstance(checkpoint, dict):
        raise ValueError("checkpoint must be an object")
    task = _cas(db, job, RUN, [ChannelTask.status == "running"], checkpoint=dict(checkpoint))
    if task is None:
        return False
    db.commit()
    return True


def _next_cycle(db, task, *, delivery_status):
    task.status = "watching"
    task.cycle += 1
    task.checkpoint = {}
    task.delivery_status = delivery_status
    task.delivery_token = None
    _enqueue(db, RUN, task, version=task.version, cycle=task.cycle, delay=task.watch_interval_seconds)


def finish_run(db, job, *, result: str, artifacts: list | None = None, change_key: str | None = None,
               meaningful: bool = True, notify_initial: bool = False) -> bool:
    # First claim the writing transaction. Revision/cancellation cannot interleave
    # result persistence, scheduling of the next cycle, and its delivery intent.
    task = _cas(db, job, RUN, [ChannelTask.status == "running"], status="completed",
                result=result, artifacts=list(artifacts or []))
    if task is None:
        return False
    notify = True
    if task.watch_interval_seconds:
        if change_key is None:
            db.rollback()
            raise ValueError("watch requires a stable source observation key")
        observation = _digest(change_key)
        prior = task.observation_hash
        notify = meaningful and (notify_initial if prior is None else observation != prior)
        task.observation_hash = observation
    if notify:
        task.delivery_status = "pending"
        _enqueue(db, DELIVER, task, version=task.version, cycle=task.cycle)
    else:
        _next_cycle(db, task, delivery_status="unchanged")
    db.commit()
    return True


def fail_run(db, job, *, reason: str) -> bool:
    task = _cas(db, job, RUN, [ChannelTask.status == "running"], status="blocked", result=reason,
                artifacts=[], delivery_status="pending")
    if task is None:
        return False
    _enqueue(db, DELIVER, task, version=task.version, cycle=task.cycle)
    db.commit()
    return True


def begin_delivery(db, job) -> ChannelTask | None:
    task = _cas(db, job, DELIVER, [ChannelTask.delivery_status == "pending",
                ChannelTask.status.in_(("completed", "blocked"))],
                delivery_status="sending", delivery_token=job.lease_token)
    if task is not None:
        db.commit()
        return task
    # Previous process died between intent and receipt. Do not risk a duplicate
    # provider side effect. A human can inspect the result in LearnGraph.
    lost = _cas(db, job, DELIVER, [ChannelTask.delivery_status == "sending",
                ChannelTask.delivery_token != job.lease_token], delivery_status="unknown",
                status="blocked", delivery_token=None)
    if lost is not None:
        db.commit()
    return None


def end_delivery(db, job, *, delivered: bool) -> bool:
    task = _cas(db, job, DELIVER, [ChannelTask.delivery_status == "sending",
                ChannelTask.delivery_token == job.lease_token], delivery_status="delivered" if delivered else "unknown",
                delivery_token=None)
    if task is None:
        return False
    if not delivered:
        task.status = "blocked"
    elif task.watch_interval_seconds and task.status != "blocked":
        _next_cycle(db, task, delivery_status="delivered")
    db.commit()
    return True



def find_event_task(db: Session, scope: ChannelTaskScope, event_id: str) -> ChannelTask | None:
    return _replay(db, scope, _receipt_key(scope, event_id))


def run_is_current(db: Session, job: DurableJob) -> bool:
    return db.scalar(select(ChannelTask.id).where(*_guards(job, RUN), ChannelTask.status == "running")) is not None


def recover_exhausted_job(db: Session, job_id: str) -> None:
    """In the queue exhaustion transaction: don't strand a crashed final attempt.

    This is not a new external send after an ambiguous outcome. Only previously
    uncompleted computation gets one safe blocker notification; abandoned sends
    are marked uncertain for the owner to inspect in LearnGraph.
    """
    job = db.get(DurableJob, job_id, populate_existing=True)
    if job is None or job.status != "failed" or job.kind not in {RUN, DELIVER}:
        return
    payload = job.payload or {}
    where = (ChannelTask.id == payload.get("task_id"), ChannelTask.workspace_id == job.workspace_id,
             ChannelTask.version == payload.get("version"), ChannelTask.cycle == payload.get("cycle"))
    if job.kind == DELIVER:
        db.execute(update(ChannelTask).where(*where, ChannelTask.delivery_status.in_(("pending", "sending")))
                   .values(status="blocked", delivery_status="unknown", delivery_token=None)
                   .execution_options(synchronize_session=False))
        return
    changed = db.execute(update(ChannelTask).where(*where, ChannelTask.status.in_(("queued", "running", "watching")))
                         .values(status="blocked", result="后台任务多次中断，已保留进度。可以调整任务后重试。",
                                 artifacts=[], delivery_status="pending").execution_options(synchronize_session=False))
    if changed.rowcount == 1:
        task = db.get(ChannelTask, payload["task_id"], populate_existing=True)
        _enqueue(db, DELIVER, task, version=task.version, cycle=task.cycle)
