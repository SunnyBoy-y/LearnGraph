import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState } from 'react'
import { CalendarDays, Copy, ExternalLink, FileText, FolderOpen, ListTodo, Loader2, RefreshCw, UserRound } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { toast } from '@/lib/notifications'
import { AdvancedSettings } from './settings-primitives'

export const FEISHU_READ_FEATURES = [
  ['drive', '云空间列表'], ['document', '云文档正文'], ['task', '任务'], ['calendar', '日历'],
] as const
export const FEISHU_WRITE_FEATURES = [['document', '云文档编辑'], ['drive', '云空间管理']] as const
export type FeishuReadFeature = typeof FEISHU_READ_FEATURES[number][0]
export type FeishuWriteFeature = typeof FEISHU_WRITE_FEATURES[number][0]

export type FeishuAccessStatus = {
  authorized: boolean
  expired?: boolean
  name?: string | null
  read_permissions?: Partial<Record<FeishuReadFeature, boolean>>
  write_permissions?: Partial<Record<FeishuWriteFeature, boolean>>
}

export type FeishuAccessSetup = {
  redirect_uri: string
  developer_url: string
  permissions_url?: string
  read_scopes?: Partial<Record<FeishuReadFeature, string>>
  write_scopes?: Partial<Record<FeishuWriteFeature, string>>
}

function PermissionOption({ label, selected, busy, onChange }: {
  label: string
  selected: boolean
  busy: boolean
  onChange: (selected: boolean) => void
}) {
  return <label className="mx-auto flex size-10 cursor-pointer items-center justify-center rounded transition-colors hover:bg-muted/50 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60">
    <input type="checkbox" aria-label={label} checked={selected} disabled={busy} onChange={event => onChange(event.currentTarget.checked)} className="size-4 shrink-0 cursor-[inherit] accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" />
    <span className="sr-only">{label}</span>
  </label>
}

