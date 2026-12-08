"""Durable, immutable-origin task records for the private IM ingress."""
from __future__ import annotations

from datetime import datetime, timezone
from uuid import uuid4

from sqlalchemy import JSON, DateTime, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base
from app.domain import im_models as _im_models  # noqa: F401 (register FK targets)


def _now() -> datetime:
    return datetime.now(timezone.utc)


class ChannelTask(Base):
    __tablename__ = "channel_tasks"
    __table_args__ = (
        Index("ix_channel_tasks_owner_conversation", "workspace_id", "owner_id", "conversation_id", "updated_at"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    workspace_id: Mapped[str] = mapped_column(String(64), index=True)
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    channel: Mapped[str] = mapped_column(String(32))
    binding_id: Mapped[str] = mapped_column(ForeignKey("im_bindings.id", ondelete="CASCADE"), index=True)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("channel_conversations.id", ondelete="CASCADE"))
    session_id: Mapped[str] = mapped_column(ForeignKey("chat_sessions.id", ondelete="CASCADE"), index=True)
    project_id: Mapped[str | None] = mapped_column(String(64))
    # Stable platform IDs only; never credentials, transcripts or user-supplied destinations.
    destination: Mapped[dict] = mapped_column(JSON, default=dict)
    version: Mapped[int] = mapped_column(Integer, default=1)
    cycle: Mapped[int] = mapped_column(Integer, default=1)
    status: Mapped[str] = mapped_column(String(24), default="queued")
    goal: Mapped[str] = mapped_column(Text)
    resources: Mapped[list] = mapped_column(JSON, default=list)
    budget: Mapped[dict] = mapped_column(JSON, default=dict)
    checkpoint: Mapped[dict] = mapped_column(JSON, default=dict)
    result: Mapped[str] = mapped_column(Text, default="")
    artifacts: Mapped[list] = mapped_column(JSON, default=list)
    watch_interval_seconds: Mapped[int | None] = mapped_column(Integer)
    observation_hash: Mapped[str | None] = mapped_column(String(64))
    delivery_status: Mapped[str] = mapped_column(String(24), default="none")
    delivery_token: Mapped[str | None] = mapped_column(String(36))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, onupdate=_now)


class ChannelTaskReceipt(Base):
    """All authoritative ingress operations are idempotent, not just task creation."""
    __tablename__ = "channel_task_receipts"
    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    task_id: Mapped[str] = mapped_column(ForeignKey("channel_tasks.id", ondelete="CASCADE"), index=True)
