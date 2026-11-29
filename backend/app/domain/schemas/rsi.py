from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field


ExecutorType = Literal["prompt", "action", "tool", "context", "schedule"]
PolicyScope = Literal["global_preference", "contextual_rule", "exception_override"]
PolicyEnforcement = Literal["soft", "preferred", "strict"]
PolicyLifecycle = Literal["candidate", "shadow", "active", "review", "retired"]
PatchTargetType = Literal[
    "behavior_policy",
    "memory",
    "schedule",
    "skill",
    "persona",
    "initiative",
]
PatchOperation = Literal[
    "create",
    "update",
    "refine",
    "merge",
    "split",
    "deprecate",
    "delete",
    "rollback",
]


class BehavioralSignalCreateRequest(BaseModel):
    event_type: str = Field(..., min_length=1, max_length=64)
    observed_action: str = Field(default="", max_length=120)
    context: dict[str, Any] = Field(default_factory=dict)
    related_event_ids: list[str] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)


class BehavioralSignalView(BaseModel):
    id: str
    event_type: str
    observed_action: str
    context: dict[str, Any] = Field(default_factory=dict)
    related_event_ids: list[str] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)
    occurred_at: datetime


class BehaviorPolicyView(BaseModel):
    id: str
    policy_key: str
    title: str
    summary: str
    executor_type: ExecutorType
    policy_scope: PolicyScope
    enforcement: PolicyEnforcement
    specificity: int
    condition: dict[str, Any] = Field(default_factory=dict)
    exception: dict[str, Any] = Field(default_factory=dict)
    action_spec: dict[str, Any] = Field(default_factory=dict)
    instruction_md: str = ""
    lifecycle_status: PolicyLifecycle
    version: int
    confidence: float
    support_count: int
    counter_count: int
    hypothesis: str = ""
    positive_signals: list[str] = Field(default_factory=list)
    negative_signals: list[str] = Field(default_factory=list)
    evidence_refs: list[str] = Field(default_factory=list)
    shadow_prediction_count: int = 0
    source: str
    last_matched_at: datetime | None = None
    last_reviewed_at: datetime | None = None
    updated_at: datetime


class PolicyLifecycleUpdateRequest(BaseModel):
    lifecycle_status: PolicyLifecycle
    reason: str = Field(default="manual_user_update", max_length=320)


class EvolutionPatchView(BaseModel):
    id: str
    change_set_id: str
    order_index: int
    target_type: PatchTargetType
    target_id: str
    base_version: int
    operation: PatchOperation
    changes: dict[str, Any] = Field(default_factory=dict)
    reason: str = ""
    confidence: float
    status: str
    error_message: str | None = None
    created_at: datetime


class EvolutionChangeSetView(BaseModel):
    id: str
    title: str
    summary: str
    rationale: str
    status: str
    source: str
    evidence_refs: list[str] = Field(default_factory=list)
    validation_report: dict[str, Any] = Field(default_factory=dict)
    tokens_used: int = 0
    applied_at: datetime | None = None
    rolled_back_at: datetime | None = None
    created_at: datetime
    patches: list[EvolutionPatchView] = Field(default_factory=list)


class PolicyResolvePreviewRequest(BaseModel):
    user_message: str = ""
    channel: str = "chat"
    task_type: str | None = None
    urgency: str | None = None
    is_studying: bool = False
    explicit_detail_requested: bool = False
    hour_of_day: int | None = Field(default=None, ge=0, le=23)


class PolicyMatchItemView(BaseModel):
    policy_id: str
    policy_key: str
    title: str
    executor_type: ExecutorType
    lifecycle_status: PolicyLifecycle
    score: float
    specificity: int
    enforcement: PolicyEnforcement
    reason: str
    action_spec: dict[str, Any] = Field(default_factory=dict)
    instruction_md: str = ""


class PolicyResolvePreviewResponse(BaseModel):
    detected_context: dict[str, Any] = Field(default_factory=dict)
    active_matches: list[PolicyMatchItemView] = Field(default_factory=list)
    shadow_matches: list[PolicyMatchItemView] = Field(default_factory=list)
    suppressed_conflicts: list[dict[str, Any]] = Field(default_factory=list)
    prompt_block: str = ""


class DreamingRunRequest(BaseModel):
    force: bool = True
    window_days: int = Field(default=14, ge=1, le=90)
    auto_apply_low_risk: bool = True


class DreamingRunResponse(BaseModel):
    ran: bool
    reason: str
    signals_analyzed: int = 0
    changesets_created: int = 0
    changesets_applied: int = 0
    policies_consolidated: int = 0
    changesets: list[EvolutionChangeSetView] = Field(default_factory=list)


class GrowthOverviewResponse(BaseModel):
    days_together: int
    active_policy_count: int
    shadow_policy_count: int
    review_policy_count: int
    evolved_skill_count: int
    autonomous_schedule_count: int
    applied_evolution_count: int
    observed_signal_count: int
    policies: list[BehaviorPolicyView] = Field(default_factory=list)
    recent_changesets: list[EvolutionChangeSetView] = Field(default_factory=list)
    recent_signals: list[BehavioralSignalView] = Field(default_factory=list)
