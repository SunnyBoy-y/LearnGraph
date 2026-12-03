from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field


ReflectionPeriodType = Literal["daily", "weekly", "monthly"]
ReflectionStyle = Literal["gentle", "humorous_friend", "sharp", "professional"]
ReflectionStatus = Literal["ready", "insufficient_activity", "failed"]
ReflectionActivityLevel = Literal["empty", "light", "full"]
CandidateStatus = Literal["pending", "confirmed", "dismissed"]
ReflectionNarrativeForm = Literal[
    "observation",
    "essay",
    "letter",
    "comic_note",
    "sharp_review",
    "short_note",
    "magazine",
    "timeline_story",
]
ReflectionPerspective = Literal["you", "me", "us"]
ReflectionMemoryCategory = Literal[
    "short_term_state",
    "factual_memory",
    "long_term_preference",
    "shared_experience",
    "agent_experience",
    "behavior_strategy",
]
ReflectionShareChannel = Literal["wechat", "feishu"]

ReflectionJournalTheme = Literal[
    "paper",
    "editorial",
    "minimal",
    "warm_letter",
    "sketch",
]
ReflectionJournalLayout = Literal[
    "single_column",
    "editorial_split",
    "letter",
    "quiet_note",
    "timeline_focus",
]


class ReflectionDiaryBlock(BaseModel):
    """Flexible rich-media block inside a free-form generative personal journal."""

    id: str = ""
    kind: Literal[
        "prose",
        "illustration",
        "callout",
        "metrics_strip",
        "artifact_highlight",
        "diagram",
        "autonomous_plan",
        "strategy_proposal",
        "divider",
        "quote",
        "timeline",
        "chart",
        "two_column",
        "html_canvas",
        "magic_card",
    ]
    title: str = ""
    markdown: str = ""
    svg: str = ""
    html: str = ""
    caption: str = ""
    tone: str = "neutral"
    data: dict[str, Any] = Field(default_factory=dict)


class ReflectionJournalDocument(BaseModel):
    """AI-authored free-form journal document rendered on the generative canvas."""

    schema_version: int = 1
    title: str = ""
    subtitle: str = ""
    date_label: str = ""
    issue_label: str = ""
    theme: ReflectionJournalTheme = "paper"
    layout: ReflectionJournalLayout = "single_column"
    reading_note: str = ""
    content_blocks: list[ReflectionDiaryBlock] = Field(default_factory=list)


class ReflectionAutonomousIntentionView(BaseModel):
    """Grounded autonomous intention proposed or followed up by this diary."""

    id: str
    title: str
    motivation_note: str = ""
    kind: str = "explore_topic"
    topic_key: str = ""
    decision: str = "pending"
    permission_tier: str = "low_risk_private"
    estimated_tokens: int = 3000
    evidence_refs: list[str] = Field(default_factory=list)
    is_new: bool = True
    status_label: str = "待执行"


class ReflectionStrategyProposalView(BaseModel):
    """Behavioral strategy proposal backed by RSI EvolutionChangeSet."""

    changeset_id: str | None = None
    policy_key: str
    title: str
    summary: str
    executor_type: Literal["prompt", "action", "tool", "context", "schedule"] = "prompt"
    instruction_md: str = ""
    confidence: float = 0.72
    status: str = "validated"
    evidence_refs: list[str] = Field(default_factory=list)


class ReflectionContinuityRef(BaseModel):
    """Cross-day continuity pointer to prior diaries, unfinished intentions, or real agent runs."""

    ref_type: Literal["prior_diary", "unfinished_intention", "agent_activity"]
    ref_id: str
    date_label: str = ""
    title: str
    status: str = ""
    note: str = ""


class ReflectionEvidenceRef(BaseModel):
    session_id: str | None = None
    session_title: str | None = None
    message_id: str | None = None
    episode_id: str | None = None
    graph_id: str | None = None
    node_id: str | None = None
    node_title: str | None = None
    excerpt: str = ""
    occurred_at: str | None = None


