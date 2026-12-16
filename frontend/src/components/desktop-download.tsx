import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowDownToLine, RefreshCw } from 'lucide-react'
import { desktopAction, type UpdateStatus } from '@/api/updates'
import { Button } from '@/components/ui/button'
import { tx } from '@/lib/i18n'
import { toast } from '@/lib/notifications'

const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`

export function DesktopDownload({ data }: { data: UpdateStatus }) {
  const client = useQueryClient()
  const action = useMutation({
    mutationFn: (operation: 'download' | 'install' | 'cancel') => desktopAction(data.latest!.version, operation),
    onSuccess: value => client.setQueryData(['deployment-updates'], value),
    onError: (error: Error) => toast.error(error.message),
  })
  const transfer = data.transfer?.version === data.latest?.version ? data.transfer : undefined
  const busy = transfer?.state === 'downloading' || transfer?.state === 'installing'
  const ready = transfer?.state === 'ready'
  const mac = data.package === 'dmg'
  const label = mac ? tx('打开 DMG', 'Open DMG') : transfer?.kind === 'setup'
    ? tx('退出并打开安装包', 'Quit and open installer') : tx('重启并更新', 'Restart and update')
  if (transfer?.state === 'opened') return <p role="status">{tx('已打开安装镜像，请退出 LearnGraph 并运行镜像中的安装工具。', 'Quit LearnGraph and run the installer in the opened image.')}</p>
  return <div className="grid gap-2 text-sm">
    {transfer?.error && <p role="alert" className="text-destructive">{transfer.error}</p>}
    {transfer?.total && transfer.mode !== 'scanning' && !transfer.error ? <div role="status" className="grid gap-1 text-xs text-muted-foreground">
      <div className="flex justify-between gap-2">
        <span>{ready ? tx('校验通过', 'Verified') : transfer.mode === 'delta' ? tx('增量下载', 'Delta download') : tx('完整下载', 'Full download')}</span>
        <span>{mb(transfer.received ?? 0)} / {mb(transfer.total)}</span>
      </div>
      <progress className="h-1.5 w-full accent-primary" aria-label={tx('下载进度', 'Download progress')} value={transfer.received ?? 0} max={transfer.total} />
    </div> : null}
    <div className="flex flex-wrap gap-2">
      <Button size="sm" disabled={busy || action.isPending} onClick={() => action.mutate(ready ? 'install' : 'download')}>
        {busy ? <RefreshCw className="size-4 animate-spin" /> : <ArrowDownToLine className="size-4" />}
        {ready ? label : transfer?.state === 'installing' ? tx('正在更新…', 'Updating…') : busy
          ? transfer?.mode === 'scanning' ? tx('正在比对本地文件…', 'Comparing files…') : tx('正在下载并校验…', 'Downloading and verifying…')
          : mac ? tx('下载 DMG 更新', 'Download DMG update') : tx('下载更新', 'Download update')}
      </Button>
      {ready && <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => action.mutate('cancel')}>{tx('取消', 'Cancel')}</Button>}
    </div>
  </div>
}
