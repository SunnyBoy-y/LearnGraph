import type {
  ContextSummarizationRunResult,
  ContextSummary,
  EffectiveMemoryPackage,
  MemoryCreateRequest,
  MemoryBinding,
  MemoryDraft,
  MemoryDraftBatchDecisionRequest,
  MemoryDraftBatchDecisionResult,
  MemoryDraftDecisionRequest,
  MemoryEmbeddingPruneResult,
  MemoryEmbeddingReindexResult,
  MemoryEnhancement,
  MemoryEnhancementUpdateRequest,
  MemoryEntry,
  MemoryExtractionRunResult,
  MemoryNamespace,
  MemoryPolicy,
  MemoryPolicyUpdateRequest,
  MemoryProfile,
  MemoryProfileIntentRequest,
  MemoryProfileIntentResult,
  MemoryAgentStep,
  MemoryProviderMigrationResult,
  MemoryProviderStatus,
  MemoryPurgeResult,
  MemoryRevision,
  MemoryState,
  MemoryTypeDefinition,
  MemoryUpdateRequest,
  MemoryZone,
} from '@/types/memory'

import { ApiError, apiClient, type ApiRequestOptions, type QueryParams } from './client'

export function listMemories(params: {
  zone?: MemoryZone
  state?: MemoryState
  namespace?: MemoryNamespace
  session_id?: string
  include_content?: boolean
  pending_group?: 'needs_confirmation' | 'disputed' | 'inferred'
} = {}): Promise<MemoryEntry[]> {
  return apiClient.get<MemoryEntry[]>('/memory', { query: params })
}

export interface MemoryTimeFilter {
  time_query?: string
  start_at?: string
  end_at?: string
  timezone_name?: string
}

export function listMemoryTimeline(params: MemoryTimeFilter & { limit?: number }): Promise<import('@/types/memory').MemoryTimeline> {
  return apiClient.get('/memory/timeline', { query: { ...params } })
}

export function listMemoryViews(params: MemoryTimeFilter & {
  zone?: MemoryZone
  state?: MemoryState
  include_content?: boolean
} = {}): Promise<MemoryEntry[]> {
  return apiClient.get<MemoryEntry[]>('/memory/views', { query: { ...params } })
}

export type MemoryListGroup = 'all' | 'current' | 'archive'
type MemoryListFilter = { category?: string; search?: string; group?: MemoryListGroup }
export type MemorySelectionItem = Pick<MemoryEntry, 'id' | 'view_source'>
export type MemoryManagementCounts = {
  total: number; current: number; archived: number; legacy: number
  categories: Record<MemoryListGroup, Record<string, number>>
  pending: Record<'drafts' | 'needs_confirmation' | 'disputed' | 'inferred', number>
}
export function getMemoryManagementCounts(): Promise<MemoryManagementCounts> {
  return apiClient.get('/memory/management/counts')
}
export function listMemoryPage(query: MemoryListFilter & { page: number; size: number }): Promise<{ items: MemoryEntry[]; total: number; page: number }> {
  return apiClient.get('/memory/management/page', { query })
}
export function listMemorySelection(query: MemoryListFilter = {}): Promise<MemorySelectionItem[]> {
  return apiClient.get('/memory/management/selection', { query })
}

export function getMemory(memoryId: string, options?: ApiRequestOptions): Promise<MemoryEntry> {
  return apiClient.get<MemoryEntry>(`/memory/${encodeURIComponent(memoryId)}`, options)
}

export function createMemory(payload: MemoryCreateRequest): Promise<MemoryEntry> {
  return apiClient.post<MemoryEntry, MemoryCreateRequest>('/memory', payload)
}

export function updateMemory(memoryId: string, payload: MemoryUpdateRequest): Promise<MemoryEntry> {
  return apiClient.patch<MemoryEntry, MemoryUpdateRequest>(
    `/memory/${encodeURIComponent(memoryId)}`,
    payload,
  )
}

export function deleteMemory(memoryId: string): Promise<MemoryEntry> {
  return apiClient.delete<MemoryEntry>(`/memory/${encodeURIComponent(memoryId)}`)
}

export function deleteMemories(memoryIds: string[]): Promise<{ deleted_count: number; recoverable_count: number }> {
  return apiClient.post('/memory/batch-delete', { memory_ids: memoryIds })
}

export function restoreDeletedMemory(memoryId: string): Promise<MemoryEntry> {
  return apiClient.post<MemoryEntry>(`/memory/${encodeURIComponent(memoryId)}/restore`)
}

export function listMemoryRevisions(memoryId: string): Promise<MemoryRevision[]> {
  return apiClient.get<MemoryRevision[]>(`/memory/${encodeURIComponent(memoryId)}/revisions`)
}

