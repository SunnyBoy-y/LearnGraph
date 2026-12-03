export type CompanionStyle = 'gentle' | 'humorous' | 'sharp'
export type ProactiveFrequency = 'quiet' | 'natural' | 'lively'
export type ActivityFeedbackKind = 'liked' | 'too_noisy' | 'want_more' | 'not_relevant'
export type RelationshipMode = 'family' | 'friend' | 'pet' | 'assistant'
export type PersonaArchetype = 'mischievous' | 'gentle_observer' | 'tsundere_cat' | 'explorer'
export type SurpriseOccasion =
  | 'auto'
  | 'birthday'
  | 'milestone'
  | 'study_streak'
  | 'repeated_idea'
  | 'new_tech'
  | 'anniversary_100'
  | 'playful_universe'
  | 'ordinary_day'

export interface AffectStateView {
  mood: string
  curiosity: number
  energy: number
  humor: number
  social_initiative: number
  tendency_label: string
  tendency_monologue: string
  last_trigger: string
  updated_at?: string | null
}

export interface LivingAgentTodayStats {
  activities_today: number
  explorations_today: number
  discoveries_today: number
  gifts_total: number
  tokens_used_today: number
  daily_token_budget: number
  runs_today: number
  daily_run_limit: number
  proactive_sent_today: number
  daily_proactive_limit: number
  verified_deliveries_today?: number
  cost_per_delivery_tokens?: number
  token_accounting_mode?: string
}

export interface LivingAgentInterest {
  topic: string
  origin?: 'self' | 'user' | string
  stage?: 'exploring' | 'occasional' | 'saturated' | 'dropped' | string
  note?: string
  source?: string
  weight?: number
  novelty?: number
  explore_streak?: number
  mentions?: number
  updated_at?: string
}

export interface LivingAgentChannelInfo {
  provider?: string
  configured?: boolean
  bound?: boolean
  can_send?: boolean
  reason?: string | null
  session_expired?: boolean
  has_context_token?: boolean
}

export interface LivingAgentState {
  id: string
  workspace_id: string
  user_id: string
  is_default?: boolean
  avatar_color?: string
  bound_channels?: string[]
  identity_name: string
  user_callname?: string
  relationship_mode?: RelationshipMode | string
  persona_archetype: string
  companion_style: CompanionStyle
  born_at?: string | null
  days_alive?: number
  onboarding_completed?: boolean
  bio_text?: string
  enabled: boolean
  autonomy_exploration_enabled: boolean
  autonomy_gifts_enabled: boolean
  contextual_creativity_enabled?: boolean
  autonomy_reflection_enabled: boolean
  proactive_frequency: ProactiveFrequency
  allowed_channels: Array<'wechat' | 'feishu'>
  quiet_hours_start: string
  quiet_hours_end: string
  timezone_name: string
  daily_token_budget: number
  daily_run_limit: number
  daily_proactive_limit: number
  current_status: string
  status_note: string
  avatar_motion_state?: 'idle' | 'curious' | 'sleeping' | 'happy' | 'focusing' | 'shy' | string
  affect: AffectStateView
  current_interests: LivingAgentInterest[]
  active_intention_ids?: string[]
  behavior_policies?: Array<{ policy: string; source_kind?: string; created_at?: string }>
  state_version?: number
  special_dates: {
    birthday?: string | null
    first_met_date?: string | null
    milestones?: Array<Record<string, unknown>>
  }
  today_stats: LivingAgentTodayStats
  channel_status: {
    available?: boolean
    reason?: string
    channels?: Record<string, LivingAgentChannelInfo>
  }
  outbox_pending_count?: number
  profile_counts?: {
    diaries?: number
    drawings?: number
    gifts?: number
    explorations?: number
    shared_memories?: number
  }
  last_signal_at?: string | null
  last_signal_reason?: string
  last_heartbeat_at?: string | null
  last_reflection_at?: string | null
  last_proactive_at?: string | null
  next_wake_at?: string | null
}

export interface CompanionInteractResponse {
  reply: string
  avatar_action: string
  tokens_used: number
  state: LivingAgentState
}

export interface AgentIdentitySummary {
  id: string
  identity_name: string
  avatar_color: string
  is_default: boolean
  user_callname: string
  relationship_mode: RelationshipMode | string
  persona_archetype: PersonaArchetype | string
  companion_style: CompanionStyle | string
  bio_text: string
  enabled: boolean
  current_status: string
  bound_channels: string[]
  created_at?: string | null
}

