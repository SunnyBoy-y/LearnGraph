import type { IsoDateTime, UnknownRecord } from './common'
import type { DeleteImpact } from './workflow'
import type { WorkspaceContextSnapshot } from './node-resources'

export type MessagePartType =
  | 'acknowledgement'
  | 'text'
  | 'reasoning_summary'
  | 'reasoning_content'
  | 'agent_step'
  | 'tool_call'
  | 'source_list'
  | 'attachment'
  | 'document_selection'
  | 'selection_quote'
  | 'image'
  | 'sticker'
  | 'graph_context'
  | 'quiz'
  | 'chart'
  | 'svg'
  | 'ui'
  | 'widget'
  | 'sandbox'
  | 'sandbox_artifact'
  | 'subapp_artifact'
  | 'subapp_event'
  | 'sandbox_status'
  | 'subagent_task'
  | 'skill_trigger'
  | 'component'
  | 'magic_card'
  | 'user_confirmation'
  | 'fetch_authorization'
  | 'fetch_setup_notice'
  | 'graph_progress'
  | 'egress_authorization'
  | 'error'

export type MessagePartStatus = 'pending' | 'streaming' | 'completed' | 'failed'

export interface MessagePart {
  id: string
  type: MessagePartType
  status: MessagePartStatus
  content?: string | null
  content_delta?: string
  sequence?: number
  data?: UnknownRecord
}

/** Sub-agent lifecycle data embedded in a subagent_task message part. */
export interface SubagentTaskPartData {
  task_id: string
  plan_id?: string
  title: string
  role_key: string
  /** Real sub-agent status (QUEUED/RUNNING/FINALIZING/SUCCEEDED/PARTIAL/FAILED/TIMED_OUT/CANCELLED/INTERRUPTED). */
  status: string
  status_reason?: string | null
  progress_summary?: string
  rounds?: number
  started_at?: string
  updated_at?: string
  finished_at?: string
  deliverables?: {
    summary?: string
    artifact_count?: number
    files?: Array<{ path: string; file_id?: string }>
  }
  error?: { error_class?: string; error_message?: string; retryable?: boolean }
  parent_disposition?: 'pending' | 'adopting' | 'adopted' | 'rejected' | 'adjusted'
  attempt?: number
}

export interface SessionCreateRequest {
  teach_back?: boolean
  resume_teach_back?: boolean
  teach_back_instruction?: string
  teach_back_files?: string[]
  title?: string
  goal_id?: string | null
  graph_id?: string | null
  current_node_id?: string | null
  project_id?: string | null
  /** Nest under a parent conversation (e.g. 划词解释). */
  parent_session_id?: string | null
  session_kind?: 'main' | 'concept_branch' | 'side' | 'standalone' | 'agent'
  memory_enabled?: boolean
  reference_session_id?: string
}

export interface SessionUpdateRequest {
  title?: string
  pinned?: boolean
  goal_id?: string | null
  graph_id?: string | null
  /** The graph node used as the persistent context for this conversation. */
  current_node_id?: string | null
}

export interface SessionAutoTitleRequest {
  source_message_id: string
  expected_title: string
  provider_id?: string
  model_id?: string
}

export interface SessionActivitySummaryRequest {
  /** Optimistic-lock: the title the caller believes is currently persisted. */
  expected_title: string
  /** Optional; points at the first completed local user message. */
  source_message_id?: string
  provider_id?: string
  model_id?: string
}

export interface DictationCleanupRequest {
  text: string
  context?: string
  provider_id?: string
  model_id?: string
}

export interface DictationCleanupResult {
  text: string
}

export interface Session {
  id: string
  workspace_id: string
  title: string
  goal_id: string | null
  graph_id: string | null
  current_node_id?: string | null
  project_id: string | null
  parent_session_id: string | null
  source_message_id: string | null
  memory_enabled: boolean
  pinned: boolean
  model_snapshot: UnknownRecord
  status: string
  closed_at: IsoDateTime | null
  archived_at: IsoDateTime | null
  session_kind: 'main' | 'concept_branch' | 'side' | 'standalone' | 'agent'
  writeback_policy: 'normal' | 'manual_only'
  context_capsule: UnknownRecord
  /**
   * LLM-generated one-line "learning event" description for the dashboard
   * activity view (e.g. "弄懂数据库中范式的意义"). Null when the model
   * provider was unavailable or the session predates summary generation.
   * The activity view falls back to {@link Session.title} when this is null.
   */
  activity_summary: string | null
  created_at: IsoDateTime
  /** Last activity (message / rename / pin). Used for sidebar recency sort. */
  updated_at: IsoDateTime
}

