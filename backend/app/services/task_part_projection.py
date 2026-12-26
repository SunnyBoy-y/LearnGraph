"""Project durable child task terminal states into their message snapshots."""
from __future__ import annotations

from sqlalchemy import select, or_, func

from app.domain.models import Message, MessagePartRecord, MessageVersion, SandboxAgentTask, MessageStreamEvent

TERMINAL_PHASES = {"SUCCEEDED": "completed", "COMPLETED": "completed", "FAILED": "failed",
                   "PARTIAL": "partial", "CANCELLED": "cancelled", "TIMED_OUT": "timed_out"}
PHASE_LABELS = {"completed": "子代理任务已完成", "partial": "子代理任务部分完成", "failed": "子代理任务失败",
                "cancelled": "子代理任务已取消", "timed_out": "子代理任务超时"}


def hydrate_task_parts(db, workspace_id, snapshots):
    """Read-only reconciliation also repairs old snapshots and finish races."""
    ids = {p.get("data", {}).get("task_id") for p in snapshots
           if p.get("type") == "subagent_task" and isinstance(p.get("data"), dict)} - {None}
    if not ids:
        return snapshots
    tasks = list(db.scalars(select(SandboxAgentTask).where(SandboxAgentTask.workspace_id == workspace_id,
                          or_(SandboxAgentTask.id.in_(ids), SandboxAgentTask.task_id.in_(ids)))
                           .execution_options(populate_existing=True)))
    by_id = {key: task for task in tasks for key in (task.id, task.task_id)}
    result = []
    for part in snapshots:
        task = by_id.get((part.get("data") or {}).get("task_id")) if part.get("type") == "subagent_task" else None
        phase = TERMINAL_PHASES.get(str(task.status).upper()) if task else None
        if phase:
            part = {**part, "status": "failed" if phase == "failed" else "completed",
                    "content": PHASE_LABELS[phase],
                    "data": {**part.get("data", {}), "phase": phase, "status": phase,
                             "status_reason": task.status_reason, "message_zh": PHASE_LABELS[phase]}}
        result.append(part)
    return result


def project_task_terminal(db, task):
    phase = TERMINAL_PHASES.get(str(task.status).upper())
    if phase is None or not getattr(task, "parent_message_id", None):
        return
    message = db.scalar(select(Message).where(Message.id == task.parent_message_id,
                                              Message.workspace_id == task.workspace_id)
                        .with_for_update().execution_options(populate_existing=True))
    if message is None:
        return
    parts = list(db.scalars(select(MessagePartRecord).join(
        MessageVersion, MessageVersion.id == MessagePartRecord.message_version_id).where(
            MessagePartRecord.workspace_id == task.workspace_id,
            MessageVersion.message_id == message.id,
            MessagePartRecord.part_type == "subagent_task")))
    changed = {}
    for part in parts:
        data = part.data if isinstance(part.data, dict) else {}
        if data.get("task_id") not in {task.id, task.task_id}:
            continue
        new_data = {**data, "phase": phase, "status": phase, "status_reason": task.status_reason,
                    "message_zh": PHASE_LABELS[phase]}
        status = "failed" if phase == "failed" else "completed"
        if data == new_data and part.status == status:
            continue
        part.data = new_data
        part.status = status
        part.content = part.data["message_zh"]
        changed[part.id] = part
        version = db.get(MessageVersion, part.message_version_id, populate_existing=True)
        # While the parent is streaming its coordinator owns sequence numbers
        # and includes reconciled task state in the completion snapshot. Once
        # terminal, this transaction owns the parent row and can append an
        # idempotent replay event without racing its buffered event sequence.
        if version is not None and version.status in {"completed", "failed", "cancelled", "interrupted"}:
            sequence = (db.scalar(select(func.max(MessageStreamEvent.sequence)).where(
                MessageStreamEvent.workspace_id == task.workspace_id,
                MessageStreamEvent.message_version_id == version.id)) or 0) + 1
            db.add(MessageStreamEvent(workspace_id=task.workspace_id, session_id=message.session_id,
                message_id=message.id, message_version_id=version.id, part_id=part.id,
                sequence=sequence, event_type="part.replaced", payload={"part": {
                    "id": part.id, "type": part.part_type, "status": part.status,
                    "content": part.content, "sequence": part.ordinal, "data": part.data}}))
    if changed and isinstance(message.parts, list):
        message.parts = [{**item, "status": changed[item.get("id")].status,
                          "content": changed[item.get("id")].content,
                          "data": changed[item.get("id")].data}
                         if isinstance(item, dict) and item.get("id") in changed else item
                         for item in message.parts]
