from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field


CompanionStyle = Literal["gentle", "humorous", "sharp"]
ProactiveFrequency = Literal["quiet", "natural", "lively"]
ActivityFeedbackKind = Literal["liked", "too_noisy", "want_more", "not_relevant"]
RelationshipMode = Literal["family", "friend", "pet", "assistant"]
PersonaArchetype = Literal["mischievous", "gentle_observer", "tsundere_cat", "explorer"]
SurpriseOccasion = Literal[
    "auto",
    "birthday",
    "milestone",
    "study_streak",
    "repeated_idea",
    "new_tech",
    "anniversary_100",
    "playful_universe",
    "ordinary_day",
]


class AffectStateView(BaseModel):
    mood: str = "curious"
    curiosity: float = 0.72
    energy: float = 0.68
    humor: float = 0.70
    social_initiative: float = 0.42
    tendency_label: str = "自主探索新事物"
    tendency_monologue: str = "本猫发现了一个有意思的东西，先去研究一下，研究明白了再回来。"
    last_trigger: str = "initialized"
    updated_at: str | None = None


class LivingAgentTodayStatsView(BaseModel):
    activities_today: int = 0
    explorations_today: int = 0
    discoveries_today: int = 0
    gifts_total: int = 0
    tokens_used_today: int = 0
    daily_token_budget: int = 40000
    runs_today: int = 0
    daily_run_limit: int = 5
    proactive_sent_today: int = 0
    daily_proactive_limit: int = 2
    verified_deliveries_today: int = 0
    cost_per_delivery_tokens: int = 0
    token_accounting_mode: str = "measured"


class LivingAgentStateView(BaseModel):
    id: str
    workspace_id: str
    user_id: str
    is_default: bool = False
    avatar_color: str = "amber"
    bound_channels: list[str] = Field(default_factory=list)
    identity_name: str
    user_callname: str = "主人"
    relationship_mode: str = "pet"
    persona_archetype: str
    companion_style: str
    born_at: datetime | None = None
    days_alive: int = 1
    onboarding_completed: bool = False
    bio_text: str = ""
    enabled: bool
    autonomy_exploration_enabled: bool
    autonomy_gifts_enabled: bool
    contextual_creativity_enabled: bool = False
    autonomy_reflection_enabled: bool
    proactive_frequency: str
    allowed_channels: list[str] = Field(default_factory=list)
    quiet_hours_start: str
    quiet_hours_end: str
    timezone_name: str
    daily_token_budget: int
    daily_run_limit: int
    daily_proactive_limit: int
    current_status: str
    status_note: str
    avatar_motion_state: str = "idle"
    affect: AffectStateView
    current_interests: list[dict[str, Any]] = Field(default_factory=list)
    active_intention_ids: list[str] = Field(default_factory=list)
    behavior_policies: list[dict[str, Any]] = Field(default_factory=list)
    state_version: int = 1
    special_dates: dict[str, Any] = Field(default_factory=dict)
    today_stats: LivingAgentTodayStatsView
    channel_status: dict[str, Any] = Field(default_factory=dict)
    outbox_pending_count: int = 0
    profile_counts: dict[str, int] = Field(default_factory=dict)
    last_signal_at: datetime | None = None
    last_signal_reason: str = ""
    last_heartbeat_at: datetime | None = None
    last_reflection_at: datetime | None = None
    last_proactive_at: datetime | None = None
    next_wake_at: datetime | None = None


