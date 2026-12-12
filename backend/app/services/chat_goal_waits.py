"""Read-only observation of background handles from authoritative tool records."""
from __future__ import annotations

from datetime import timezone

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.domain.models import MessagePartRecord, MessageVersion, SandboxAgentTask, SandboxJob, utc_now

_JOB_TOOLS = {"sandbox_exec", "sandbox_get_job", "sandbox_bash"}
_SUBAGENT_TOOLS = {"sandbox_subagent_status", "sandbox_subagent_wait", "sandbox_subagent_retry"}
_TERMINAL = {"SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED", "PARTIAL"}


def _scoped_job(db: Session, goal, job_id: str) -> SandboxJob | None:
    return db.scalar(select(SandboxJob).where(
        SandboxJob.id == job_id, SandboxJob.workspace_id == goal.workspace_id,
        SandboxJob.owner_user_id == goal.actor_id, SandboxJob.chat_session_id == goal.session_id,
    ).execution_options(populate_existing=True))


def collect_wait_handles(db: Session, goal, message) -> list[dict]:
    """Never infer a handle from prose, stdout, a URL, or unrelated session jobs."""
    if message.workspace_id != goal.workspace_id or message.session_id != goal.session_id:
        return []
    parts = db.scalars(select(MessagePartRecord).join(
        MessageVersion, MessageVersion.id == MessagePartRecord.message_version_id,
    ).where(
        MessageVersion.message_id == message.id, MessageVersion.version == message.version,
        MessageVersion.workspace_id == goal.workspace_id, MessagePartRecord.workspace_id == goal.workspace_id,
        MessagePartRecord.part_type == "tool_call", MessagePartRecord.status == "completed",
    ).order_by(MessagePartRecord.ordinal))
    handles: dict[str, dict] = {}
    for part in parts:
        data = part.data if isinstance(part.data, dict) else {}
        output = data.get("output")
        if not isinstance(output, dict) or output.get("sandbox") is not True or output.get("status") != "completed":
            continue
        summary = output.get("summary")
        if not isinstance(summary, dict) or not isinstance(summary.get("data"), dict):
            continue
        details = summary["data"]
        handle = None
        if data.get("tool_name") in _JOB_TOOLS and summary.get("type") == "sandbox_status":
            job_id = details.get("job_id")
            if isinstance(job_id, str) and _scoped_job(db, goal, job_id) is not None:
                handle = {"job_id": job_id}
        elif data.get("tool_name") in _SUBAGENT_TOOLS and summary.get("type") == "subagent_task":
            task_id = details.get("task_id")
            if not isinstance(task_id, str):
                continue
            task = db.scalar(select(SandboxAgentTask).where(
                SandboxAgentTask.task_id == task_id, SandboxAgentTask.workspace_id == goal.workspace_id,
                SandboxAgentTask.owner_user_id == goal.actor_id, SandboxAgentTask.chat_session_id == goal.session_id,
            ).execution_options(populate_existing=True))
            if task is not None and task.latest_job_id and _scoped_job(db, goal, task.latest_job_id) is not None:
                handle = {"job_id": task.latest_job_id, "subagent_id": task.task_id}
        if handle is not None:
            handles[handle["job_id"]] = handle
    return list(handles.values())


def observe_wait_handles(db: Session, goal, handles: list[dict]) -> list[dict]:
    """Only the job owner may observe; stale worker state remains unconfirmed."""
    observed = []
    for handle in handles:
        if not isinstance(handle, dict) or not isinstance(handle.get("job_id"), str):
            raise ValueError("Invalid persisted goal wait handle")
        job = _scoped_job(db, goal, handle["job_id"])
        status = job.status if job is not None else "MISSING"
        if status in _TERMINAL or job is None:
            observation = "terminal"
        elif status == "PAUSED":
            observation = "blocked"
        elif status == "QUEUED":
            observation = "active"
        elif status in {"STARTING", "RUNNING"}:
            lease = job.worker_lease_until
            lease = lease.replace(tzinfo=timezone.utc) if lease is not None and lease.tzinfo is None else lease
            observation = "active" if job.claim_token and lease is not None and lease > utc_now() else "unconfirmed"
        else:
            observation = "unconfirmed"
        observed.append({**handle, "status": status, "observation": observation})
    return observed
