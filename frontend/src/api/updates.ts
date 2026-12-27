import { apiClient } from './client'
import { createUuid } from '@/lib/uuid'

export interface UpdateJob {
  id: string
  target_version: string
  previous_version?: string
  kind: 'update' | 'rollback'
  status: string
  message: string
  created_at: string
  error?: string
  maintenance_reserved?: boolean
  maintenance_cleanup_required?: boolean
  recovery_retry_at?: number
}

export interface UpdateStatus {
  runtime_mode?: 'desktop' | 'docker' | 'source'
  channel?: 'stable' | 'prerelease'
  auto_check?: boolean
  manual_download?: boolean
  native_download?: boolean
  transfer?: {
    state?: 'downloading' | 'ready' | 'installing' | 'failed' | 'opened'
    version?: string
    kind?: 'portable' | 'setup' | 'dmg'
    mode?: 'scanning' | 'full' | 'delta'
    received?: number
    total?: number
    error?: string
  }
  package?: 'setup' | 'portable' | 'dmg'
  architecture?: 'x64' | 'x86' | 'arm64' | 'x86_64'
  check_only?: boolean
  enabled: boolean
  service_enabled?: boolean
  current: { version: string; image?: string; compatibility?: string | null }
  repository?: string
  latest?: { version: string; notes: string; url: string; published_at: string | null; download_url?: string; prerelease?: boolean; image?: string; source_revision?: string } | null
  has_update?: boolean
  image_pending?: boolean
  optional_backup?: boolean
  auto_install?: boolean
  checked_at?: string | null
  check_error?: string | null
  deployment_error?: string | null
  message?: string
  jobs?: UpdateJob[]
}

export const getUpdateStatus = () => apiClient.get<UpdateStatus>('/updates/status')
export const getAppVersion = () => apiClient.get<{ version: string; runtime_mode?: 'desktop' | 'docker' | 'source' }>('/version', { auth: false, workspace: false })
export const setDesktopUpdatePolicy = (channel: 'stable' | 'prerelease', auto_check: boolean) => apiClient.post<UpdateStatus>('/updates/desktop-policy', { channel, auto_check })
export const checkUpdates = () => apiClient.post<UpdateStatus>('/updates/check', {})
export type UpdatePolicyPatch = { auto_install?: boolean; service_enabled?: boolean }
export const setUpdatePolicy = (patch: boolean | UpdatePolicyPatch) =>
  apiClient.post('/updates/policy', typeof patch === 'boolean' ? { auto_install: patch } : patch)
export type ReleaseTarget = { version: string; source_revision?: string }

export function releaseTarget(data?: UpdateStatus): ReleaseTarget | undefined {
  if (!data?.enabled || !data.latest) return
  const { version, source_revision } = data.latest
  if (data.image_pending) return source_revision ? { version, source_revision } : undefined
  if (data.has_update) return { version }
}

export function matchesRelease(target: ReleaseTarget, current?: ReleaseTarget) {
  return target.version === current?.version && target.source_revision === current.source_revision
}

export const startUpdate = (target: (ReleaseTarget & { backup_before_update?: boolean }) | { rollback_id: string }) =>
  apiClient.post<UpdateJob>('/updates/jobs', { ...target, request_id: createUuid() })

export const isUpdateRunning = (job: UpdateJob) =>
  !['succeeded', 'failed', 'rolled_back', 'rollback_failed'].includes(job.status)
  || Boolean(job.maintenance_reserved || job.maintenance_cleanup_required)
  || (job.status === 'rollback_failed' && typeof job.recovery_retry_at === 'number')

export const desktopAction = (version: string, operation: 'download' | 'install' | 'cancel') =>
  apiClient.post<UpdateStatus>('/updates/desktop-action', { version, operation })