class LivingAgentSettingsPatch(BaseModel):
    identity_name: str | None = Field(default=None, min_length=1, max_length=80)
    avatar_color: str | None = Field(default=None, max_length=32)
    user_callname: str | None = Field(default=None, min_length=1, max_length=64)
    relationship_mode: RelationshipMode | None = None
    persona_archetype: PersonaArchetype | None = None
    bio_text: str | None = Field(default=None, max_length=600)
    onboarding_completed: bool | None = None
    companion_style: CompanionStyle | None = None
    enabled: bool | None = None
    autonomy_exploration_enabled: bool | None = None
    autonomy_gifts_enabled: bool | None = None
    contextual_creativity_enabled: bool | None = None
    autonomy_reflection_enabled: bool | None = None
    proactive_frequency: ProactiveFrequency | None = None
    allowed_channels: list[Literal["wechat", "feishu"]] | None = None
    quiet_hours_start: str | None = Field(default=None, pattern=r"^\d{2}:\d{2}$")
    quiet_hours_end: str | None = Field(default=None, pattern=r"^\d{2}:\d{2}$")
    timezone_name: str | None = Field(default=None, min_length=2, max_length=80)
    daily_token_budget: int | None = Field(default=None, ge=2000, le=500000)
    daily_run_limit: int | None = Field(default=None, ge=1, le=24)
    daily_proactive_limit: int | None = Field(default=None, ge=0, le=12)
    birthday: str | None = Field(default=None, max_length=16)
    add_interest: str | None = Field(default=None, max_length=120)


class AgentIdentityCreateRequest(BaseModel):
    identity_name: str = Field(..., min_length=1, max_length=80)
    avatar_color: str = Field(default="amber", max_length=32)
    user_callname: str = Field(default="主人", min_length=1, max_length=64)
    relationship_mode: RelationshipMode = "pet"
    persona_archetype: PersonaArchetype = "mischievous"
    companion_style: CompanionStyle = "humorous"
    bio_text: str | None = Field(default=None, max_length=600)
    proactive_frequency: ProactiveFrequency = "natural"


class AgentIdentitySummaryView(BaseModel):
    id: str
    identity_name: str
    avatar_color: str = "amber"
    is_default: bool = False
    user_callname: str = "主人"
    relationship_mode: str = "pet"
    persona_archetype: str = "mischievous"
    companion_style: str = "humorous"
    bio_text: str = ""
    enabled: bool = True
    current_status: str = "resting"
    bound_channels: list[str] = Field(default_factory=list)
    created_at: datetime | None = None


class AgentIntentionView(BaseModel):
    id: str
    origin: str = "self_initiated"
    motivation_type: str = "curiosity"
    kind: str
    title: str
    motivation: str
    topic_key: str
    value_score: float
    novelty_score: float
    relevance_score: float
    estimated_tokens: int
    permission_tier: str
    decision: str
    decision_reason: str
    source_event_type: str
    evidence_refs: list[str] = Field(default_factory=list)
    checkpoint: dict[str, Any] = Field(default_factory=dict)
    artifact_refs: list[str] = Field(default_factory=list)
    delivery_policy: str = "decide_after_completion"
    expires_at: datetime | None = None
    cooldown_until: datetime | None = None
    executed_at: datetime | None = None
    created_at: datetime


class AgentActivityLogView(BaseModel):
    id: str
    intention_id: str | None = None
    activity_type: str
    title: str
    summary: str
    detail: dict[str, Any] = Field(default_factory=dict)
    channel_delivered: str
    delivery_status: str
    delivery_error: str | None = None
    proactive_message_text: str | None = None
    artifact_id: str | None = None
    artifact_version_id: str | None = None
    artifact_filename: str | None = None
    artifact_share_url: str | None = None
    artifact_origin: str
    gift_occasion: str | None = None
    tokens_used: int
    affect_snapshot: dict[str, Any] = Field(default_factory=dict)
    user_feedback: str | None = None
    user_feedback_note: str | None = None
    feedback_at: datetime | None = None
    created_at: datetime


class ActivityFeedbackRequest(BaseModel):
    feedback: ActivityFeedbackKind
    note: str | None = Field(default=None, max_length=400)


