from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.domain.models import utc_now
from app.domain.rsi_models import BehavioralSignal
from app.domain.schemas.rsi import BehavioralSignalView
from app.services import sqlite_telemetry

logger = logging.getLogger(__name__)

URGENCY_CUES = (
    "快点",
    "急急急",
    "马上要用",
    "立刻",
    "赶紧",
    "赶时间",
    "直接给结果",
    "少说废话",
    "精简",
    "简短点",
    "太长了",
    "asap",
    "urgent",
    "quick",
    "tldr",
    "tl;dr",
)

DETAIL_CUES = (
    "详细分析",
    "详细推导",
    "展开讲",
    "图文并茂",
    "原理图",
    "架构图",
    "深入",
    "完整过程",
)

PAPER_CUES = (
    "论文",
    "paper",
    "arxiv",
    "实验",
    "消融",
    "benchmark",
    "参考文献",
    "文献",
)

UI_CUES = (
    "界面",
    "前端",
    "设计稿",
    "原型",
    "ui",
    "页面",
    "样式",
    "布局",
    "预览",
)

SCHEDULE_CUES = (
    "日程",
    "提醒",
    "安排",
    "计划",
    "待办",
    "schedule",
    "calendar",
)


def classify_turn_context(
    message_text: str,
    *,
    channel: str = "chat",
    hour_of_day: int | None = None,
    session_id: str | None = None,
    is_studying: bool = False,
) -> dict[str, Any]:
    """Deterministic, zero-LLM-latency context classifier for turns and signals."""
    lower = (message_text or "").strip().lower()
    urgency = "urgent" if any(cue in lower for cue in URGENCY_CUES) else "normal"
    explicit_detail = any(cue in lower for cue in DETAIL_CUES)

    if any(cue in lower for cue in PAPER_CUES):
        task_type = "paper_research"
    elif any(cue in lower for cue in UI_CUES):
        task_type = "ui_design"
    elif any(cue in lower for cue in SCHEDULE_CUES):
        task_type = "schedule_management"
    else:
        task_type = "general"

    hour = hour_of_day if hour_of_day is not None else utc_now().hour
    if 6 <= hour < 12:
        time_bucket = "morning"
    elif 12 <= hour < 18:
        time_bucket = "afternoon"
    elif 18 <= hour < 23:
        time_bucket = "evening"
    else:
        time_bucket = "late_night"

    return {
        "session_id": session_id,
        "channel": channel or "chat",
        "task_type": task_type,
        "urgency": urgency,
        "explicit_detail_requested": explicit_detail,
        "is_studying": bool(is_studying),
        "hour_of_day": hour,
        "time_bucket": time_bucket,
    }


def record_behavioral_signal(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    event_type: str,
    observed_action: str = "",
    context: dict[str, Any] | None = None,
    related_event_ids: list[str] | None = None,
    metadata: dict[str, Any] | None = None,
    occurred_at: datetime | None = None,
) -> BehavioralSignal:
    """Persist an objective implicit behavioral signal without premature preference inference."""
    row = BehavioralSignal(
        workspace_id=workspace_id,
        user_id=user_id,
        event_type=str(event_type).strip()[:64],
        observed_action=str(observed_action or "").strip()[:120],
        context_json=dict(context or {}),
        related_event_ids_json=[str(x) for x in (related_event_ids or [])[:20]],
        metadata_json=dict(metadata or {}),
        occurred_at=occurred_at or utc_now(),
    )
    db.add(row)
    db.flush()
    return row


def observe_chat_turn_signal(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    session_id: str | None,
    user_message: str,
    channel: str = "chat",
    hour_of_day: int | None = None,
) -> BehavioralSignal | None:
    """Passively observe objective signals from a user turn (urgency, study window, style requests)."""
    text = (user_message or "").strip()
    if not text:
        return None
    ctx = classify_turn_context(
        text,
        channel=channel,
        hour_of_day=hour_of_day,
        session_id=session_id,
    )
    if ctx["urgency"] == "urgent":
        event_type = "turn_urgent_request"
        observed_action = "user_expressed_urgency"
    elif ctx["explicit_detail_requested"] and ctx["task_type"] == "paper_research":
        event_type = "turn_paper_visual_request"
        observed_action = "user_requested_detailed_paper_analysis"
    elif ctx["task_type"] == "ui_design":
        event_type = "turn_ui_design_request"
        observed_action = "user_worked_on_ui_design"
    elif ctx["time_bucket"] == "evening":
        event_type = "study_activity_observed"
        observed_action = "evening_active_session"
    else:
        event_type = "turn_observed"
        observed_action = f"turn_{ctx['task_type']}"

    # Optional telemetry must not invalidate the caller's chat transaction.
    # Roll back only this savepoint, never the pending user message/history.
    try:
        if sqlite_telemetry.enabled(db) and not db.in_nested_transaction():
            row = BehavioralSignal(workspace_id=workspace_id, user_id=user_id, event_type=event_type,
                                   observed_action=observed_action, context_json=ctx,
                                   metadata_json={"message_length": len(text)}, occurred_at=utc_now())
            sqlite_telemetry.stage_observation(db, row)
            return row
        with db.begin_nested():
            return record_behavioral_signal(
                db,
                workspace_id=workspace_id,
                user_id=user_id,
                event_type=event_type,
                observed_action=observed_action,
                context=ctx,
                metadata={"message_length": len(text)},
            )
    except Exception:
        logger.warning("Chat behavioral observation skipped", exc_info=True)
        return None


def list_behavioral_signals(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    window_days: int | None = None,
    event_type: str | None = None,
    limit: int = 100,
) -> list[BehavioralSignal]:
    stmt = select(BehavioralSignal).where(
        BehavioralSignal.workspace_id == workspace_id,
        BehavioralSignal.user_id == user_id,
    )
    if window_days is not None:
        cutoff = utc_now() - timedelta(days=max(1, window_days))
        stmt = stmt.where(BehavioralSignal.occurred_at >= cutoff)
    if event_type:
        stmt = stmt.where(BehavioralSignal.event_type == event_type)
    stmt = stmt.order_by(BehavioralSignal.occurred_at.desc()).limit(max(1, min(limit, 500)))
    rows = list(db.scalars(stmt).all()) + sqlite_telemetry.read_signals(db, stmt)
    rows.sort(key=lambda row: row.occurred_at.replace(tzinfo=timezone.utc)
              if row.occurred_at.tzinfo is None else row.occurred_at, reverse=True)
    return rows[:max(1, min(limit, 500))]


def count_behavioral_signals(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
) -> int:
    stmt = select(func.count(BehavioralSignal.id)).where(
        BehavioralSignal.workspace_id == workspace_id,
        BehavioralSignal.user_id == user_id,
    )
    return int(db.scalar(stmt) or 0) + sum(sqlite_telemetry.read_signals(db, stmt))


def serialize_signal(row: BehavioralSignal) -> BehavioralSignalView:
    return BehavioralSignalView(
        id=row.id,
        event_type=row.event_type,
        observed_action=row.observed_action,
        context=dict(row.context_json or {}),
        related_event_ids=list(row.related_event_ids_json or []),
        metadata=dict(row.metadata_json or {}),
        occurred_at=row.occurred_at,
    )