export interface AgentIdentityCreatePayload {
  identity_name: string
  avatar_color?: string
  user_callname?: string
  relationship_mode?: RelationshipMode
  persona_archetype?: PersonaArchetype
  companion_style?: CompanionStyle
  bio_text?: string
  proactive_frequency?: ProactiveFrequency
}

export interface LivingAgentSettingsPatch {
  identity_name?: string
  user_callname?: string
  relationship_mode?: RelationshipMode
  persona_archetype?: PersonaArchetype
  bio_text?: string
  onboarding_completed?: boolean
  companion_style?: CompanionStyle
  enabled?: boolean
  autonomy_exploration_enabled?: boolean
  autonomy_gifts_enabled?: boolean
  contextual_creativity_enabled?: boolean
  autonomy_reflection_enabled?: boolean
  proactive_frequency?: ProactiveFrequency
  allowed_channels?: Array<'wechat' | 'feishu'>
  quiet_hours_start?: string
  quiet_hours_end?: string
  timezone_name?: string
  daily_token_budget?: number
  daily_run_limit?: number
  daily_proactive_limit?: number
  birthday?: string
  add_interest?: string
}

export interface AgentActivityLogItem {
  id: string
  intention_id?: string | null
  activity_type: string
  title: string
  summary: string
  detail: Record<string, unknown>
  channel_delivered: string
  delivery_status: string
  delivery_error?: string | null
  proactive_message_text?: string | null
  artifact_id?: string | null
  artifact_version_id?: string | null
  artifact_filename?: string | null
  artifact_share_url?: string | null
  artifact_origin: string
  gift_occasion?: string | null
  tokens_used: number
  affect_snapshot: Record<string, unknown>
  user_feedback?: ActivityFeedbackKind | null
  user_feedback_note?: string | null
  feedback_at?: string | null
  created_at: string
}

export interface AgentIntentionItem {
  id: string
  origin?: string
  motivation_type?: string
  kind: string
  title: string
  motivation: string
  topic_key: string
  value_score: number
  novelty_score: number
  relevance_score: number
  estimated_tokens: number
  permission_tier: string
  decision: string
  decision_reason: string
  source_event_type: string
  evidence_refs?: string[]
  checkpoint?: Record<string, unknown>
  artifact_refs?: string[]
  delivery_policy?: string
  expires_at?: string | null
  cooldown_until?: string | null
  executed_at?: string | null
  created_at: string
}

export interface AgentAutobiographicalMemoryItem {
  id: string
  memory_scope: 'autobiographical' | 'shared_experience' | string
  privacy_level: 'personal' | 'work_safe' | string
  category: string
  title: string
  content: string
  related_activity_id?: string | null
  related_artifact_id?: string | null
  user_reaction?: string | null
  salience: number
  occurred_at: string
}

export interface HeartbeatTriggerResult {
  woke: boolean
  gate_reason: string
  activity?: AgentActivityLogItem | null
  evaluated_intentions: AgentIntentionItem[]
  state: LivingAgentState
}

export interface SurpriseTriggerResult {
  activity: AgentActivityLogItem
  state: LivingAgentState
}

export interface DiaryPerspective {
  date_key: string
  headline: string
  paragraphs: string[]
  artifacts: Array<{
    id?: string
    title?: string
    filename?: string
    share_url?: string
    origin?: string
    delivered?: boolean
  }>
  stats_line: string
  grounded_event_count: number
}

export interface LivingAgentDiary {
  date_key: string
  your_day: DiaryPerspective
  my_day: DiaryPerspective
  our_story: DiaryPerspective
}

export interface AgentActivityEventItem {
  id: string
  event_type: string
  intention_id?: string | null
  activity_id?: string | null
  artifact_id?: string | null
  summary: string
  payload: Record<string, unknown>
  created_at: string
}

export interface AgentDiaryEntryItem {
  id: string
  day_number: number
  date_key: string
  weather: string
  mood_tags: string[]
  entry_kind: string
  title: string
  content: string
  illustration_kind: string
  illustration_svg?: string | null
  related_artifact_id?: string | null
  related_artifact_filename?: string | null
  related_artifact_url?: string | null
  created_at: string
}

export interface AgentEmotionEventItem {
  id: string
  event_kind: string
  user_message_excerpt: string
  immediate_emotion: string
  mood_after: string
  understanding: string
  agreement_check: string
  lesson_learned: string
  behavior_policy_patch: string
  boundary_asserted: boolean
  reply_draft: string
  diary_entry_id?: string | null
  created_at: string
}

export interface LifeMemoirResponse {
  title: string
  filename: string
  artifact_id: string
  share_url: string
  chapters_count: number
  diary_entry: AgentDiaryEntryItem
}
