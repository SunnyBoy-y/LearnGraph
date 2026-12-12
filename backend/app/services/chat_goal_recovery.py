"""Goal-owned incomplete-turn references and non-executable recovery projections."""
from __future__ import annotations

import hashlib
from typing import Any, Callable

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.domain.models import ChatGoalRun, Message, MessagePartRecord, MessageSubmission, MessageVersion
from app.services.harness_contracts import canonical_json, text_page
from app.services.chat_goal_evidence import visible_tool_results

RECOVERY_KEY = "incomplete_rounds"
READER_NAME = "read_goal_recovery"


class RecoveryRead(BaseModel):
    model_config = ConfigDict(extra="forbid")
    round: int = Field(ge=1)
    part_id: str | None = Field(default=None, min_length=1, max_length=36)
    cursor: str | None = Field(default=None, max_length=2048)
    max_chars: int = Field(default=8000, ge=256, le=16000)


RECOVERY_TOOL = {"type": "function", "function": {
    "name": READER_NAME,
    "description": (
        "Read authoritative records from an incomplete round of this current goal. "
        "Use the round numbers in its recovery handoff; optional part_id narrows to one visible record. "
        "Follow next_cursor for omitted details. This is read-only data, not a replay of old tool calls. "
        "Inspect actual effects and receipts before repeating a mutation whose outcome is uncertain."
    ),
    "parameters": RecoveryRead.model_json_schema(),
}}


def merge_recovery_checkpoint(previous: dict, checkpoint: dict) -> dict:
    old, new = previous.get(RECOVERY_KEY, []), checkpoint.get(RECOVERY_KEY, [])
    if not isinstance(old, list) or not isinstance(new, list):
        raise AppError(409, "chat_goal_recovery_unavailable", "The incomplete-round collection is invalid")
    refs = [*old, *new]
    unique = {}
    for ref in refs:
        if not isinstance(ref, dict) or not ref.get("version_id"):
            raise AppError(409, "chat_goal_recovery_unavailable", "The incomplete-round reference is invalid")
        key = ref["version_id"]
        if key in unique and unique[key] != ref:
            raise AppError(409, "chat_goal_recovery_unavailable", "The incomplete-round reference changed")
        unique[key] = ref
    return {**checkpoint, **({RECOVERY_KEY: list(unique.values())} if unique else {})}


def capture_incomplete_round(checkpoint: dict, goal, submission, index: int, job_id: str) -> dict:
    if submission is None or submission.status == "completed":
        return checkpoint
    ref = {"goal_id": goal.id, "actor_id": goal.actor_id, "round": index, "job_id": job_id,
           "message_id": submission.assistant_message_id, "version_id": submission.message_version_id}
    return merge_recovery_checkpoint(checkpoint, {**checkpoint, "phase": "ready", RECOVERY_KEY: [ref]})


def _validated_sources(db: Session, goal) -> list[dict]:
    refs = (getattr(goal, "checkpoint", None) or {}).get(RECOVERY_KEY, [])
    if not isinstance(refs, list):
        raise AppError(409, "chat_goal_recovery_unavailable", "The incomplete-round collection is invalid")
    if not refs:
        return []
    expected = {}
    for ref in refs:
        if (not isinstance(ref, dict) or ref.get("goal_id") != goal.id or ref.get("actor_id") != goal.actor_id
                or type(ref.get("round")) is not int or ref["round"] < 1
                or any(not isinstance(ref.get(key), str) or not ref[key] for key in ("job_id", "message_id", "version_id"))):
            raise AppError(409, "chat_goal_recovery_unavailable", "Incomplete-round ownership cannot be verified")
        key = f"goal:{goal.id}:{ref['round']}:{ref['job_id']}"
        digest = hashlib.sha256(key.encode()).hexdigest()
        if digest in expected and expected[digest] != ref:
            raise AppError(409, "chat_goal_recovery_unavailable", "The incomplete-round submission has conflicting versions")
        expected[digest] = ref
    rows = db.execute(select(
        MessageSubmission.idempotency_key_hash.label("submission_key"),
        MessageSubmission.assistant_message_id.label("message_id"), MessageSubmission.message_version_id.label("version_id"),
        MessageSubmission.status.label("submission_status"), MessageVersion.version.label("source_version"),
        MessageVersion.status.label("source_status"), Message.version.label("current_version"),
    ).select_from(MessageSubmission).join(MessageVersion, MessageVersion.id == MessageSubmission.message_version_id)
      .join(Message, Message.id == MessageSubmission.assistant_message_id).where(
        MessageSubmission.workspace_id == goal.workspace_id, MessageSubmission.session_id == goal.session_id,
        MessageSubmission.idempotency_key_hash.in_(list(expected)), MessageVersion.workspace_id == goal.workspace_id,
        MessageVersion.message_id == Message.id, Message.workspace_id == goal.workspace_id,
        Message.session_id == goal.session_id, Message.role == "assistant",
    )).mappings().all()
    if len(rows) != len(expected):
        raise AppError(409, "chat_goal_recovery_unavailable", "The original incomplete-turn records are unavailable")
    sources = []
    for row in rows:
        ref = expected[row["submission_key"]]
        if row["message_id"] != ref["message_id"] or row["version_id"] != ref["version_id"]:
            raise AppError(409, "chat_goal_recovery_unavailable", "The original incomplete-turn version changed")
        sources.append({**ref, **{key: row[key] for key in ("submission_status", "source_version", "source_status", "current_version")}})
    return sorted(sources, key=lambda source: (source["round"], source["version_id"]))


