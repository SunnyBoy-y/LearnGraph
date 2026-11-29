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
  const qs = agentIdentityId ? `?agent_identity_id=${encodeURIComponent(agentIdentityId)}` : ''
  return apiClient.get<LivingAgentState>(`/living-agent/state${qs}`)
}

export function updateLivingAgentSettings(
  patch: LivingAgentSettingsPatch,
  agentIdentityId?: string,
): Promise<LivingAgentState> {
  const qs = agentIdentityId ? `?agent_identity_id=${encodeURIComponent(agentIdentityId)}` : ''
  return apiClient.patch<LivingAgentState>(`/living-agent/settings${qs}`, patch)
}

export function listLivingAgentActivities(params?: {
  activity_type?: string
  origin?: string
  limit?: number
}): Promise<AgentActivityLogItem[]> {
  const query = new URLSearchParams()
  if (params?.activity_type) query.set('activity_type', params.activity_type)
  if (params?.origin) query.set('origin', params.origin)
  if (params?.limit) query.set('limit', String(params.limit))
  const qs = query.toString()
  return apiClient.get<AgentActivityLogItem[]>(`/living-agent/activities${qs ? `?${qs}` : ''}`)
}

export function listLivingAgentGifts(limit = 24): Promise<AgentActivityLogItem[]> {
  return apiClient.get<AgentActivityLogItem[]>(`/living-agent/gifts?limit=${limit}`)
}

export function listLivingAgentIntentions(limit = 25): Promise<AgentIntentionItem[]> {
  return apiClient.get<AgentIntentionItem[]>(`/living-agent/intentions?limit=${limit}`)
}

export function listLivingAgentMemories(scope?: string, limit = 30): Promise<AgentAutobiographicalMemoryItem[]> {
  const query = new URLSearchParams({ limit: String(limit) })
  if (scope) query.set('scope', scope)
  return apiClient.get<AgentAutobiographicalMemoryItem[]>(`/living-agent/memories?${query.toString()}`)
}

export function triggerLivingAgentHeartbeat(payload?: {
  force?: boolean
  deliver_proactive?: boolean
  seed_topic?: string
}): Promise<HeartbeatTriggerResult> {
  return apiClient.post<HeartbeatTriggerResult>('/living-agent/heartbeat', payload ?? { force: true, deliver_proactive: true })
}

export function triggerLivingAgentSurprise(payload: {
  occasion: SurpriseOccasion
  topic?: string
  deliver_to_channels?: boolean
}): Promise<SurpriseTriggerResult> {
  return apiClient.post<SurpriseTriggerResult>('/living-agent/surprise', payload)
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

export function clearLivingAgentMemories(scope?: string): Promise<{ deleted: number }> {
  const qs = scope ? `?scope=${encodeURIComponent(scope)}` : ''
  return apiClient.delete<{ deleted: number }>(`/living-agent/memories${qs}`)
}

export function getLivingAgentDiary(dateKey?: string): Promise<LivingAgentDiary> {
  const qs = dateKey ? `?date_key=${encodeURIComponent(dateKey)}` : ''
  return apiClient.get<LivingAgentDiary>(`/living-agent/diary${qs}`)
}

export function listLivingAgentEvents(limit = 40): Promise<AgentActivityEventItem[]> {
  return apiClient.get<AgentActivityEventItem[]>(`/living-agent/events?limit=${limit}`)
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
}): Promise<{
  state: LivingAgentState
  birth_diary: AgentDiaryEntryItem
  greeting: string
}> {
  return apiClient.post('/living-agent/onboarding', payload)
}

export function listIllustratedDiaryEntries(limit = 24): Promise<AgentDiaryEntryItem[]> {
  return apiClient.get<AgentDiaryEntryItem[]>(`/living-agent/diary-entries?limit=${limit}`)
}

export function listEmotionEvents(limit = 20): Promise<AgentEmotionEventItem[]> {
  return apiClient.get<AgentEmotionEventItem[]>(`/living-agent/emotion-events?limit=${limit}`)
}

export function triggerSocialReflection(payload: {
  user_message: string
  kind?: 'auto' | 'criticism' | 'praise' | 'boundary'
  prior_agreement?: string
}): Promise<{
  emotion_event: AgentEmotionEventItem
  diary_entry: AgentDiaryEntryItem
  state: LivingAgentState
}> {
  return apiClient.post('/living-agent/social-reflection', payload)
}

export function createLifeMemoir(): Promise<LifeMemoirResponse> {
  return apiClient.post<LifeMemoirResponse>('/living-agent/memoir', {})
}