export interface ConceptBranchCreateRequest {
  title: string
  source_message_id?: string | null
  document_selection: DocumentSelectionContext
  selected_sentence?: string
  surrounding_text?: string
  source_title?: string
  current_node_id?: string | null
  relevant_parent_message_ids?: string[]
}

export interface SessionBatchDeleteImpact extends DeleteImpact {
  resource_type: 'session_batch'
  session_ids: string[]
}

export interface SessionBatchDeleteResult {
  status: 'deleted'
  deleted_session_ids: string[]
  deleted_count: number
  impacts: DeleteImpact['impacts']
}

export interface SuggestedPrompt {
  id: string
  content: string
  display_text?: string | null
}

export interface SuggestedPromptRequest {
  response_locale?: 'zh-CN' | 'en-US'
  anchor_message_id: string | null
  anchor_message_version_id?: string | null
  provider_id?: string
  model_id?: string
  count?: 2 | 3
}

export interface SuggestedPromptBatch {
  id: string
  session_id: string
  anchor_message_id: string | null
  anchor_message_version_id: string | null
  prompts: SuggestedPrompt[]
  provider_trace: UnknownRecord
  memory_used: boolean
  generated_at: IsoDateTime
  cached: boolean
}

export interface MessageSelectionContext {
  source_message_id: string
  selected_text: string
  prefix: string
  suffix: string
}

export interface DocumentSelectionContext {
  file_id: string
  document_revision_id: string
  /** Best-effort anchor; omitted when the selection cannot be resolved to a single chunk. */
  chunk_id?: string | null
  locator: UnknownRecord
  selected_text: string
  selected_text_hash: string
}

export interface MessageCreateRequest {
  practice?: import("./practice").PracticeContext;
  timezone_name?: string
  queued_turn_token?: string
  response_locale?: 'zh-CN' | 'en-US'
  content: string
  require_stream_svg?: boolean
  sticker_ids?: string[]
  ui_action?: import('@/lib/stream-ui').UIActionRequest
  /** Defaults to text for older callers; chat always sends this explicitly. */
  generation_mode?: 'text' | 'image'
  /** OpenAI Images output dimensions; auto lets the image model choose. */
  image_size?: 'auto' | '2048x2048' | '2048x1152' | '1152x2048' | '1536x1152' | '1152x1536'
  /** Existing workspace images sent to gpt-image-2 /images/edits. */
  source_file_ids?: string[]
  parent_message_id?: string | null
  node_ids?: string[]
  file_ids?: string[]
  document_selection?: DocumentSelectionContext
  workspace_context?: WorkspaceContextSnapshot | null
  /** Exact workspace-scoped provider selected in the chat composer. */
  provider_id?: string
  model_id?: string
  thinking_mode?: 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /** Enables the server-side, provider-native tool loop. */
  agent_mode?: boolean
  /** Activates the Goal-planning Agent Skill for this turn. Requires agent_mode. */
  goal_mode?: boolean
  /** Reserved for server-driven sub-application events; normal chat sends "normal". */
  message_kind?: 'normal' | 'subapp_event'
  /** Required when message_kind is subapp_event; only the backend worker may use it. */
  subapp_event_id?: string
  search_route?: 'disabled' | 'model_native' | 'external' | 'local' | 'auto'
  web_search?: boolean
  allowed_domains?: string[]
  graph_action?: 'none' | 'propose_create' | 'propose_update'
  graph_id?: string | null
  selection_context?: MessageSelectionContext
  conversation_reference?: { session_id: string; message_ids: string[] }
}

export interface MessageRetryRequest {
  /** Edit this user message and replace its answer in the same conversation. */
  edited_content?: string
  response_locale?: 'zh-CN' | 'en-US'
  require_stream_svg?: boolean
  provider_id?: string
  model_id?: string
  thinking_mode?: MessageCreateRequest['thinking_mode']
  /** Explicitly selects Agent mode for the replacement answer. */
  agent_mode?: boolean
  search_route?: MessageCreateRequest['search_route']
  web_search?: boolean
  allowed_domains?: string[]
}

export interface ConversationGraphNodeChange {
  ref: string
  change: 'add' | 'update'
  node_id: string | null
  label: string
  description: string
  node_type: 'root' | 'concept' | 'practice' | 'assessment'
  rationale: string
}

