import type {
  BranchSessionRequest,
  CompactContextResult,
  ConceptBranchCreateRequest,
  DictationCleanupRequest,
  DictationCleanupResult,
  GraphChangeSet,
  Message,
  MessageSnapshot,
  MessageVersion,
  MessageCreateRequest,
  MessageRetryRequest,
  MessageListPage,
  Session,
  SessionAutoTitleRequest,
  SessionActivitySummaryRequest,
  SessionCompaction,
  SessionContextUsage,
  SessionCreateRequest,
  SessionUpdateRequest,
  SessionMessageStreamData,
  SessionBatchDeleteImpact,
  SessionBatchDeleteResult,
  SuggestedPromptBatch,
  SuggestedPromptRequest,
} from '@/types/sessions'
import type { UIActionRequest } from '@/lib/stream-ui'
import { clientLocation, type ClientLocation } from '@/lib/client-location'
import { getLocale } from '@/lib/i18n'

import { apiClient } from './client'
import type { ApiRequestOptions, ApiStreamOptions } from './client'
import type { SseEvent } from './sse'

export function listSessions(): Promise<Session[]> {
  return apiClient.get<Session[]>('/sessions')
}

export async function createSession(
  payload: SessionCreateRequest = {},
  options: ApiRequestOptions = {},
): Promise<Session> {
  const session = await apiClient.post<Session, SessionCreateRequest>('/sessions', payload, options)
  window.dispatchEvent(new CustomEvent('learngraph:session-created', { detail: { session } }))
  return session
}

function notifySessionUpdated(pending: Promise<Session>): Promise<Session> {
  return pending.then(session => {
    window.dispatchEvent(new CustomEvent('learngraph:session-updated', { detail: { session } }))
    return session
  })
}

export function autoTitleSession(
  sessionId: string,
  payload: SessionAutoTitleRequest,
): Promise<Session> {
  return notifySessionUpdated(apiClient.post<Session, SessionAutoTitleRequest>(
    `/sessions/${encodeURIComponent(sessionId)}/auto-title`,
    payload,
  ))
}

/**
 * Generate a one-line "learning event" summary for the dashboard activity view.
 * On provider-unavailable the backend degrades gracefully and returns the
 * session with `activity_summary` still null — the caller keeps the title.
 */
export function renderSessionActivitySummary(
  sessionId: string,
  payload: SessionActivitySummaryRequest,
): Promise<Session> {
  return apiClient.post<Session, SessionActivitySummaryRequest>(
    `/sessions/${encodeURIComponent(sessionId)}/activity-summary`,
    payload,
  )
}

export function cleanupDictation(
  payload: DictationCleanupRequest,
): Promise<DictationCleanupResult> {
  return apiClient.post<DictationCleanupResult, DictationCleanupRequest>(
    '/sessions/dictation/cleanup',
    payload,
  )
}

export interface DictationTranscriptionResult {
  text: string
  language: string | null
  duration_seconds: number | null
  request_id: string | null
}

/** Transcribe one live microphone segment via the workspace ASR Provider. */
export function transcribeDictationSegment(
  segment: Blob,
  options: { provider_id?: string; model_id?: string; language?: string } = {},
): Promise<DictationTranscriptionResult> {
  const formData = new FormData()
  const extension = segment.type.includes('mp4')
    ? 'm4a'
    : segment.type.includes('ogg')
      ? 'ogg'
      : 'webm'
  formData.set('file', segment, `dictation-segment.${extension}`)
  if (options.provider_id) formData.set('provider_id', options.provider_id)
  if (options.model_id) formData.set('model_id', options.model_id)
  if (options.language) formData.set('language', options.language)
  return apiClient.upload<DictationTranscriptionResult>(
    '/sessions/dictation/transcriptions',
    formData,
  )
}

export function closeSession(sessionId: string): Promise<Session> {
  return apiClient.post<Session>(
    `/sessions/${encodeURIComponent(sessionId)}/close`,
  )
}

export function updateSession(
  sessionId: string,
  payload: SessionUpdateRequest,
): Promise<Session> {
  return notifySessionUpdated(apiClient.patch<Session, SessionUpdateRequest>(
    `/sessions/${encodeURIComponent(sessionId)}`,
    payload,
  ))
}

