import { ShieldAlert } from 'lucide-react'
import type { ACPPendingPermission } from '@/api/acp'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/lib/i18n'

export function ACPPermissionBanner({
  permissions,
  onResolve,
}: {
  permissions: ACPPendingPermission[]
  onResolve: (requestId: string, outcome: 'selected' | 'cancelled', optionId?: string) => void
}) {
  const { tx } = useI18n()
  if (permissions.length === 0) return null

  return (
    <div className="mb-2 space-y-2">
      {permissions.map((item) => {
        const title = item.tool_call?.title ?? tx('工具执行审批', 'Tool approval')
        const kind = item.tool_call?.kind
        return (
          <div
            key={item.request_id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50/90 px-3 py-2 text-xs text-amber-950"
          >
            <div className="flex min-w-0 items-center gap-2">
              <ShieldAlert className="size-4 shrink-0 text-amber-600" />
              <span className="truncate font-medium">{title}</span>
              {kind ? <Badge variant="outline">{kind}</Badge> : null}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {item.options.map((option) => {
                const optionId = option.optionId ?? option.option_id ?? ''
                if (!optionId) return null
                const isReject = (option.kind ?? '').startsWith('reject')
                return (
                  <Button
                    key={optionId}
                    type="button"
                    size="sm"
                    variant={isReject ? 'outline' : 'default'}
                    className="h-6 px-2.5 text-xs"
                    onClick={() => onResolve(item.request_id, 'selected', optionId)}
                  >
                    {option.name ?? optionId}
                  </Button>
                )
              })}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-xs"
                onClick={() => onResolve(item.request_id, 'cancelled')}
              >
                {tx('取消', 'Cancel')}
              </Button>
            </div>
          </div>
        )
      })}
    </div>
  )
}