export interface ConversationGraphEdgeChange {
  source_ref: string
  target_ref: string
  relation: 'contains' | 'prerequisite' | 'related' | 'contrast' | 'application' | 'analogy'
  rationale: string
}

export interface ConversationGraphProposal {
  graph_title: string
  summary: string
  nodes: ConversationGraphNodeChange[]
  edges: ConversationGraphEdgeChange[]
}

export interface GraphChangeSet {
  id: string
  workspace_id: string
  session_id: string
  goal_id: string
  graph_id: string | null
  source_user_message_id: string
  source_assistant_message_id: string
  mode: 'create' | 'update'
  status: 'proposed' | 'confirmed' | 'rejected' | 'undone'
  base_revision: number
  confirmed_revision: number | null
  proposal: ConversationGraphProposal
  result: UnknownRecord
  provider_trace: UnknownRecord
  reviewed_by: string | null
  reviewed_at: IsoDateTime | null
  rejection_reason: string
  created_at: IsoDateTime
  updated_at: IsoDateTime
}

export interface Message {
  id: string
  workspace_id: string
  session_id: string
  parent_message_id: string | null
  role: string
  version: number
  status: string
  content: string
  parts: MessagePart[]
  provider_trace: UnknownRecord
  created_at: IsoDateTime
  /** Frontend-only transient: final-answer boundary received from the live
   *  `answer.started` SSE event. Never part of the REST payload; after history
   *  load it is re-derived from part marks + provider_trace. */
  finalAnswerStarted?: {
    finalPartId?: string
    boundarySequence?: number
    thinkingDurationMs?: number
  }
}

/** Windowed list response from GET /sessions/{id}/messages. */
export interface MessageListPage {
  items: Message[]
  has_more_before: boolean
  oldest_id: string | null
  newest_id: string | null
  total_count: number
}

export interface MessageVersion {
  id: string
  message_id: string
  version: number
  status: string
  provider_trace: UnknownRecord
  created_at: IsoDateTime
  updated_at: IsoDateTime
}

export interface MessageSnapshot extends Message {
  message_version_id: string
  last_event_id: string | null
  last_sequence: number
  updated_at: IsoDateTime
}

export interface BranchSessionRequest {
  title?: string
}

export interface SessionCompaction {
  id: string
  session_id: string
  last_message_id: string
  turn_count: number
  message_count: number
  summary: string
}

/** 会话上下文用量估算（展示用，非计费口径）。 */
export interface SessionContextUsage {
  session_id: string
  estimated_tokens: number
  input_budget_tokens: number
  compaction_threshold_tokens: number
  remaining_tokens: number
  used_ratio: number
  context_window_tokens: number
  compaction_ratio: number
  message_count: number
  /** 已被最新压缩摘要覆盖（按摘要计 token）的早期消息数；0 表示尚未压缩。 */
  compacted_message_count?: number
  compaction?: SessionCompaction | null
}

/** 主动压缩上下文的结果；skipped=true 表示未执行压缩（reason 说明原因）。 */
export interface CompactContextResult {
  skipped: boolean
  reason: string | null
  kind: string | null
  source_message_count: number
  estimated_tokens_before: number
  estimated_tokens_after: number
  summary_preview: string
}

export interface MessagePartStreamEvent {
  /** `type` is the durable canonical event; `event` is the SSE compatibility name. */
  type?:
    | 'part.started'
    | 'part.delta'
    | 'part.replaced'
    | 'part.completed'
    | 'part.failed'
    | 'tool.started'
    | 'tool.completed'
  event?: 'message.part.delta' | string
  event_id?: string
  message_id: string
  part: MessagePart
}

export interface MessageCompletedEvent {
  event: 'message.completed'
  event_id?: string
  message_id: string
  status: string
  provider_trace: UnknownRecord
}

/** Monotonic final-answer boundary emitted once per message when the backend
 *  confirms the current invocation will produce no more tool calls. The
 *  frontend collapses the process chain at this boundary and freezes the
 *  thinking duration. */
export interface AnswerStartedEvent {
  type?: 'answer.started'
  event?: 'answer.started' | string
  event_id?: string
  message_id: string
  final_part_id: string
  /** Text part sequence that splits the process chain from the final answer. */
  boundary_sequence?: number
  started_at?: string
  thinking_duration_ms?: number
}

export type SessionMessageStreamData =
  | MessagePartStreamEvent
  | MessageCompletedEvent
  | AnswerStartedEvent
  | UnknownRecord
