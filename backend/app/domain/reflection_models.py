from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import (
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base
from app.domain.models import LenientJSON, TimestampMixin, WorkspaceScopedMixin, new_id, utc_now


class ReflectionReport(Base, TimestampMixin, WorkspaceScopedMixin):
    """Persisted daily/weekly/monthly AI reflection artifact (intermediate cognitive layer)."""

    __tablename__ = "reflection_reports"
    __table_args__ = (
        UniqueConstraint(
            "workspace_id",
            "user_id",
            "period_type",
            "period_key",
            name="uq_reflection_report_scope_period",
        ),
        Index(
            "ix_reflection_reports_ws_user_type_start",
            "workspace_id",
            "user_id",
            "period_type",
            "period_start",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    period_type: Mapped[str] = mapped_column(String(16), index=True)  # daily | weekly | monthly
    period_key: Mapped[str] = mapped_column(String(32), index=True)  # 2026-11-29 | 2026-W48 | 2026-11
    period_start: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    period_end: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    style: Mapped[str] = mapped_column(String(32), default="humorous_friend")
    status: Mapped[str] = mapped_column(String(32), default="ready", index=True)  # ready | insufficient_activity | failed
    activity_level: Mapped[str] = mapped_column(String(16), default="full")  # empty | light | full
    headline: Mapped[str] = mapped_column(String(240), default="")
    summary: Mapped[str] = mapped_column(Text, default="")
    roast_text: Mapped[str] = mapped_column(Text, default="")
    reflection_text: Mapped[str] = mapped_column(Text, default="")
    letter_text: Mapped[str] = mapped_column(Text, default="")
    manual_notes_text: Mapped[str] = mapped_column(Text, default="")
    stats_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)
    payload_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)
    source_session_ids_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    generation_source: Mapped[str] = mapped_column(String(32), default="ai")  # ai | deterministic_fallback
    revision: Mapped[int] = mapped_column(Integer, default=1)
    generated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class ReflectionMemoryCandidate(Base, TimestampMixin, WorkspaceScopedMixin):
    """Evidence-backed candidate memory surfaced by a reflection report awaiting user confirmation."""

    __tablename__ = "reflection_memory_candidates"
    __table_args__ = (
        Index(
            "ix_reflection_candidates_ws_user_report",
            "workspace_id",
            "user_id",
            "report_id",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    report_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey("reflection_reports.id", ondelete="CASCADE"),
        index=True,
    )
    title: Mapped[str] = mapped_column(String(240))
    content: Mapped[str] = mapped_column(Text)
    record_kind: Mapped[str] = mapped_column(String(64), default="semantic_memory")
    confidence: Mapped[float] = mapped_column(Float, default=0.72)
    evidence_refs_json: Mapped[list[dict[str, Any]]] = mapped_column(LenientJSON, default=list)
    conflict_summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    status: Mapped[str] = mapped_column(String(24), default="pending", index=True)  # pending | confirmed | dismissed
    confirmed_memory_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class ReflectionPreference(Base, TimestampMixin, WorkspaceScopedMixin):
    """Per-user reflection schedule, tone, exclusions, and memory feedback preferences."""

    __tablename__ = "reflection_preferences"
    __table_args__ = (
        UniqueConstraint(
            "workspace_id",
            "user_id",
            name="uq_reflection_preference_workspace_user",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    auto_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    generation_time: Mapped[str] = mapped_column(String(16), default="22:00")
    timezone_name: Mapped[str] = mapped_column(String(80), default="Asia/Shanghai")
    default_style: Mapped[str] = mapped_column(String(32), default="humorous_friend")
    memory_feedback_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    excluded_session_ids_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    last_auto_daily_key: Mapped[str | None] = mapped_column(String(32), nullable=True)
    last_auto_weekly_key: Mapped[str | None] = mapped_column(String(32), nullable=True)
    last_auto_monthly_key: Mapped[str | None] = mapped_column(String(32), nullable=True)
