import { apiClient } from './client'
import type {
  BehaviorPolicyItem,
  DreamingRunResult,
  EvolutionChangeSetItem,
  GrowthOverviewData,
  PolicyLifecycle,
  PolicyResolvePreviewPayload,
  PolicyResolvePreviewResult,
} from '@/types/rsi'

export function getRsiGrowthOverview(): Promise<GrowthOverviewData> {
  return apiClient.get<GrowthOverviewData>('/rsi/overview')
}

export function triggerRsiDreaming(payload?: {
  force?: boolean
  window_days?: number
  auto_apply_low_risk?: boolean
}): Promise<DreamingRunResult> {
  return apiClient.post<DreamingRunResult>('/rsi/dream', {
    force: true,
    window_days: 14,
    auto_apply_low_risk: true,
    ...payload,
  })
}

export function setRsiPolicyLifecycle(
  policyId: string,
  lifecycleStatus: PolicyLifecycle,
  reason = 'manual_user_update',
): Promise<BehaviorPolicyItem> {
  return apiClient.post<BehaviorPolicyItem>(`/rsi/policies/${policyId}/lifecycle`, {
    lifecycle_status: lifecycleStatus,
    reason,
  })
}

export function rollbackRsiPolicy(policyId: string): Promise<BehaviorPolicyItem> {
  return apiClient.post<BehaviorPolicyItem>(`/rsi/policies/${policyId}/rollback`, {})
}

export function rollbackRsiChangeSet(changeSetId: string): Promise<EvolutionChangeSetItem> {
  return apiClient.post<EvolutionChangeSetItem>(`/rsi/changesets/${changeSetId}/rollback`, {})
}

export function previewRsiPolicyResolution(
  payload: PolicyResolvePreviewPayload,
): Promise<PolicyResolvePreviewResult> {
  return apiClient.post<PolicyResolvePreviewResult>('/rsi/resolve-preview', payload)
}