export function getSessionBatchDeleteImpact(
  sessionIds: string[],
  options: ApiRequestOptions = {},
): Promise<SessionBatchDeleteImpact> {
  return apiClient.post<SessionBatchDeleteImpact, { session_ids: string[] }>(
    '/sessions/batch-delete-impact',
    { session_ids: sessionIds },
    options,
  )
}

export function deleteSessionsBatch(
  sessionIds: string[],
  confirmationText: string,
  options: ApiRequestOptions = {},
): Promise<SessionBatchDeleteResult> {
  return apiClient.post<
    SessionBatchDeleteResult,
    { session_ids: string[]; confirmation_text: string }
  >('/sessions/batch-delete', {
    session_ids: sessionIds,
    confirmation_text: confirmationText,
  }, options)
}

export type ListSessionMessagesOptions = {
  /** Newest-window size. Omit for the full timeline (text stays lossless). */
  limit?: number
  /** Load the page ending just before this message id (scroll-up). */
  beforeId?: string
  /** When false, also return full nested tool metadata. Default true. */
  compact?: boolean
}

/**
 * Session timeline for the chat UI. Backend returns a page envelope; callers that
 * only need the items array can keep using this helper. Use
 * {@link listSessionMessagesPage} when you need `has_more_before` / cursors.
 */
export function listSessionMessages(
  sessionId: string,
  options: ListSessionMessagesOptions = {},
): Promise<Message[]> {
  return listSessionMessagesPage(sessionId, options).then((page) => page.items)
}

