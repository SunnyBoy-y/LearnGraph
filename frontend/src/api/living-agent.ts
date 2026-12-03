import { apiClient } from './client'
import type {
  ActivityFeedbackKind,
  AgentActivityEventItem,
  AgentActivityLogItem,
  AgentAutobiographicalMemoryItem,
  AgentDiaryEntryItem,
  AgentEmotionEventItem,
  AgentIdentityCreatePayload,
  AgentIdentitySummary,
  AgentIntentionItem,
  CompanionInteractResponse,
  HeartbeatTriggerResult,
  LifeMemoirResponse,
  LivingAgentDiary,
  LivingAgentSettingsPatch,
  LivingAgentState,
  PersonaArchetype,
  RelationshipMode,
  SurpriseOccasion,
  SurpriseTriggerResult,
} from '@/types/living-agent'

function withAgentId(path: string, agentIdentityId?: string): string {
  const normalizedId = typeof agentIdentityId === 'string' ? agentIdentityId.trim() : ''
  if (!normalizedId) return path
  const sep = path.includes('?') ? '&' : '?'
  return `${path}${sep}agent_identity_id=${encodeURIComponent(normalizedId)}`
}

export function listAgentIdentities(): Promise<AgentIdentitySummary[]> {
  return apiClient.get<AgentIdentitySummary[]>('/living-agent/identities')
}

export function createAgentIdentity(payload: AgentIdentityCreatePayload): Promise<LivingAgentState> {
  return apiClient.post<LivingAgentState>('/living-agent/identities', payload)
}

export function deleteAgentIdentity(agentIdentityId: string): Promise<{ deleted: boolean; id: string }> {
  return apiClient.delete<{ deleted: boolean; id: string }>(`/living-agent/identities/${encodeURIComponent(agentIdentityId)}`)
}

export function getLivingAgentState(agentIdentityId?: string): Promise<LivingAgentState> {
  return apiClient.get<LivingAgentState>(withAgentId('/living-agent/state', agentIdentityId))
}

export function updateLivingAgentSettings(
  patch: LivingAgentSettingsPatch,
  agentIdentityId?: string,
): Promise<LivingAgentState> {
  return apiClient.patch<LivingAgentState>(withAgentId('/living-agent/settings', agentIdentityId), patch)
}

export function listLivingAgentActivities(params?: {
  activity_type?: string
  origin?: string
  limit?: number
  agent_identity_id?: string
}): Promise<AgentActivityLogItem[]> {
  const query = new URLSearchParams()
  if (params?.activity_type) query.set('activity_type', params.activity_type)
  if (params?.origin) query.set('origin', params.origin)
  if (params?.limit) query.set('limit', String(params.limit))
  if (params?.agent_identity_id) query.set('agent_identity_id', params.agent_identity_id)
  const qs = query.toString()
  return apiClient.get<AgentActivityLogItem[]>(`/living-agent/activities${qs ? `?${qs}` : ''}`)
}

export function listLivingAgentGifts(limit = 24, agentIdentityId?: string): Promise<AgentActivityLogItem[]> {
  return apiClient.get<AgentActivityLogItem[]>(withAgentId(`/living-agent/gifts?limit=${limit}`, agentIdentityId))
}

export function listLivingAgentIntentions(limit = 25, agentIdentityId?: string): Promise<AgentIntentionItem[]> {
  return apiClient.get<AgentIntentionItem[]>(withAgentId(`/living-agent/intentions?limit=${limit}`, agentIdentityId))
}

export function listLivingAgentMemories(
  scope?: string,
  limit = 30,
  agentIdentityId?: string,
): Promise<AgentAutobiographicalMemoryItem[]> {
  const query = new URLSearchParams({ limit: String(limit) })
  if (scope) query.set('scope', scope)
  if (agentIdentityId) query.set('agent_identity_id', agentIdentityId)
  return apiClient.get<AgentAutobiographicalMemoryItem[]>(`/living-agent/memories?${query.toString()}`)
}

export function triggerLivingAgentHeartbeat(payload?: {
  force?: boolean
  deliver_proactive?: boolean
  seed_topic?: string
}, agentIdentityId?: string): Promise<HeartbeatTriggerResult> {
  return apiClient.post<HeartbeatTriggerResult>(
    withAgentId('/living-agent/heartbeat', agentIdentityId),
    payload ?? { force: true, deliver_proactive: true },
  )
}

export function triggerLivingAgentSurprise(payload: {
  occasion: SurpriseOccasion
  topic?: string
  deliver_to_channels?: boolean
}, agentIdentityId?: string): Promise<SurpriseTriggerResult> {
  return apiClient.post<SurpriseTriggerResult>(withAgentId('/living-agent/surprise', agentIdentityId), payload)
}