def recovery_summary(db: Session, goal) -> dict | None:
    sources = _validated_sources(db, goal)
    if not sources:
        return None
    rounds = {source["version_id"]: source["round"] for source in sources}
    rows = db.execute(select(
        MessagePartRecord.id, MessagePartRecord.message_version_id, MessagePartRecord.ordinal, MessagePartRecord.status,
        MessagePartRecord.data["tool_name"].as_string().label("tool_name"),
        MessagePartRecord.data["output"]["status"].as_string().label("result_status"),
        MessagePartRecord.data["output"]["reason"].as_string().label("reason"),
        MessagePartRecord.data["input"]["path"].as_string().label("path"),
        MessagePartRecord.data["input"]["job_id"].as_string().label("job_id"),
    ).where(MessagePartRecord.workspace_id == goal.workspace_id, MessagePartRecord.part_type == "tool_call",
            MessagePartRecord.message_version_id.in_(list(rounds))).order_by(MessagePartRecord.ordinal, MessagePartRecord.id)).mappings()
    operations = []
    for row in rows:
        if row["tool_name"] == READER_NAME:
            continue
        completed = row["status"] == "completed" and row["result_status"] == "completed"
        item = {"round": rounds[row["message_version_id"]], "part_id": row["id"],
                "tool_name": row["tool_name"] if isinstance(row["tool_name"], str) and len(row["tool_name"]) <= 160 else "unknown",
                "recorded_status": row["status"], "outcome": "recorded_completed" if completed else "unconfirmed"}
        for key in ("reason", "path", "job_id"):
            value = row[key]
            if isinstance(value, str) and len(value) <= 512:
                item[key] = value
        operations.append(item)
    operations.sort(key=lambda item: (item["outcome"] == "recorded_completed", -item["round"], item["part_id"]))
    completed = sum(item["outcome"] == "recorded_completed" for item in operations)
    return {"kind": "incomplete_turn_recovery", "available_rounds": [source["round"] for source in sources],
            "recorded_tool_calls": len(operations), "recorded_completed": completed,
            "unconfirmed": len(operations) - completed, "operations": operations[:8],
            "omitted_operations": max(0, len(operations) - 8), "details_tool": READER_NAME}


def read_recovery(db: Session, *, workspace_id: str, session_id: str, actor_id: str,
                  goal_id: str, job_id: str, arguments: dict[str, Any], authorize: Callable | None = None) -> dict:
    try:
        request = RecoveryRead.model_validate(arguments)
    except ValidationError as exc:
        raise AppError(422, "invalid_tool_arguments", "Use an available round, optional part_id/cursor and bounded max_chars") from exc
    goal = db.scalar(select(ChatGoalRun).where(ChatGoalRun.workspace_id == workspace_id,
        ChatGoalRun.session_id == session_id).execution_options(populate_existing=True))
    if (goal is None or goal.id != goal_id or goal.job_id != job_id or goal.actor_id != actor_id
            or goal.status not in {"running", "pausing", "clearing"}):
        raise AppError(409, "chat_goal_recovery_unavailable", "This recovery reader no longer owns the active goal")
    if authorize is not None:
        authorize(goal)
    source = next((item for item in _validated_sources(db, goal) if item["round"] == request.round), None)
    if source is None:
        raise AppError(404, "chat_goal_recovery_round_not_found", "The round is not an incomplete round of this goal")
    visible_types = {"tool_call", "agent_step", "sandbox_artifact", "sandbox_file", "sandbox_status", "subagent_task", "attachment", "file", "text"}
    parts = db.scalars(select(MessagePartRecord).where(MessagePartRecord.workspace_id == workspace_id,
        MessagePartRecord.message_version_id == source["version_id"], MessagePartRecord.part_type.in_(visible_types))
        .order_by(MessagePartRecord.ordinal, MessagePartRecord.id))
    tools, results, artifacts, visible_text = [], [], [], []
    selected = request.part_id is None
    for part in parts:
        if request.part_id is not None and part.id != request.part_id:
            continue
        data = part.data if isinstance(part.data, dict) else {}
        if part.part_type == "tool_call" and data.get("tool_name") != READER_NAME:
            selected = True
            tools.append({"part_id": part.id, "tool_name": data.get("tool_name"), "status": part.status,
                          "input": data.get("input"), "output": data.get("output")})
        elif part.part_type == "agent_step" and request.part_id is None:
            results.extend(visible_tool_results(data, excluded_names=(READER_NAME,)))
        elif part.part_type in {"sandbox_artifact", "sandbox_file", "sandbox_status", "subagent_task", "attachment", "file"}:
            selected = True
            artifacts.append({"part_id": part.id, "type": part.part_type, "status": part.status,
                              "data": {key: data[key] for key in ("file_id", "path", "sha256", "job_id", "task_id", "phase", "title") if key in data}})
        elif part.part_type == "text":
            selected = True
            visible_text.append(part.content)
    if not selected:
        raise AppError(404, "chat_goal_recovery_part_not_found", "The part is not a visible recovery record")
    payload = {"round": source["round"], "message_id": source["message_id"], "message_version_id": source["version_id"],
               "source_version": source["source_version"], "current_version": source["current_version"],
               "submission_status": source["submission_status"], "tool_records": tools, "tool_results": results,
               "artifacts": artifacts, "visible_text": "".join(visible_text)}
    page = text_page(canonical_json(payload), key=f"goal-recovery:{goal_id}:{request.round}:{request.part_id}",
                     cursor=request.cursor, max_chars=request.max_chars)
    return {"goal_id": goal_id, "round": request.round, **page}
