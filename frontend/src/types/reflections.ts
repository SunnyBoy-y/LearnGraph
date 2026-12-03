export type ReflectionPeriodType = "daily" | "weekly" | "monthly";
export type ReflectionStyle = "gentle" | "humorous_friend" | "sharp" | "professional";
export type ReflectionStatus = "ready" | "insufficient_activity" | "failed";
export type ReflectionActivityLevel = "empty" | "light" | "full";
export type ReflectionCandidateStatus = "pending" | "confirmed" | "dismissed";
export type ReflectionNarrativeForm =
  | "observation"
  | "essay"
  | "letter"
  | "comic_note"
  | "sharp_review"
  | "short_note"
  | "magazine"
  | "timeline_story";
export type ReflectionPerspective = "you" | "me" | "us";
export type ReflectionMemoryCategory =
  | "short_term_state"
  | "factual_memory"
  | "long_term_preference"
  | "shared_experience"
  | "agent_experience"
  | "behavior_strategy";
export type ReflectionShareChannel = "wechat" | "feishu";

export type ReflectionJournalTheme =
  | "paper"
  | "editorial"
  | "minimal"
  | "warm_letter"
  | "sketch";

export type ReflectionJournalLayout =
  | "single_column"
  | "editorial_split"
  | "letter"
  | "quiet_note"
  | "timeline_focus";

export type ReflectionDiaryBlockKind =
  | "prose"
  | "illustration"
  | "callout"
  | "metrics_strip"
  | "artifact_highlight"
  | "diagram"
  | "autonomous_plan"
  | "strategy_proposal"
  | "divider"
  | "quote"
  | "timeline"
  | "chart"
  | "two_column"
  | "html_canvas"
  | "magic_card";

export interface ReflectionDiaryBlock {
  id: string;
  kind: ReflectionDiaryBlockKind;
  title?: string;
  markdown?: string;
  svg?: string;
  html?: string;
  caption?: string;
  tone?: string;
  data?: Record<string, unknown>;
}

export interface ReflectionJournalDocument {
  schema_version?: number;
  title: string;
  subtitle?: string;
  date_label?: string;
  issue_label?: string;
  theme?: ReflectionJournalTheme;
  layout?: ReflectionJournalLayout;
  reading_note?: string;
  content_blocks: ReflectionDiaryBlock[];
}

export interface ReflectionAutonomousIntention {
  id: string;
  title: string;
  motivation_note: string;
  kind: string;
  topic_key: string;
  decision: string;
  permission_tier: string;
  estimated_tokens: number;
  evidence_refs: string[];
  is_new: boolean;
  status_label: string;
}

export interface ReflectionStrategyProposal {
  changeset_id?: string | null;
  policy_key: string;
  title: string;
  summary: string;
  executor_type: "prompt" | "action" | "tool" | "context" | "schedule";
  instruction_md: string;
  confidence: number;
  status: string;
  evidence_refs: string[];
}

export interface ReflectionContinuityRef {
  ref_type: "prior_diary" | "unfinished_intention" | "agent_activity";
  ref_id: string;
  date_label: string;
  title: string;
  status: string;
  note: string;
}

export interface ReflectionEvidenceRef {
  session_id?: string | null;
  session_title?: string | null;
  message_id?: string | null;
  episode_id?: string | null;
  graph_id?: string | null;
  node_id?: string | null;
  node_title?: string | null;
  excerpt: string;
  occurred_at?: string | null;
}

export interface ReflectionFocusArea {
  label: string;
  percentage: number;
  count: number;
  color_token: string;
  session_ids: string[];
}

export interface ReflectionTakeaway {
  title: string;
  detail: string;
  evidence_refs: ReflectionEvidenceRef[];
}

export interface ReflectionQuote {
  text: string;
  speaker: "user" | "assistant";
  context: string;
  evidence_ref?: ReflectionEvidenceRef | null;
}

export interface ReflectionMemorableMoment {
  title: string;
  description: string;
  evidence_ref?: ReflectionEvidenceRef | null;
}

export interface ReflectionKnowledgeNode {
  node_id: string;
  graph_id?: string | null;
  title: string;
  status: string;
  mastery_score?: number | null;
}

export interface ReflectionWeeklyLoop {
  topic: string;
  occurrences: number;
  summary: string;
  suggested_breakthrough: string;
  evidence_refs: ReflectionEvidenceRef[];
}

export interface ReflectionGoalDriftItem {
  goal_id?: string | null;
  goal_title: string;
  alignment: "aligned" | "drifting" | "stalled";
  note: string;
}

export interface ReflectionOnThisDay {
  period_key: string;
  headline: string;
  summary: string;
  report_id?: string | null;
}

export interface ReflectionStats {
  discussed_topics: number;
  design_decisions: number;
  pending_validations: number;
  session_count: number;
  message_count: number;
  episode_count: number;
  knowledge_nodes_touched: number;
}

