import { useQuery } from '@tanstack/react-query'
import { listSettings } from '@/api/settings'
import { useAuth } from '@/features/auth/auth-context-value'
import { workspaceQueryKey } from '@/lib/query-keys'
import { isLivingAgentExperimentEnabled } from '@/lib/workspace-settings'

export function useExperimentalFeatures() {
  const { workspaceId } = useAuth()
  const settings = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'settings'),
    queryFn: ({ signal }) => listSettings({ signal, headers: { 'X-Workspace-ID': workspaceId } }),
    enabled: Boolean(workspaceId),
  })
  return { settings, livingAgentEnabled: !settings.isError && isLivingAgentExperimentEnabled(settings.data) }
}