export function restoreMemoryRevision(
  memoryId: string,
  revision: number,
  expectedRevision: number,
): Promise<MemoryEntry> {
  return apiClient.post<MemoryEntry, { expected_revision: number; reason: string }>(
    `/memory/${encodeURIComponent(memoryId)}/revisions/${revision}/restore`,
    { expected_revision: expectedRevision, reason: 'user_revision_restore' },
  )
}

export function listMemoryBindings(memoryId: string): Promise<MemoryBinding[]> {
  return apiClient.get<MemoryBinding[]>(`/memory/${encodeURIComponent(memoryId)}/bindings`)
}

export function getMemoryPolicy(sessionId?: string, options?: ApiRequestOptions): Promise<MemoryPolicy> {
  return apiClient.get<MemoryPolicy>('/memory/policy', {
    ...options,
    query: sessionId ? { session_id: sessionId } : {},
  })
}

export function updateMemoryPolicy(payload: MemoryPolicyUpdateRequest, options?: ApiRequestOptions): Promise<MemoryPolicy> {
  return apiClient.put<MemoryPolicy, MemoryPolicyUpdateRequest>('/memory/policy', payload, options)
}

export function getMemoryProviderStatus(): Promise<MemoryProviderStatus> {
  return apiClient.get<MemoryProviderStatus>('/memory/provider')
}

export function probeMemoryProvider(): Promise<MemoryProviderStatus> {
  return apiClient.post<MemoryProviderStatus>('/memory/provider/probe')
}

export function purgeExpiredMemoryContent(): Promise<MemoryPurgeResult> {
  return apiClient.post<MemoryPurgeResult>('/memory/maintenance/purge-expired')
}

export function migrateMemoryProvider(): Promise<MemoryProviderMigrationResult> {
  return apiClient.post<MemoryProviderMigrationResult>('/memory/maintenance/migrate-provider')
}

export function exportMemoryMarkdown(): Promise<Blob> {
  return apiClient.getBlob('/memory/export')
}

export function listMemoryTypes(): Promise<MemoryTypeDefinition[]> {
  return apiClient.get<MemoryTypeDefinition[]>('/memory/types')
}

export function getEffectiveMemoryPackage(params: {
  session_id?: string
  goal_id?: string
} = {}): Promise<EffectiveMemoryPackage> {
  return apiClient.get<EffectiveMemoryPackage>('/memory/package', { query: params })
}

export function getMemoryProfile(): Promise<MemoryProfile> {
  return apiClient.get<MemoryProfile>('/memory/profile')
}

export function refreshMemoryProfile(force = true): Promise<MemoryProfile> {
  return apiClient.post<MemoryProfile>(force ? '/memory/profile/refresh' : '/memory/profile/refresh?force=false')
}

export function applyMemoryProfileIntent(
  payload: MemoryProfileIntentRequest,
): Promise<MemoryProfileIntentResult> {
  return apiClient.post<MemoryProfileIntentResult, MemoryProfileIntentRequest>(
    '/memory/profile/intents',
    payload,
  )
}

export async function runMemoryProfileAgent(
  payload: MemoryProfileIntentRequest,
  onStep: (step: MemoryAgentStep) => void,
): Promise<MemoryProfileIntentResult> {
  const path = '/memory/profile/intents/stream'
  let result: MemoryProfileIntentResult | undefined
  for await (const event of apiClient.postSse<
    MemoryAgentStep | MemoryProfileIntentResult | { code: string; message: string; partial_result?: MemoryProfileIntentResult }
  >(path, payload)) {
    if (event.event === 'step') onStep(event.data as MemoryAgentStep)
    if (event.event === 'result') result = event.data as MemoryProfileIntentResult
    if (event.event === 'error') {
      const error = event.data as { code: string; message: string; partial_result?: MemoryProfileIntentResult }
      throw new ApiError({
        status: 502, code: error.code, message: error.message,
        details: { partial_result: error.partial_result }, method: 'POST', url: path,
      })
    }
  }
  if (!result) throw new Error('记忆更新连接中断，请检查当前记忆后重试')
  return result
}

export function reconcileMemoryTime(): Promise<{ reviewed: number; lapsed: number }> {
  return apiClient.post<{ reviewed: number; lapsed: number }>(
    '/memory/maintenance/reconcile-time',
  )
}

export function migrateLegacyMemoryAtoms(
  limit = 20,
): Promise<{ reviewed: number; migrated: number; created: number; deferred: number }> {
  return apiClient.post<{
    reviewed: number
    migrated: number
    created: number
    deferred: number
  }>('/memory/maintenance/migrate-atoms', undefined, { query: { limit } })
}

