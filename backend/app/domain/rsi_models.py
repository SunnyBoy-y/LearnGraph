from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import (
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


class BehavioralSignal(Base, TimestampMixin, WorkspaceScopedMixin):
    """Objective implicit behavioral observation; interpretation happens later in Dreaming."""

    __tablename__ = "rsi_behavioral_signals"
    __table_args__ = (
        Index(
            "ix_rsi_signals_ws_user_occurred",
            "workspace_id",
            "user_id",
            "occurred_at",
        ),
        Index(
            "ix_rsi_signals_ws_user_type",
            "workspace_id",
            "user_id",
            "event_type",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    event_type: Mapped[str] = mapped_column(String(64), index=True)
    observed_action: Mapped[str] = mapped_column(String(120), default="")
    context_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)
    related_event_ids_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    metadata_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)
    occurred_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now, index=True
    )


class BehaviorPolicy(Base, TimestampMixin, WorkspaceScopedMixin):
    """Contextual, versioned behavioral policy dispatched to one of 5 runtime executors."""

    __tablename__ = "rsi_behavior_policies"
    __table_args__ = (
        UniqueConstraint(
            "workspace_id",
            "user_id",
            "policy_key",
            name="uq_rsi_behavior_policy_ws_user_key",
        ),
        Index(
            "ix_rsi_policies_ws_user_status_exec",
            "workspace_id",
            "user_id",
            "lifecycle_status",
            "executor_type",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    policy_key: Mapped[str] = mapped_column(String(120), index=True)
    title: Mapped[str] = mapped_column(String(200))
    summary: Mapped[str] = mapped_column(Text, default="")

    # Executor target: prompt | action | tool | context | schedule
    executor_type: Mapped[str] = mapped_column(String(24), default="prompt", index=True)
    # Scope: global_preference | contextual_rule | exception_override
    policy_scope: Mapped[str] = mapped_column(String(32), default="contextual_rule")
    # Enforcement: soft | preferred | strict (never overrides kernel safety/auth)
    enforcement: Mapped[str] = mapped_column(String(24), default="preferred")
    specificity: Mapped[int] = mapped_column(Integer, default=10)

    # Matching condition, exception guard, and executor payload
    condition_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)
    exception_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)
    action_spec_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)
    instruction_md: Mapped[str] = mapped_column(Text, default="")

    # Lifecycle: candidate | shadow | active | review | retired
    lifecycle_status: Mapped[str] = mapped_column(String(24), default="candidate", index=True)
    version: Mapped[int] = mapped_column(Integer, default=1)
    confidence: Mapped[float] = mapped_column(Float, default=0.55)
    support_count: Mapped[int] = mapped_column(Integer, default=0)
    counter_count: Mapped[int] = mapped_column(Integer, default=0)

    # Lightweight self-evaluating hypothesis contract
    hypothesis: Mapped[str] = mapped_column(Text, default="")
    positive_signals_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    negative_signals_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    evidence_refs_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    shadow_predictions_json: Mapped[list[dict[str, Any]]] = mapped_column(LenientJSON, default=list)
    min_observations: Mapped[int] = mapped_column(Integer, default=3)
    review_after_days: Mapped[int] = mapped_column(Integer, default=14)

    source: Mapped[str] = mapped_column(String(32), default="rsi_dreaming")
    last_matched_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class EvolutionChangeSet(Base, TimestampMixin, WorkspaceScopedMixin):
    """Coordinated multi-asset evolution unit supporting validation, activation, and rollback."""

    __tablename__ = "rsi_evolution_change_sets"
    __table_args__ = (
        Index(
            "ix_rsi_changesets_ws_user_created",
            "workspace_id",
            "user_id",
            "created_at",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    title: Mapped[str] = mapped_column(String(240))
    summary: Mapped[str] = mapped_column(Text, default="")
    rationale: Mapped[str] = mapped_column(Text, default="")
    # proposed | validated | applied | rolled_back | failed
    status: Mapped[str] = mapped_column(String(24), default="proposed", index=True)
    source: Mapped[str] = mapped_column(String(32), default="dreaming_agent")
    evidence_refs_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    validation_report_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)
    tokens_used: Mapped[int] = mapped_column(Integer, default=0)
    applied_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    rolled_back_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class EvolutionPatch(Base, TimestampMixin, WorkspaceScopedMixin):
    """Append-only structured patch ledger entry targeting a single evolvable asset."""

    __tablename__ = "rsi_evolution_patches"
    __table_args__ = (
        Index(
            "ix_rsi_patches_changeset",
            "change_set_id",
            "order_index",
        ),
        Index(
            "ix_rsi_patches_target",
            "workspace_id",
            "user_id",
            "target_type",
            "target_id",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    change_set_id: Mapped[str] = mapped_column(String(64), index=True)
    order_index: Mapped[int] = mapped_column(Integer, default=0)

    # behavior_policy | memory | schedule | skill | persona | initiative
    target_type: Mapped[str] = mapped_column(String(32), index=True)
    target_id: Mapped[str] = mapped_column(String(160), default="")
    base_version: Mapped[int] = mapped_column(Integer, default=0)
    # create | update | refine | merge | split | deprecate | delete | rollback
    operation: Mapped[str] = mapped_column(String(24), default="update")
    scope: Mapped[str] = mapped_column(String(24), default="user")

    changes_json: Mapped[dict[str, Any]] = mapped_column(LenientJSON, default=dict)
    before_snapshot_json: Mapped[dict[str, Any] | None] = mapped_column(LenientJSON, nullable=True)
    after_snapshot_json: Mapped[dict[str, Any] | None] = mapped_column(LenientJSON, nullable=True)
    evidence_refs_json: Mapped[list[str]] = mapped_column(LenientJSON, default=list)
    reason: Mapped[str] = mapped_column(Text, default="")
    confidence: Mapped[float] = mapped_column(Float, default=0.7)
    # proposed | validated | applied | rolled_back | failed
    status: Mapped[str] = mapped_column(String(24), default="proposed", index=True)
    error_message: Mapped[str | None] = mapped_column(String(400), nullable=True)