export function listSessionMessagesPage(
  sessionId: string,
  options: ListSessionMessagesOptions = {},
): Promise<MessageListPage> {
  return apiClient.get<MessageListPage>(
    `/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      query: {
        limit: options.limit,
        before_id: options.beforeId,
        compact: options.compact === false ? 'false' : undefined,
      },
    },
  )
}

export function getSessionCompaction(sessionId: string, signal?: AbortSignal) {
  return apiClient.get<SessionCompaction | null>(
    `/sessions/${encodeURIComponent(sessionId)}/context-summary`, { signal },
  )
}

export function getSessionContextUsage(
  sessionId: string,
  options: { provider_id?: string; model_id?: string; agent_mode?: boolean } = {},
): Promise<SessionContextUsage> {
  return apiClient.get<SessionContextUsage>(
    `/sessions/${encodeURIComponent(sessionId)}/context-usage`,
    {
      query: {
        provider_id: options.provider_id,
        model_id: options.model_id,
        agent_mode: options.agent_mode ? 'true' : undefined,
      },
    },
  )
}

export function compactSessionContext(
  sessionId: string,
  options: {
    provider_id?: string
    model_id?: string
    agent_mode?: boolean
    force?: boolean
    focus?: string
  } = {},
): Promise<CompactContextResult> {
  const body =
    options.force !== undefined || options.focus !== undefined
      ? {
          force: Boolean(options.force),
          focus: options.focus,
        }
      : undefined
  return apiClient.post<CompactContextResult>(
    `/sessions/${encodeURIComponent(sessionId)}/compact`,
    body,
    {
      query: {
        provider_id: options.provider_id,
        model_id: options.model_id,
        agent_mode: options.agent_mode ? 'true' : undefined,
      },
    },
  )
}

export function getSessionSuggestedPrompts(
  sessionId: string,
  options: ApiRequestOptions = {},
): Promise<SuggestedPromptBatch | undefined> {
  return apiClient.get<SuggestedPromptBatch | undefined>(
    `/sessions/${encodeURIComponent(sessionId)}/suggested-prompts`,
    options,
  )
}

export function generateSessionSuggestedPrompts(
  sessionId: string,
  payload: SuggestedPromptRequest,
  options: ApiRequestOptions = {},
): Promise<SuggestedPromptBatch | undefined> {
  // 204 = 「结构性不可锚定，没有批次」：空会话与语音回合都不生成。
  return apiClient.post<SuggestedPromptBatch | undefined, SuggestedPromptRequest>(
    `/sessions/${encodeURIComponent(sessionId)}/suggested-prompts`,
    { ...payload, response_locale: getLocale() },
    options,
  )
}

export function confirmGraphChangeSet(
  sessionId: string,
  changeSetId: string,
  version?: number,
): Promise<GraphChangeSet> {
  return apiClient.post<GraphChangeSet>(
    `/sessions/${encodeURIComponent(sessionId)}/graph-change-sets/${encodeURIComponent(changeSetId)}/confirm${version ? `?version=${version}` : ''}`,
  )
}

export function rejectGraphChangeSet(
  sessionId: string,
  changeSetId: string,
  reason = '',
  version?: number,
): Promise<GraphChangeSet> {
  return apiClient.post<GraphChangeSet, { reason: string }>(
    `/sessions/${encodeURIComponent(sessionId)}/graph-change-sets/${encodeURIComponent(changeSetId)}/reject${version ? `?version=${version}` : ''}`,
    { reason },
  )
}

export function undoGraphChangeSet(
  sessionId: string,
  changeSetId: string,
  revision?: number,
): Promise<GraphChangeSet> {
  return apiClient.post<GraphChangeSet>(
    `/sessions/${encodeURIComponent(sessionId)}/graph-change-sets/${encodeURIComponent(changeSetId)}/undo${revision != null ? `?revision=${revision}` : ''}`,
  )
}

export function redoGraphChangeSet(
  sessionId: string,
  changeSetId: string,
  revision: number,
): Promise<GraphChangeSet> {
  return apiClient.post<GraphChangeSet>(
    `/sessions/${encodeURIComponent(sessionId)}/graph-change-sets/${encodeURIComponent(changeSetId)}/redo?revision=${revision}`,
  )
}

export function listMessageVersions(sessionId: string, messageId: string): Promise<MessageVersion[]> {
  return apiClient.get<MessageVersion[]>(`/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/versions`)
}

export interface PartUIStateResult {
  part_id: string
  session_id: string
  message_id: string
  ui_state: Record<string, unknown>
}

export function updateSessionPartUIState(
  sessionId: string,
  partId: string,
  uiState: Record<string, unknown>,
): Promise<PartUIStateResult> {
  return apiClient.put<PartUIStateResult, { ui_state: Record<string, unknown> }>(
    `/sessions/${encodeURIComponent(sessionId)}/parts/${encodeURIComponent(partId)}/ui-state`,
    { ui_state: uiState },
  )
}

export function getMessageSnapshot(
  sessionId: string,
  messageId: string,
  messageVersionId?: string,
  options: ApiRequestOptions = {},
): Promise<MessageSnapshot> {
  return apiClient.get<MessageSnapshot>(
    `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}`,
    {
      ...options,
      query: {
        ...options.query,
        message_version_id: messageVersionId,
      },
    },
  )
}

// The server may queue a generation for 90 seconds before sending SSE headers.
const generationConnectTimeout = 120_000

export function streamSessionMessage(
  sessionId: string,
  payload: MessageCreateRequest,
  options: ApiStreamOptions & { documentJobIds?: string[] } = {},
): AsyncGenerator<SseEvent<SessionMessageStreamData>> {
  const { documentJobIds, ...streamOptions } = options
  const query = new URLSearchParams()
  for (const id of documentJobIds ?? []) query.append('document_job_id', id)
  return apiClient.postSse<SessionMessageStreamData, MessageCreateRequest & { client_location?: ClientLocation }>(
    `/sessions/${encodeURIComponent(sessionId)}/messages/stream${query.size ? `?${query}` : ''}`,
    { ...payload, response_locale: getLocale(), client_location: payload.generation_mode === 'image' ? undefined : clientLocation(),
      timezone_name: payload.timezone_name ?? Intl.DateTimeFormat().resolvedOptions().timeZone },
    { ...streamOptions, timeoutMs: options.timeoutMs ?? generationConnectTimeout },
  )
}

export function branchSession(
  sessionId: string,
  messageId: string,
  payload: BranchSessionRequest = {},
): Promise<Session> {
  return apiClient.post<Session, BranchSessionRequest>(
    `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/branch`,
    payload,
  )
}

export function listDocumentConceptBranches(fileId: string, options: ApiRequestOptions = {}): Promise<Session[]> {
  return apiClient.get<Session[]>(`/sessions/document-concept-branches/${encodeURIComponent(fileId)}`, options)
}

export function createConceptBranch(
  sessionId: string,
  payload: ConceptBranchCreateRequest,
): Promise<Session> {
  return apiClient.post<Session, ConceptBranchCreateRequest>(
    `/sessions/${encodeURIComponent(sessionId)}/concept-branches`,
    payload,
  )
}

export function promoteConceptBranch(
  sessionId: string,
  payload: { action: 'merge_summary' | 'standalone'; summary?: string },
): Promise<Session> {
  return apiClient.post<Session, typeof payload>(
    `/sessions/${encodeURIComponent(sessionId)}/promote`,
    payload,
  )
}

export function retrySessionMessage(
  sessionId: string,
  messageId: string,
  payload: MessageRetryRequest = {},
  options: ApiStreamOptions = {},
): AsyncGenerator<SseEvent<SessionMessageStreamData>> {
  return apiClient.postSse<SessionMessageStreamData, MessageRetryRequest & { client_location?: ClientLocation }>(
    `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/retry`,
    { ...payload, response_locale: getLocale(), client_location: clientLocation() },
    { ...options, timeoutMs: options.timeoutMs ?? generationConnectTimeout },
  )
}

export function listSessionMessageEvents(
  sessionId: string,
  messageId: string,
  options: {
    afterEventId?: string
    messageVersionId?: string
    signal?: AbortSignal
  } = {},
): Promise<SessionMessageStreamData[]> {
  return apiClient.get<SessionMessageStreamData[]>(
    `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/events`,
    {
      signal: options.signal,
      query: {
        after_event_id: options.afterEventId,
        message_version_id: options.messageVersionId,
      },
    },
  )
}

export function cancelSessionMessage(sessionId: string, messageId: string): Promise<void> {
  return apiClient.post<void>(
    `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/cancel`,
  )
}

export function submitUIAction(sessionId: string, payload: UIActionRequest): Promise<{ prompt: string }> {
  return apiClient.post<{ prompt: string }, UIActionRequest>(
    `/sessions/${encodeURIComponent(sessionId)}/ui/actions`, payload,
  )
}

// --------------------------------------------------------------------------- //
// Sub-application event-driven Agent tasks
// --------------------------------------------------------------------------- //

export type SubappAgentConsentDecision =
  | 'allow_session'
  | 'allow_app'
  | 'allow_global'
  | 'deny'

export async function decideSubappAgentConsent(
  sessionId: string,
  token: string,
  decision: SubappAgentConsentDecision,
): Promise<boolean> {
  await apiClient.post<unknown, { token: string; decision: SubappAgentConsentDecision }>(
    `/subapps/sessions/${encodeURIComponent(sessionId)}/agent-consent`,
    { token, decision },
  )
  return true
}

export async function retrySubappAgentTask(sessionId: string, token: string): Promise<boolean> {
  await apiClient.post<unknown, { token: string }>(
    `/subapps/sessions/${encodeURIComponent(sessionId)}/agent-task/retry`,
    { token },
  )
  return true
}

export async function cancelSubappAgentTask(sessionId: string, token: string): Promise<boolean> {
  await apiClient.post<unknown, { token: string }>(
    `/subapps/sessions/${encodeURIComponent(sessionId)}/agent-task/cancel`,
    { token },
  )
  return true
}

export type SelectionTranslateRequest = {
  text: string
  prefix?: string
  suffix?: string
  provider_id?: string
  model_id?: string
  thinking_mode?: MessageCreateRequest['thinking_mode']
}

export type SelectionTranslateResponse = {
  translated_text: string
  provider_id?: string | null
  model_id?: string | null
}

export function translateSelectionText(
  payload: SelectionTranslateRequest,
): Promise<SelectionTranslateResponse> {
  return apiClient.post<SelectionTranslateResponse, SelectionTranslateRequest>(
    '/sessions/translate-selection',
    payload,
    { timeoutMs: 90_000 },
  )
}