export function getMemoryEnhancement(): Promise<MemoryEnhancement> {
  return apiClient.get<MemoryEnhancement>('/memory/enhancement')
}

export function updateMemoryEnhancement(
  payload: MemoryEnhancementUpdateRequest,
  options?: ApiRequestOptions,
): Promise<MemoryEnhancement> {
  return apiClient.put<MemoryEnhancement, MemoryEnhancementUpdateRequest>(
    '/memory/enhancement',
    payload,
    options,
  )
}

export function reindexMemoryEmbeddings(
  pruneStale = false,
  options?: ApiRequestOptions,
  background = false,
): Promise<MemoryEmbeddingReindexResult> {
  const params = new URLSearchParams()
  if (pruneStale) params.set('prune_stale', 'true')
  if (background) params.set('background', 'true')
  const qs = params.toString()
  return apiClient.post<MemoryEmbeddingReindexResult>(
    `/memory/enhancement/reindex${qs ? `?${qs}` : ''}`,
    undefined,
    options,
  )
}

export function resetMemoryEmbeddingCircuit(
  options?: ApiRequestOptions,
): Promise<{ reset: boolean }> {
  return apiClient.post<{ reset: boolean }>(
    '/memory/enhancement/reset-circuit',
    undefined,
    options,
  )
}

export function pruneMemoryEmbeddings(options?: ApiRequestOptions): Promise<MemoryEmbeddingPruneResult> {
  return apiClient.post<MemoryEmbeddingPruneResult>(
    '/memory/enhancement/prune-embeddings',
    undefined,
    options,
  )
}

export function extractSessionMemories(sessionId: string): Promise<MemoryExtractionRunResult> {
  return apiClient.post<MemoryExtractionRunResult>(
    `/memory/enhancement/extract/${encodeURIComponent(sessionId)}`,
  )
}

export function getSessionContextSummary(sessionId: string): Promise<ContextSummary | null> {
  return apiClient.get<ContextSummary | null>(
    `/memory/enhancement/summarize/${encodeURIComponent(sessionId)}`,
  )
}

export function summarizeSessionContext(
  sessionId: string,
): Promise<ContextSummarizationRunResult> {
  return apiClient.post<ContextSummarizationRunResult>(
    `/memory/enhancement/summarize/${encodeURIComponent(sessionId)}`,
  )
}

export interface GoalMemoryOverview {
  goal_id: string
  overview_markdown: string
}

export function getGoalMemoryOverview(goalId: string): Promise<GoalMemoryOverview> {
  return apiClient.get<GoalMemoryOverview>(
    `/memory/goal-overview/${encodeURIComponent(goalId)}`,
  )
}

export function archiveGoalMemories(goalId: string): Promise<{ archived: number }> {
  return apiClient.post<{ archived: number }>(
    `/memory/goal-archive/${encodeURIComponent(goalId)}`,
  )
}

export interface MemoryDraftListParams {
  status?: 'PENDING' | 'COMMITTED' | 'REJECTED' | 'CANCELLED'
  session_id?: string
  goal_id?: string
}

/**
 * List memory drafts (internal contract).
 *
 * Drafts are the human-confirmation gate of the memory extraction pipeline.
 * The pending-confirmation governance surface reads PENDING drafts here and
 * resolves them via `decideMemoryDraft`; committed drafts materialise into
 * active memories readable through `listMemories`.
 */
export function listMemoryDrafts(
  params: MemoryDraftListParams = {},
): Promise<MemoryDraft[]> {
  const query: QueryParams = {
    ...(params.status ? { status: params.status } : {}),
    ...(params.session_id ? { session_id: params.session_id } : {}),
    ...(params.goal_id ? { goal_id: params.goal_id } : {}),
  }
  return apiClient.get<MemoryDraft[]>('/memory/drafts', { query })
}

export function getMemoryDraft(draftId: string, options?: ApiRequestOptions): Promise<MemoryDraft> {
  return apiClient.get<MemoryDraft>(`/memory/drafts/${encodeURIComponent(draftId)}`, options)
}

export function decideMemoryDraft(
  draftId: string,
  payload: MemoryDraftDecisionRequest,
  options?: ApiRequestOptions,
): Promise<MemoryDraft> {
  return apiClient.post<MemoryDraft, MemoryDraftDecisionRequest>(
    `/memory/drafts/${encodeURIComponent(draftId)}/decision`,
    payload,
    options,
  )
}

export function decideMemoryDraftsBatch(
  payload: MemoryDraftBatchDecisionRequest,
): Promise<MemoryDraftBatchDecisionResult> {
  return apiClient.post<MemoryDraftBatchDecisionResult, MemoryDraftBatchDecisionRequest>(
    '/memory/drafts/batch-decision',
    payload,
  )
}