export function FeishuAccessPanel({ status, setup, setupError, actionError, busy, reads, writes, authorizeUrl, onOpen, onReadChange, onWriteChange, onAuthorize, onRefresh, onRevoke }: {
  status?: FeishuAccessStatus
  setup?: FeishuAccessSetup
  setupError?: string
  actionError?: string
  busy: boolean
  reads: FeishuReadFeature[]
  writes: FeishuWriteFeature[]
  authorizeUrl?: string
  onOpen?: () => void
  onReadChange: (feature: FeishuReadFeature, selected: boolean) => void
  onWriteChange: (feature: FeishuWriteFeature, selected: boolean) => void
  onAuthorize: () => void
  onRefresh: () => void
  onRevoke: () => void
}) {
  useUiLocale();
  const [open, setOpen] = useState(false)
  const resources = [
    { key: 'document', label: '云文档', icon: FileText, readLabel: '云文档正文', writeLabel: '云文档编辑' },
    { key: 'drive', label: '云空间', icon: FolderOpen, readLabel: '云空间列表', writeLabel: '云空间管理' },
    { key: 'task', label: '任务', icon: ListTodo, readLabel: '任务' },
    { key: 'calendar', label: '日历', icon: CalendarDays, readLabel: '日历' },
  ] as const
  const granted = resources.filter(item => status?.authorized && !status.expired && (status.read_permissions?.[item.key] || ((item.key === 'document' || item.key === 'drive') && status.write_permissions?.[item.key])))
  const hasPermissionState = Boolean(status?.read_permissions || status?.write_permissions)
  const stateLabel = status?.expired ? '授权已过期' : !status?.authorized ? '未连接账号' : granted.length ? granted.map(item => item.label).join(' · ') : hasPermissionState ? '未开通访问权限' : '账号已连接'
  const needsAccess = !status?.authorized || status.expired || (hasPermissionState && !granted.length)
  const disabled = busy || !setup || (!reads.length && !writes.length)

  return <Dialog open={open} onOpenChange={value => { setOpen(value); if (value) onOpen?.() }}>
    <section aria-label="飞书访问权限" className="flex items-center gap-3.5 py-1">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted/60 text-muted-foreground"><UserRound className="size-[18px]" /></div>
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-medium">办公账号授权</h3>
        <p role="status" className={`mt-1 flex items-center gap-1.5 text-xs ${needsAccess ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}`}>
          <span className={`size-1.5 shrink-0 rounded-full ${needsAccess ? 'bg-amber-500' : 'bg-emerald-500'}`} aria-hidden="true" />
          <span className="min-w-0 break-words">{stateLabel}</span>
        </p>
        {status?.name && <p className="mt-1 truncate text-xs text-muted-foreground">{status.name}</p>}
        {setupError && <p role="alert" className="mt-1 text-xs text-destructive">{setupError}</p>}
      </div>
      <DialogTrigger asChild><Button type="button" size="sm" variant={needsAccess ? 'default' : 'outline'} className="min-w-24 shrink-0" disabled={busy} aria-label="设置飞书权限">{needsAccess ? '去授权' : '管理权限'}</Button></DialogTrigger>
    </section>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden rounded-lg p-0 sm:max-w-lg">
        <DialogHeader className="shrink-0 px-5 pb-4 pt-5 sm:px-6 sm:pt-6">
          <DialogTitle>飞书访问权限</DialogTitle>
          <DialogDescription className="text-xs">当前已开通：{granted.length ? granted.map(item => item.label).join('、') : status?.authorized && !hasPermissionState ? '待确认' : '无'}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4 sm:px-6">
          <table className="w-full border-collapse text-sm">
            <thead><tr className="border-b border-border text-xs text-muted-foreground"><th scope="col" className="pb-2 text-left font-normal">申请访问</th><th scope="col" className="w-16 pb-2 text-center font-normal">读取</th><th scope="col" className="w-20 pb-2 text-center font-normal">编辑 / 管理</th></tr></thead>
            <tbody>{resources.map(item => <tr key={item.key} className="border-b border-border/50 last:border-0">
              <th scope="row" className="py-2 text-left font-normal"><span className="flex items-center gap-2"><item.icon className="size-4 shrink-0 text-muted-foreground" />{item.label}</span></th>
              <td className="py-1">{setup?.read_scopes?.[item.key] ? <PermissionOption label={item.readLabel} selected={reads.includes(item.key)} busy={busy} onChange={selected => onReadChange(item.key, selected)} /> : <span className="block text-center text-muted-foreground/50">-</span>}</td>
              <td className="py-1">{(item.key === 'document' || item.key === 'drive') && setup?.write_scopes?.[item.key] ? <PermissionOption label={item.writeLabel} selected={writes.includes(item.key)} busy={busy} onChange={selected => onWriteChange(item.key, selected)} /> : <span className="block text-center text-muted-foreground/50">-</span>}</td>
            </tr>)}</tbody>
          </table>
          {(actionError || setupError) && <p role="alert" className="my-3 break-words text-xs text-destructive">{actionError || setupError}</p>}
          <AdvancedSettings title={translateUi("高级设置", "Advanced settings")}>
      {setup && <div className="space-y-4 text-xs leading-5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {setup.permissions_url && <a href={setup.permissions_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline-offset-4 hover:underline">打开飞书权限管理<ExternalLink className="size-3" /></a>}
          <a href={setup.developer_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-muted-foreground underline-offset-4 hover:underline">安全设置<ExternalLink className="size-3" /></a>
        </div>
        <div className="space-y-2">
          <p className="font-medium">飞书重定向 URL</p>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 select-all break-all rounded bg-muted px-2 py-1">{setup.redirect_uri}</code>
            <Button type="button" size="icon" variant="ghost" className="size-8 shrink-0" title="复制回调地址" aria-label="复制回调地址" onClick={async () => {
              try {
                await navigator.clipboard.writeText(setup.redirect_uri)
                toast.success('已复制重定向 URL')
              } catch {
                toast.error('复制失败，请选中地址手动复制')
              }
            }}><Copy className="size-3.5" /></Button>
          </div>
        </div>
        <dl className="space-y-2 text-muted-foreground">
          {FEISHU_READ_FEATURES.map(([key, label]) => setup.read_scopes?.[key] && <div key={key} className="flex flex-wrap justify-between gap-x-3 gap-y-1"><dt>{label}</dt><dd className="min-w-0 break-all font-mono">{setup.read_scopes[key]}</dd></div>)}
          {FEISHU_WRITE_FEATURES.map(([key, label]) => setup.write_scopes?.[key] && <div key={key} className="flex flex-wrap justify-between gap-x-3 gap-y-1"><dt>{label}</dt><dd className="min-w-0 break-all font-mono">{setup.write_scopes[key]}</dd></div>)}
        </dl>
        <p className="text-muted-foreground">先在飞书应用中开通所选用户权限，再重新授权。首次接入或遇到 20029 错误时，将回调地址添加到安全设置。</p>
      </div>}
      {(status?.authorized || status?.expired) && <Button type="button" variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive" disabled={busy} onClick={onRevoke}>取消授权</Button>}
          </AdvancedSettings>
        </div>
        <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border px-5 py-4 sm:px-6">
          <span className="text-xs text-muted-foreground">已选择 {reads.length + writes.length} 项</span>
          <div className="flex items-center gap-2">
            {authorizeUrl ? <>
              <Button type="button" variant="ghost" size="icon" className="size-8" disabled={busy} onClick={onRefresh} aria-label="刷新授权状态" title="刷新授权状态"><RefreshCw className="size-3.5" /></Button>
              <Button asChild size="sm"><a href={authorizeUrl} target="_blank" rel="noopener noreferrer">前往飞书授权<ExternalLink className="size-3.5" /></a></Button>
            </> : <Button type="button" size="sm" disabled={disabled} onClick={onAuthorize}>{busy && <Loader2 className="size-3.5 animate-spin" />}继续授权<ExternalLink className="size-3.5" /></Button>}
          </div>
        </footer>
      </DialogContent>
  </Dialog>
}
