export type ExecutorType = 'prompt' | 'action' | 'tool' | 'context' | 'schedule'
export type PolicyScope = 'global_preference' | 'contextual_rule' | 'exception_override'
export type PolicyEnforcement = 'soft' | 'preferred' | 'strict'
export type PolicyLifecycle = 'candidate' | 'shadow' | 'active' | 'review' | 'retired'

export interface BehavioralSignalItem {
  id: string
  event_type: string
  observed_action: string
  context: Record<string, unknown>
  related_event_ids: string[]
  metadata: Record<string, unknown>
  occurred_at: string
}

export interface BehaviorPolicyItem {
  id: string
  policy_key: string
  title: string
  summary: string
  executor_type: ExecutorType
  policy_scope: PolicyScope
  enforcement: PolicyEnforcement
  specificity: number
  condition: Record<string, unknown>
  exception: Record<string, unknown>
  action_spec: Record<string, unknown>
  instruction_md: string
  lifecycle_status: PolicyLifecycle
  version: number
  confidence: number
  support_count: number
  counter_count: number
  hypothesis: string
  positive_signals: string[]
  negative_signals: string[]
  evidence_refs: string[]
  shadow_prediction_count: number
  source: string
  last_matched_at?: string | null
  last_reviewed_at?: string | null
  updated_at: string
}

export interface EvolutionPatchItem {
  id: string
  change_set_id: string
  order_index: number
  target_type: 'behavior_policy' | 'memory' | 'schedule' | 'skill' | 'persona' | 'initiative'
  target_id: string
  base_version: number
  operation: string
  changes: Record<string, unknown>
  reason: string
  confidence: number
  status: string
  error_message?: string | null
  created_at: string
}

export interface EvolutionChangeSetItem {
  id: string
  title: string
  summary: string
  rationale: string
  status: string
  source: string
  evidence_refs: string[]
  validation_report: Record<string, unknown>
  tokens_used: number
  applied_at?: string | null
  rolled_back_at?: string | null
  created_at: string
  patches: EvolutionPatchItem[]
}

export interface GrowthOverviewData {
  days_together: number
  active_policy_count: number
  shadow_policy_count: number
  review_policy_count: number
  evolved_skill_count: number
  autonomous_schedule_count: number
  applied_evolution_count: number
  observed_signal_count: number
  policies: BehaviorPolicyItem[]
  recent_changesets: EvolutionChangeSetItem[]
  recent_signals: BehavioralSignalItem[]
}

export interface PolicyResolvePreviewPayload {
  user_message: string
  channel?: string
  task_type?: string | null
  urgency?: string | null
  is_studying?: boolean
  explicit_detail_requested?: boolean
  hour_of_day?: number | null
}

export interface PolicyMatchItem {
  policy_id: string
  policy_key: string
  title: string
  executor_type: ExecutorType
  lifecycle_status: PolicyLifecycle
  score: number
  specificity: number
  enforcement: PolicyEnforcement
  reason: string
  action_spec: Record<string, unknown>
  instruction_md: string
}

export interface PolicyResolvePreviewResult {
  detected_context: Record<string, unknown>
  active_matches: PolicyMatchItem[]
  shadow_matches: PolicyMatchItem[]
  suppressed_conflicts: Array<{ policy_key: string; title: string; reason: string }>
  prompt_block: string
}

export interface DreamingRunResult {
  ran: boolean
  reason: string
  signals_analyzed: number
  changesets_created: number
  changesets_applied: number
  policies_consolidated: number
  changesets: EvolutionChangeSetItem[]
}