export function submitLivingActivityFeedback(
  activityId: string,
  feedback: ActivityFeedbackKind,
  note?: string,
): Promise<{ activity: AgentActivityLogItem; state: LivingAgentState }> {
  return apiClient.post(`/living-agent/activities/${activityId}/feedback`, { feedback, note })
}

export function approveLivingIntention(intentionId: string): Promise<AgentIntentionItem> {
  return apiClient.post<AgentIntentionItem>(`/living-agent/intentions/${intentionId}/approve`, {})
}

export function dismissLivingIntention(intentionId: string): Promise<AgentIntentionItem> {
  return apiClient.post<AgentIntentionItem>(`/living-agent/intentions/${intentionId}/dismiss`, {})
}

export function pauseLivingIntention(intentionId: string): Promise<AgentIntentionItem> {
  return apiClient.post<AgentIntentionItem>(`/living-agent/intentions/${intentionId}/pause`, {})
}

export function resumeLivingIntention(intentionId: string): Promise<AgentIntentionItem> {
  return apiClient.post<AgentIntentionItem>(`/living-agent/intentions/${intentionId}/resume`, {})
}

export function cancelLivingIntention(intentionId: string): Promise<AgentIntentionItem> {
  return apiClient.post<AgentIntentionItem>(`/living-agent/intentions/${intentionId}/cancel`, {})
}

export function clearLivingAgentMemories(scope?: string, agentIdentityId?: string): Promise<{ deleted: number }> {
  const qs = scope ? `?scope=${encodeURIComponent(scope)}` : ''
  return apiClient.delete<{ deleted: number }>(withAgentId(`/living-agent/memories${qs}`, agentIdentityId))
}

export function getLivingAgentDiary(dateKey?: string, agentIdentityId?: string): Promise<LivingAgentDiary> {
  const qs = dateKey ? `?date_key=${encodeURIComponent(dateKey)}` : ''
  return apiClient.get<LivingAgentDiary>(withAgentId(`/living-agent/diary${qs}`, agentIdentityId))
}

export function listLivingAgentEvents(limit = 40, agentIdentityId?: string): Promise<AgentActivityEventItem[]> {
  return apiClient.get<AgentActivityEventItem[]>(withAgentId(`/living-agent/events?limit=${limit}`, agentIdentityId))
}

export function flushLivingAgentOutbox(channel = 'wechat'): Promise<{
  delivered: number
  coalesced: number
  expired: number
  status: string
}> {
  return apiClient.post(`/living-agent/outbox/flush?channel=${encodeURIComponent(channel)}`, {})
}

export function onboardCompanion(payload: {
  identity_name: string
  user_callname: string
  persona_archetype: PersonaArchetype
  relationship_mode: RelationshipMode
}, agentIdentityId?: string): Promise<{
  state: LivingAgentState
  birth_diary: AgentDiaryEntryItem
  greeting: string
}> {
  return apiClient.post(withAgentId('/living-agent/onboarding', agentIdentityId), payload)
}

export function listIllustratedDiaryEntries(limit = 24, agentIdentityId?: string): Promise<AgentDiaryEntryItem[]> {
  return apiClient.get<AgentDiaryEntryItem[]>(withAgentId(`/living-agent/diary-entries?limit=${limit}`, agentIdentityId))
}

export function listEmotionEvents(limit = 20, agentIdentityId?: string): Promise<AgentEmotionEventItem[]> {
  return apiClient.get<AgentEmotionEventItem[]>(withAgentId(`/living-agent/emotion-events?limit=${limit}`, agentIdentityId))
}

export function triggerSocialReflection(payload: {
  user_message: string
  kind?: 'auto' | 'criticism' | 'praise' | 'boundary'
  prior_agreement?: string
}, agentIdentityId?: string): Promise<{
  emotion_event: AgentEmotionEventItem
  diary_entry: AgentDiaryEntryItem
  state: LivingAgentState
}> {
  return apiClient.post(withAgentId('/living-agent/social-reflection', agentIdentityId), payload)
}

export function createLifeMemoir(agentIdentityId?: string): Promise<LifeMemoirResponse> {
  return apiClient.post<LifeMemoirResponse>(withAgentId('/living-agent/memoir', agentIdentityId), {})
}

export function interactWithCompanion(
  payload: { interaction_type: 'chat' | 'pet' | 'poke'; message?: string },
  agentIdentityId?: string,
): Promise<CompanionInteractResponse> {
  return apiClient.post<CompanionInteractResponse>(withAgentId('/living-agent/interact', agentIdentityId), payload)
}