export interface ReflectionCandidate {
  id: string;
  report_id: string;
  title: string;
  content: string;
  record_kind: string;
  memory_category?: ReflectionMemoryCategory;
  confidence: number;
  evidence_refs: ReflectionEvidenceRef[];
  conflict_summary?: string | null;
  status: ReflectionCandidateStatus;
  confirmed_memory_id?: string | null;
  reviewed_at?: string | null;
}

export interface ReflectionReportSummary {
  id: string;
  period_type: ReflectionPeriodType;
  period_key: string;
  period_start: string;
  period_end: string;
  style: ReflectionStyle;
  status: ReflectionStatus;
  activity_level: ReflectionActivityLevel;
  headline: string;
  summary: string;
  focus_tags: string[];
  pending_candidate_count: number;
  revision: number;
  generated_at: string;
}

export interface ReflectionReportDetail {
  id: string;
  period_type: ReflectionPeriodType;
  period_key: string;
  period_start: string;
  period_end: string;
  style: ReflectionStyle;
  status: ReflectionStatus;
  activity_level: ReflectionActivityLevel;
  headline: string;
  summary: string;
  roast_text: string;
  reflection_text: string;
  letter_text: string;
  manual_notes_text: string;
  stats: ReflectionStats;
  focus_areas: ReflectionFocusArea[];
  takeaways: ReflectionTakeaway[];
  daily_quote?: ReflectionQuote | null;
  memorable_moment?: ReflectionMemorableMoment | null;
  knowledge_footprint: ReflectionKnowledgeNode[];
  weekly_loops: ReflectionWeeklyLoop[];
  on_this_day: ReflectionOnThisDay[];
  goal_drift: ReflectionGoalDriftItem[];
  evidence_refs: ReflectionEvidenceRef[];
  source_session_ids: string[];
  candidates: ReflectionCandidate[];
  suggested_followups: string[];
  generation_source: string;
  author_name?: string;
  author_badge?: string;
  author_signature?: string;
  narrative_form?: ReflectionNarrativeForm;
  perspectives_used?: ReflectionPerspective[];
  blocks?: ReflectionDiaryBlock[];
  journal_document?: ReflectionJournalDocument | null;
  autonomous_intentions?: ReflectionAutonomousIntention[];
  strategy_proposals?: ReflectionStrategyProposal[];
  continuity_refs?: ReflectionContinuityRef[];
  share_snippet?: string;
  revision: number;
  generated_at: string;
}

export interface ReflectionStylePreset {
  id: ReflectionStyle;
  label: string;
  badge?: string | null;
  description: string;
  preview: string;
}

export interface ReflectionPreference {
  auto_enabled: boolean;
  generation_time: string;
  timezone_name: string;
  default_style: ReflectionStyle;
  memory_feedback_enabled: boolean;
  excluded_session_ids: string[];
  style_presets: ReflectionStylePreset[];
}

export interface ReflectionPreferenceUpdate {
  auto_enabled?: boolean;
  generation_time?: string;
  timezone_name?: string;
  default_style?: ReflectionStyle;
  memory_feedback_enabled?: boolean;
  excluded_session_ids?: string[];
}

export interface ReflectionGenerateRequest {
  period_type: ReflectionPeriodType;
  period_key?: string | null;
  style?: ReflectionStyle | null;
  manual_notes?: string | null;
  force?: boolean;
}

export interface ReflectionCalendarDay {
  date: string;
  has_report: boolean;
  report_id?: string | null;
  status?: ReflectionStatus | null;
  activity_level?: ReflectionActivityLevel | null;
  headline: string;
  focus_tags: string[];
}

export interface ReflectionCalendarResponse {
  year: number;
  month: number;
  days: ReflectionCalendarDay[];
  recent_reports: ReflectionReportSummary[];
}

export interface ReflectionTimelineItem {
  id: string;
  period_type: ReflectionPeriodType;
  period_key: string;
  date_label: string;
  headline: string;
  summary: string;
  highlights: string[];
  knowledge_nodes: string[];
  confirmed_memories_count: number;
  status: ReflectionStatus;
}

export interface ReflectionTimelineResponse {
  items: ReflectionTimelineItem[];
}

export interface ReflectionCandidatesConfirmResponse {
  confirmed_ids: string[];
  created_memory_ids: string[];
  report: ReflectionReportDetail;
}

export interface ReflectionFollowupResponse {
  session_id: string;
  title: string;
  initial_prompt: string;
}

export interface ReflectionShareResponse {
  channel: ReflectionShareChannel;
  status: "sent" | "queued" | "channel_not_ready";
  delivered_text: string;
  detail: string;
}

export interface ReflectionStrategyActionResponse {
  changeset_id: string;
  status: string;
  report: ReflectionReportDetail;
}