class ReflectionFocusArea(BaseModel):
    label: str
    percentage: int = Field(ge=0, le=100)
    count: int = Field(default=0, ge=0)
    color_token: str = "slate"
    session_ids: list[str] = Field(default_factory=list)


class ReflectionTakeaway(BaseModel):
    title: str
    detail: str
    evidence_refs: list[ReflectionEvidenceRef] = Field(default_factory=list)


class ReflectionQuote(BaseModel):
    text: str
    speaker: Literal["user", "assistant"] = "user"
    context: str = ""
    evidence_ref: ReflectionEvidenceRef | None = None


class ReflectionMemorableMoment(BaseModel):
    title: str
    description: str
    evidence_ref: ReflectionEvidenceRef | None = None


class ReflectionKnowledgeNode(BaseModel):
    node_id: str
    graph_id: str | None = None
    title: str
    status: str = "touched"
    mastery_score: float | None = None


class ReflectionWeeklyLoop(BaseModel):
    topic: str
    occurrences: int = Field(default=2, ge=1)
    summary: str
    suggested_breakthrough: str = ""
    evidence_refs: list[ReflectionEvidenceRef] = Field(default_factory=list)


class ReflectionGoalDriftItem(BaseModel):
    goal_id: str | None = None
    goal_title: str
    alignment: Literal["aligned", "drifting", "stalled"] = "aligned"
    note: str


class ReflectionOnThisDay(BaseModel):
    period_key: str
    headline: str
    summary: str
    report_id: str | None = None


class ReflectionStats(BaseModel):
    discussed_topics: int = 0
    design_decisions: int = 0
    pending_validations: int = 0
    session_count: int = 0
    message_count: int = 0
    episode_count: int = 0
    knowledge_nodes_touched: int = 0


class ReflectionCandidateView(BaseModel):
    id: str
    report_id: str
    title: str
    content: str
    record_kind: str = "semantic_memory"
    memory_category: ReflectionMemoryCategory = "factual_memory"
    confidence: float = 0.72
    evidence_refs: list[ReflectionEvidenceRef] = Field(default_factory=list)
    conflict_summary: str | None = None
    status: CandidateStatus = "pending"
    confirmed_memory_id: str | None = None
    reviewed_at: datetime | None = None


class ReflectionReportSummaryView(BaseModel):
    id: str
    period_type: ReflectionPeriodType
    period_key: str
    period_start: datetime
    period_end: datetime
    style: ReflectionStyle
    status: ReflectionStatus
    activity_level: ReflectionActivityLevel
    headline: str
    summary: str
    focus_tags: list[str] = Field(default_factory=list)
    pending_candidate_count: int = 0
    revision: int = 1
    generated_at: datetime


class ReflectionReportDetailView(BaseModel):
    id: str
    period_type: ReflectionPeriodType
    period_key: str
    period_start: datetime
    period_end: datetime
    style: ReflectionStyle
    status: ReflectionStatus
    activity_level: ReflectionActivityLevel
    headline: str
    summary: str
    roast_text: str
    reflection_text: str
    letter_text: str = ""
    manual_notes_text: str = ""
    stats: ReflectionStats
    focus_areas: list[ReflectionFocusArea] = Field(default_factory=list)
    takeaways: list[ReflectionTakeaway] = Field(default_factory=list)
    daily_quote: ReflectionQuote | None = None
    memorable_moment: ReflectionMemorableMoment | None = None
    knowledge_footprint: list[ReflectionKnowledgeNode] = Field(default_factory=list)
    weekly_loops: list[ReflectionWeeklyLoop] = Field(default_factory=list)
    on_this_day: list[ReflectionOnThisDay] = Field(default_factory=list)
    goal_drift: list[ReflectionGoalDriftItem] = Field(default_factory=list)
    evidence_refs: list[ReflectionEvidenceRef] = Field(default_factory=list)
    source_session_ids: list[str] = Field(default_factory=list)
    candidates: list[ReflectionCandidateView] = Field(default_factory=list)
    suggested_followups: list[str] = Field(default_factory=list)
    generation_source: str = "ai"
    author_name: str = ""
    author_badge: str = ""
    author_signature: str = ""
    narrative_form: ReflectionNarrativeForm = "observation"
    perspectives_used: list[ReflectionPerspective] = Field(default_factory=list)
    blocks: list[ReflectionDiaryBlock] = Field(default_factory=list)
    journal_document: ReflectionJournalDocument | None = None
    autonomous_intentions: list[ReflectionAutonomousIntentionView] = Field(default_factory=list)
    strategy_proposals: list[ReflectionStrategyProposalView] = Field(default_factory=list)
    continuity_refs: list[ReflectionContinuityRef] = Field(default_factory=list)
    share_snippet: str = ""
    revision: int = 1
    generated_at: datetime


