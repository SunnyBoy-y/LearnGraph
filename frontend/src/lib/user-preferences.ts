import { useContext } from 'react'
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query'
import { authStore } from '@/api/auth-store'
import { apiClient } from '@/api/client'
import { workspaceQueryKey } from '@/lib/query-keys'

export type Preference<T> = { value: T; revision: number }
export type PreferenceScope = ReturnType<typeof preferenceScope>

export function preferenceScope(workspaceId?: string) {
  const auth = authStore.getSession()
  const id = workspaceId ?? auth?.workspaceId ?? ''
  const enabled = Boolean(auth?.userId && auth.accessToken && id && auth.workspaceId === id)
  return {
    workspaceId: id,
    userId: enabled ? auth?.userId : undefined,
    enabled,
    headers: enabled ? { Authorization: `Bearer ${auth!.accessToken}`, 'X-Workspace-ID': id } : undefined,
  }
}

const standaloneClient = new QueryClient()

export function useUserPreference<T>(path: string, workspaceId?: string, active = true) {
  const scope = preferenceScope(workspaceId)
  const client = useContext(QueryClientContext) ?? standaloneClient
  const queryKey = workspaceQueryKey(scope.workspaceId, 'user-preference', scope.userId, path)
  const query = useQuery({
    queryKey, enabled: scope.enabled && active, staleTime: 15_000, retry: false,
    queryFn: ({ signal }) => apiClient.get<Preference<T>>(path, { headers: scope.headers, signal }),
  }, client)
  function accept(saved: Preference<T>) {
    // A read started before the write must not replace its acknowledged revision.
    void client.cancelQueries({ queryKey, exact: true });
    client.setQueryData<Preference<T>>(queryKey, current => !current || current.revision <= saved.revision ? saved : current)
  }
  return { ...query, scope, accept }
}
