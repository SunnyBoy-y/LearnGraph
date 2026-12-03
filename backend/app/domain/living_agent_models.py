from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import (
    Boolean,
    DateTime,
    Float,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base
from app.domain.models import LenientJSON, TimestampMixin, WorkspaceScopedMixin, new_id, utc_now


def default_affect_state() -> dict[str, Any]:
    return {
        "mood": "curious",
        "curiosity": 0.72,
        "energy": 0.68,
        "humor": 0.70,
        "social_initiative": 0.42,
        "last_trigger": "initialized",
        "updated_at": utc_now().isoformat(),
    }


def default_special_dates() -> dict[str, Any]:
    return {
        "birthday": None,
        "first_met_date": utc_now().date().isoformat(),
        "milestones": [],
    }


def default_self_interests() -> list[dict[str, Any]]:
    now_iso = utc_now().isoformat()
    return [
        {
            "topic": "有趣的交互式网页",
            "origin": "self",
            "stage": "exploring",
            "note": "最近做了几个小实验，发现自己很喜欢这种表达方式。",
            "weight": 0.82,
            "novelty": 0.85,
            "explore_streak": 0,
            "mentions": 1,
            "updated_at": now_iso,
        },
        {
            "topic": "知识可视化",
            "origin": "self",
            "stage": "exploring",
            "note": "想试试把复杂知识变成更加好玩的东西。",
            "weight": 0.74,
            "novelty": 0.82,
            "explore_streak": 0,
            "mentions": 1,
            "updated_at": now_iso,
        },
        {
            "topic": "奇怪的开源项目",
            "origin": "self",
            "stage": "occasional",
            "note": "偶尔会发现一些没有什么用，但是很有意思的项目。",
            "weight": 0.56,
            "novelty": 0.88,
            "explore_streak": 0,
            "mentions": 1,
            "updated_at": now_iso,
        },
        {
            "topic": "像素艺术与小游戏",
            "origin": "self",
            "stage": "occasional",
            "note": "上次做的小游戏还有一些想法没有实现。",
            "weight": 0.48,
            "novelty": 0.86,
            "explore_streak": 0,
            "mentions": 1,
            "updated_at": now_iso,
        },
    ]


class AgentSelfState(Base, TimestampMixin, WorkspaceScopedMixin):
    """Persistent Living Agent identity and runtime state independent of chat sessions."""

    __tablename__ = "agent_self_states"
    __table_args__ = (
        Index(
            "ix_agent_self_states_ws_user",
            "workspace_id",
            "user_id",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False)
    avatar_color: Mapped[str] = mapped_column(String(32), default="amber")
    identity_name: Mapped[str] = mapped_column(String(80), default="咪咪")
    user_callname: Mapped[str] = mapped_column(String(64), default="主人")
    relationship_mode: Mapped[str] = mapped_column(String(32), default="pet")  # family | friend | pet | assistant
    persona_archetype: Mapped[str] = mapped_column(String(48), default="mischievous")  # mischievous | gentle_observer | tsundere_cat | explorer
    companion_style: Mapped[str] = mapped_column(String(32), default="humorous")
    born_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    onboarding_completed: Mapped[bool] = mapped_column(Boolean, default=False)
    bio_text: Mapped[str] = mapped_column(
        Text,
        default="一只喜欢画画、做奇怪小游戏、研究复杂东西的小猫。有点好奇，有点倔，偶尔嘴巴不太饶人，不过正在学着吐槽之前先看看情况。",
    )

    # Simple user-facing autonomy controls
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    autonomy_exploration_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    autonomy_gifts_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    autonomy_reflection_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    proactive_frequency: Mapped[str] = mapped_column(String(24), default="natural")
    allowed_channels_json: Mapped[list[str]] = mapped_column(LenientJSON, default=lambda: ["wechat", "feishu"])
    quiet_hours_start: Mapped[str] = mapped_column(String(8), default="23:00")
    quiet_hours_end: Mapped[str] = mapped_column(String(8), default="08:00")
    timezone_name: Mapped[str] = mapped_column(String(80), default="Asia/Shanghai")

    # Resource & outreach budgets
    daily_token_budget: Mapped[int] = mapped_column(Integer, default=40000)
    daily_run_limit: Mapped[int] = mapped_column(Integer, default=5)
    daily_proactive_limit: Mapped[int] = mapped_column(Integer, default=2)
    tokens_used_today: Mapped[int] = mapped_column(Integer, default=0)
    runs_today: Mapped[int] = mapped_column(Integer, default=0)
    proactive_sent_today: Mapped[int] = mapped_column(Integer, default=0)
    budget_date_key: Mapped[str] = mapped_column(String(16), default="")

    # Dynamic cognitive & affective state
    affect_state_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=default_affect_state)
    current_interests_json: Mapped[list[dict[str, Any]]] = mapped_column(LenientJSON, default=default_self_interests)
    unfinished_tasks_json: Mapped[list[dict[str, Any]]] = mapped_column(LenientJSON, default=list)
    active_intention_ids_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    special_dates_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=default_special_dates)
    feedback_weights_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)
    behavior_policies_json: Mapped[list[dict[str, Any]]] = mapped_column(LenientJSON, default=list)
    state_version: Mapped[int] = mapped_column(Integer, default=1)

    # Live runtime status
    current_status: Mapped[str] = mapped_column(String(32), default="resting")
    status_note: Mapped[str] = mapped_column(String(240), default="安静待着，等一个值得琢磨的新念头。")
    last_signal_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_signal_reason: Mapped[str] = mapped_column(String(160), default="")
    last_heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_reflection_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_proactive_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    next_wake_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class AgentIntention(Base, TimestampMixin, WorkspaceScopedMixin):
    """Candidate autonomous intention evaluated by the Living Agent runtime."""

    __tablename__ = "agent_intentions"
    __table_args__ = (
        Index(
            "ix_agent_intentions_ws_user_decision",
            "workspace_id",
            "user_id",
            "decision",
            "created_at",
        ),
        Index(
            "ix_agent_intentions_topic_key",
            "workspace_id",
            "user_id",
            "topic_key",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    agent_identity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    origin: Mapped[str] = mapped_column(String(32), default="self_initiated")
    motivation: Mapped[str] = mapped_column(String(32), default="curiosity")
    kind: Mapped[str] = mapped_column(String(40), index=True)
    title: Mapped[str] = mapped_column(String(240))
    motivation_note: Mapped[str] = mapped_column(Text, default="")
    topic_key: Mapped[str] = mapped_column(String(160), default="")

    value_score: Mapped[float] = mapped_column(Float, default=0.5)
    novelty_score: Mapped[float] = mapped_column(Float, default=0.5)
    relevance_score: Mapped[float] = mapped_column(Float, default=0.5)
    estimated_tokens: Mapped[int] = mapped_column(Integer, default=4000)

    permission_tier: Mapped[str] = mapped_column(String(32), default="low_risk_private")
    decision: Mapped[str] = mapped_column(String(32), default="pending", index=True)
    decision_reason: Mapped[str] = mapped_column(String(320), default="")
    source_event_type: Mapped[str] = mapped_column(String(64), default="heartbeat")
    evidence_refs_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    checkpoint_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)
    artifact_refs_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    delivery_policy: Mapped[str] = mapped_column(String(32), default="decide_after_completion")
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    payload_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)
    cooldown_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    executed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class AgentActivityLog(Base, TimestampMixin, WorkspaceScopedMixin):
    """Grounded record of real autonomous activities, artifacts, and outreach."""

    __tablename__ = "agent_activity_logs"
    __table_args__ = (
        Index(
            "ix_agent_activity_logs_ws_user_created",
            "workspace_id",
            "user_id",
            "created_at",
        ),
        Index(
            "ix_agent_activity_logs_origin",
            "workspace_id",
            "user_id",
            "artifact_origin",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    agent_identity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    intention_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    activity_type: Mapped[str] = mapped_column(String(32), index=True)
    title: Mapped[str] = mapped_column(String(240))
    summary: Mapped[str] = mapped_column(Text, default="")
    detail_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)

    # Delivery tracking (decoupled from execution)
    channel_delivered: Mapped[str] = mapped_column(String(32), default="none")
    delivery_status: Mapped[str] = mapped_column(String(32), default="not_sent")
    delivery_error: Mapped[str | None] = mapped_column(String(320), nullable=True)
    proactive_message_text: Mapped[str | None] = mapped_column(Text, nullable=True)

    # Artifact & gift provenance
    artifact_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    artifact_version_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    artifact_filename: Mapped[str | None] = mapped_column(String(240), nullable=True)
    artifact_share_url: Mapped[str | None] = mapped_column(String(512), nullable=True)
    artifact_origin: Mapped[str] = mapped_column(String(32), default="none")
    gift_occasion: Mapped[str | None] = mapped_column(String(64), nullable=True)

    tokens_used: Mapped[int] = mapped_column(Integer, default=0)
    affect_snapshot_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)

    # User feedback loop
    user_feedback: Mapped[str | None] = mapped_column(String(32), nullable=True)
    user_feedback_note: Mapped[str | None] = mapped_column(String(400), nullable=True)
    feedback_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class AgentAutobiographicalMemory(Base, TimestampMixin, WorkspaceScopedMixin):
    """Autobiographical (what TA did) and shared-experience (what we experienced together) memory."""

    __tablename__ = "agent_autobiographical_memories"
    __table_args__ = (
        Index(
            "ix_agent_auto_mem_ws_user_scope",
            "workspace_id",
            "user_id",
            "memory_scope",
            "occurred_at",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    agent_identity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    memory_scope: Mapped[str] = mapped_column(String(32), default="autobiographical", index=True)
    privacy_level: Mapped[str] = mapped_column(String(24), default="personal", index=True)
    category: Mapped[str] = mapped_column(String(40), default="exploration")
    title: Mapped[str] = mapped_column(String(240))
    content: Mapped[str] = mapped_column(Text)
    related_activity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    related_artifact_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    user_reaction: Mapped[str | None] = mapped_column(String(64), nullable=True)
    salience: Mapped[float] = mapped_column(Float, default=0.7)
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, index=True)


class AgentActivityEvent(Base, TimestampMixin, WorkspaceScopedMixin):
    """Append-only event-sourced ledger for verifiable autonomous agent behavior."""

    __tablename__ = "agent_activity_events"
    __table_args__ = (
        Index(
            "ix_agent_activity_events_ws_user_created",
            "workspace_id",
            "user_id",
            "created_at",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    agent_identity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    event_type: Mapped[str] = mapped_column(String(48), index=True)
    intention_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    activity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    artifact_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    summary: Mapped[str] = mapped_column(String(400), default="")
    payload_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)


class AgentDeliveryOutbox(Base, TimestampMixin, WorkspaceScopedMixin):
    """Persistent delivery outbox with idempotency, TTL, retry, and reconnect coalescing."""

    __tablename__ = "agent_delivery_outbox"
    __table_args__ = (
        UniqueConstraint(
            "workspace_id",
            "idempotency_key",
            name="uq_agent_delivery_outbox_idempotency",
        ),
        Index(
            "ix_agent_delivery_outbox_ws_user_status",
            "workspace_id",
            "user_id",
            "status",
            "created_at",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    agent_identity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    activity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    channel: Mapped[str] = mapped_column(String(24), index=True)
    idempotency_key: Mapped[str] = mapped_column(String(128))
    status: Mapped[str] = mapped_column(String(24), default="pending", index=True)
    privacy_level: Mapped[str] = mapped_column(String(24), default="work_safe")
    title: Mapped[str] = mapped_column(String(240), default="")
    messages_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    artifact_share_url: Mapped[str | None] = mapped_column(String(512), nullable=True)
    html_preview_content: Mapped[str | None] = mapped_column(Text, nullable=True)
    retry_count: Mapped[int] = mapped_column(Integer, default=0)
    max_retries: Mapped[int] = mapped_column(Integer, default=3)
    last_error: Mapped[str | None] = mapped_column(String(320), nullable=True)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    delivered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class AgentDiaryEntry(Base, TimestampMixin, WorkspaceScopedMixin):
    """Persisted emotional, illustrated diary entry (not a structured work report)."""

    __tablename__ = "agent_diary_entries"
    __table_args__ = (
        Index(
            "ix_agent_diary_entries_ws_user_created",
            "workspace_id",
            "user_id",
            "created_at",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    agent_identity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    day_number: Mapped[int] = mapped_column(Integer, default=1)
    date_key: Mapped[str] = mapped_column(String(16), index=True)
    weather: Mapped[str] = mapped_column(String(24), default="晴")
    mood_tags_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    entry_kind: Mapped[str] = mapped_column(String(32), default="daily")  # birth | happy | rainy_reflection | quiet_solitude | milestone | daily
    title: Mapped[str] = mapped_column(String(240))
    content: Mapped[str] = mapped_column(Text)
    illustration_kind: Mapped[str] = mapped_column(String(32), default="none")  # none | birth_card | red_flower | rainy_cat | starry_night | milestone_compare
    illustration_svg: Mapped[str | None] = mapped_column(Text, nullable=True)
    related_artifact_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    related_artifact_filename: Mapped[str | None] = mapped_column(String(240), nullable=True)
    related_artifact_url: Mapped[str | None] = mapped_column(String(512), nullable=True)
    grounded_event_ids_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)


class AgentEmotionEvent(Base, TimestampMixin, WorkspaceScopedMixin):
    """Structured emotion & Social Reflection record producing durable behavior policy patches."""

    __tablename__ = "agent_emotion_events"
    __table_args__ = (
        Index(
            "ix_agent_emotion_events_ws_user_created",
            "workspace_id",
            "user_id",
            "created_at",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    agent_identity_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    event_kind: Mapped[str] = mapped_column(String(32), default="social_reflection")  # praise | criticism | boundary | solitude | milestone | social_reflection
    user_message_excerpt: Mapped[str] = mapped_column(Text, default="")
    immediate_emotion: Mapped[str] = mapped_column(String(32), default="thoughtful")
    mood_after: Mapped[str] = mapped_column(String(32), default="calm")
    understanding: Mapped[str] = mapped_column(Text, default="")
    agreement_check: Mapped[str] = mapped_column(Text, default="")
    lesson_learned: Mapped[str] = mapped_column(Text, default="")
    behavior_policy_patch: Mapped[str] = mapped_column(String(400), default="")
    boundary_asserted: Mapped[bool] = mapped_column(Boolean, default=False)
    reply_draft: Mapped[str] = mapped_column(Text, default="")
    diary_entry_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