class ReflectionStylePresetView(BaseModel):
    id: ReflectionStyle
    label: str
    badge: str | None = None
    description: str
    preview: str


class ReflectionPreferenceView(BaseModel):
    auto_enabled: bool = False
    generation_time: str = "22:00"
    timezone_name: str = "Asia/Shanghai"
    default_style: ReflectionStyle = "humorous_friend"
    memory_feedback_enabled: bool = True
    excluded_session_ids: list[str] = Field(default_factory=list)
    style_presets: list[ReflectionStylePresetView] = Field(default_factory=list)


class ReflectionPreferenceUpdateRequest(BaseModel):
    auto_enabled: bool | None = None
    generation_time: str | None = Field(default=None, pattern=r"^\d{2}:\d{2}$")
    timezone_name: str | None = Field(default=None, min_length=1, max_length=80)
    default_style: ReflectionStyle | None = None
    memory_feedback_enabled: bool | None = None
    excluded_session_ids: list[str] | None = Field(default=None, max_length=200)


class ReflectionGenerateRequest(BaseModel):
    period_type: ReflectionPeriodType = "daily"
    period_key: str | None = Field(default=None, max_length=32)
    style: ReflectionStyle | None = None
    manual_notes: str | None = Field(default=None, max_length=8000)
    force: bool = False


class ReflectionNotesUpdateRequest(BaseModel):
    manual_notes: str = Field(default="", max_length=8000)
    regenerate: bool = False


class ReflectionCandidatesConfirmRequest(BaseModel):
    candidate_ids: list[str] = Field(min_length=1, max_length=50)


class ReflectionCandidatesConfirmResponse(BaseModel):
    confirmed_ids: list[str]
    created_memory_ids: list[str]
    report: ReflectionReportDetailView


class ReflectionCalendarDayView(BaseModel):
    date: str  # YYYY-MM-DD
    has_report: bool = False
    report_id: str | None = None
    status: ReflectionStatus | None = None
    activity_level: ReflectionActivityLevel | None = None
    headline: str = ""
    focus_tags: list[str] = Field(default_factory=list)


class ReflectionCalendarResponse(BaseModel):
    year: int
    month: int
    days: list[ReflectionCalendarDayView] = Field(default_factory=list)
    recent_reports: list[ReflectionReportSummaryView] = Field(default_factory=list)


class ReflectionTimelineItemView(BaseModel):
    id: str
    period_type: ReflectionPeriodType
    period_key: str
    date_label: str
    headline: str
    summary: str
    highlights: list[str] = Field(default_factory=list)
    knowledge_nodes: list[str] = Field(default_factory=list)
    confirmed_memories_count: int = 0
    status: ReflectionStatus = "ready"


class ReflectionTimelineResponse(BaseModel):
    items: list[ReflectionTimelineItemView] = Field(default_factory=list)


class ReflectionFollowupRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=4000)


class ReflectionFollowupResponse(BaseModel):
    session_id: str
    title: str
    initial_prompt: str


class ReflectionShareRequest(BaseModel):
    channel: ReflectionShareChannel = "wechat"
    custom_text: str | None = Field(default=None, max_length=2000)


class ReflectionShareResponse(BaseModel):
    channel: ReflectionShareChannel
    status: Literal["sent", "queued", "channel_not_ready"]
    delivered_text: str
    detail: str = ""


class ReflectionStrategyActionResponse(BaseModel):
    changeset_id: str
    status: str
    report: ReflectionReportDetailView