class AgentAutobiographicalMemoryView(BaseModel):
    id: str
    memory_scope: str
    privacy_level: str
    category: str
    title: str
    content: str
    related_activity_id: str | None = None
    related_artifact_id: str | None = None
    user_reaction: str | None = None
    salience: float
    occurred_at: datetime


class HeartbeatTriggerRequest(BaseModel):
    force: bool = False
    deliver_proactive: bool = True
    seed_topic: str | None = Field(default=None, max_length=160)


class HeartbeatTriggerResponse(BaseModel):
    woke: bool
    gate_reason: str
    activity: AgentActivityLogView | None = None
    evaluated_intentions: list[AgentIntentionView] = Field(default_factory=list)
    state: LivingAgentStateView


class SurpriseTriggerRequest(BaseModel):
    occasion: SurpriseOccasion = "auto"
    topic: str | None = Field(default=None, max_length=160)
    deliver_to_channels: bool = True


class SurpriseTriggerResponse(BaseModel):
    activity: AgentActivityLogView
    state: LivingAgentStateView


class AgentActivityEventView(BaseModel):
    id: str
    event_type: str
    intention_id: str | None = None
    activity_id: str | None = None
    artifact_id: str | None = None
    summary: str
    payload: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime


class AgentDeliveryOutboxView(BaseModel):
    id: str
    activity_id: str | None = None
    channel: str
    status: str
    privacy_level: str
    title: str
    messages: list[str] = Field(default_factory=list)
    artifact_share_url: str | None = None
    retry_count: int = 0
    last_error: str | None = None
    expires_at: datetime | None = None
    delivered_at: datetime | None = None
    created_at: datetime


class DiaryPerspectiveView(BaseModel):
    date_key: str
    headline: str
    paragraphs: list[str] = Field(default_factory=list)
    artifacts: list[dict[str, Any]] = Field(default_factory=list)
    stats_line: str = ""
    grounded_event_count: int = 0


class LivingAgentDiaryView(BaseModel):
    date_key: str
    your_day: DiaryPerspectiveView
    my_day: DiaryPerspectiveView
    our_story: DiaryPerspectiveView


class CompanionOnboardingRequest(BaseModel):
    identity_name: str = Field(default="咪咪", min_length=1, max_length=80)
    user_callname: str = Field(default="主人", min_length=1, max_length=64)
    persona_archetype: PersonaArchetype = "mischievous"
    relationship_mode: RelationshipMode = "pet"


class AgentDiaryEntryView(BaseModel):
    id: str
    day_number: int
    date_key: str
    weather: str
    mood_tags: list[str] = Field(default_factory=list)
    entry_kind: str
    title: str
    content: str
    illustration_kind: str
    illustration_svg: str | None = None
    related_artifact_id: str | None = None
    related_artifact_filename: str | None = None
    related_artifact_url: str | None = None
    created_at: datetime


class SocialReflectionRequest(BaseModel):
    user_message: str = Field(min_length=1, max_length=2000)
    kind: Literal["auto", "criticism", "praise", "boundary"] = "auto"
    prior_agreement: str | None = Field(default=None, max_length=400)


class CompanionInteractRequest(BaseModel):
    interaction_type: Literal["chat", "pet", "poke"] = "chat"
    message: str | None = Field(default=None, max_length=600)


class CompanionInteractResponse(BaseModel):
    reply: str
    avatar_action: str = "happy"
    tokens_used: int = 0
    state: LivingAgentStateView


class AgentEmotionEventView(BaseModel):
    id: str
    event_kind: str
    user_message_excerpt: str
    immediate_emotion: str
    mood_after: str
    understanding: str
    agreement_check: str
    lesson_learned: str
    behavior_policy_patch: str
    boundary_asserted: bool
    reply_draft: str
    diary_entry_id: str | None = None
    created_at: datetime


class LifeMemoirResponse(BaseModel):
    title: str
    filename: str
    artifact_id: str
    share_url: str
    chapters_count: int
    diary_entry: AgentDiaryEntryView
