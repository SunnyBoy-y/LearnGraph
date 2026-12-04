import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'

import { getMemoryManagementCounts } from '@/api'
import { workspaceQueryKey } from '@/lib/query-keys'
import type { MemoryEntry } from '@/types/memory'

type PendingGroup = 'drafts' | 'needs_confirmation' | 'disputed' | 'inferred'

export function matchesPendingGroup(item: MemoryEntry, group: PendingGroup): boolean {
  if (group === 'inferred') {
    const lifecycle = item.lifecycle_status ?? 'active'
    const ledger = item.ledger_status ?? 'active'
    return (
      item.assertion_type === 'inferred' &&
      lifecycle !== 'retracted' &&
      lifecycle !== 'forgotten' &&
      ledger !== 'retracted' &&
      ledger !== 'superseded' &&
      ledger !== 'forgotten'
    )
  }
  return item.lifecycle_status === group
}

/** Counts are fetched without loading memory or draft bodies. */
export function usePendingMemorySummary(workspaceId?: string) {
  const { data } = useQuery({
    queryKey: workspaceQueryKey(workspaceId ?? '', 'memory', 'management-counts'),
    queryFn: () => getMemoryManagementCounts(),
    enabled: Boolean(workspaceId),
  })
  return useMemo(() => {
    const counts = data?.pending ?? { drafts: 0, needs_confirmation: 0, disputed: 0, inferred: 0 }
    return { counts, total: Object.values(counts).reduce((sum, count) => sum + count, 0) }
  }, [data])
}
