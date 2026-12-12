import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ListChecks } from 'lucide-react'
import { ApiError } from '@/api/client'
import { channelTasks, type ChannelTaskDetail } from '@/api/channel-tasks'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { workspaceQueryKey } from '@/lib/query-keys'
import { createUuid } from '@/lib/uuid'

const statusLabels: Record<string, string> = {
  get queued() { return translateUi("排队中", "Queued") }, get running() { return translateUi("执行中", "Running") }, blocked: '需要处理', watching: '持续检查中',
  get cancelled() { return translateUi("已取消", "Canceled") }, get completed() { return translateUi("已完成", "Completed") },
}
const deliveryLabels: Record<string, string> = {
  pending: '等待回传', sending: '正在回传', delivered: '回传已获平台接受',
  unchanged: '没有值得通知的新变化', unknown: '未确认送达，请先查看原会话',
  failed: '回传失败', none: '尚无回传',
}
const readable = (labels: Record<string, string>, value: string) => labels[value] ?? '状态待确认'
type Draft = { version: number; goal: string; resources: string[]; sourceKey: string }

export function ChannelTasksDialog({ workspaceId, conversationId, title }: {
  workspaceId: string; conversationId: string; title: string
}) {
  useUiLocale();
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState('')
  const key = workspaceQueryKey(workspaceId, 'channel-background-tasks', conversationId)
  const list = useQuery({
    queryKey: key, queryFn: () => channelTasks.list(conversationId), enabled: open && !selected,
    refetchInterval: open && !selected ? 10_000 : false,
  })
  return <Dialog open={open} onOpenChange={v => { setOpen(v); if (!v) setSelected('') }}>
    <DialogTrigger asChild>
      <Button type="button" variant="ghost" size="sm" aria-label="后台任务" title="查看本会话的后台任务">
        <ListChecks className="size-4" /><span className="hidden sm:inline">后台任务</span>
      </Button>
    </DialogTrigger>
    {open && <DialogContent className="max-h-[85dvh] overflow-y-auto break-words">
      <DialogHeader>
        <DialogTitle>{selected ? '任务详情' : '后台任务'}</DialogTitle>
        <DialogDescription className="break-all">{title} · 仅显示这个会话的任务</DialogDescription>
      </DialogHeader>
      {selected ? <>
        <Button type="button" className="w-fit" size="sm" variant="ghost" onClick={() => setSelected('')}>
          <ArrowLeft className="size-4" />返回任务列表
        </Button>
        <TaskDetail key={selected} workspaceId={workspaceId} conversationId={conversationId} id={selected} />
      </> : list.isError ? <Retry onClick={() => void list.refetch()} /> : list.isPending ? <p role="status">{translateUi("读取中…", "Loading…")}</p> :
        !list.data.tasks.length ? <p className="text-muted-foreground">还没有后台任务。需要多份资料或持续检查的请求会出现在这里。</p> :
          <ul className="divide-y">{list.data.tasks.map(item => <li key={item.id}>
            <button type="button" onClick={() => setSelected(item.id)} className="flex w-full items-start justify-between gap-3 rounded py-3 text-left hover:bg-accent focus-visible:outline">
              <span className="min-w-0 break-all">{item.goal}</span><span className="shrink-0 text-xs text-muted-foreground">{readable(statusLabels, item.status)}</span>
            </button>
          </li>)}</ul>}
    </DialogContent>}
  </Dialog>
}

function Retry({ onClick }: { onClick: () => void }) {
  useUiLocale();
  return <div role="alert">任务暂时无法读取。 <Button size="sm" variant="outline" onClick={onClick}>{translateUi("重试", "Retry")}</Button></div>
}

function TaskDetail({ workspaceId, conversationId, id }: {workspaceId: string; conversationId: string; id: string}) {
  useUiLocale();
  const cache = useQueryClient()
  const base = workspaceQueryKey(workspaceId, 'channel-background-tasks', conversationId)
  const key = [...base, id]
  const [draft, setDraft] = useState<Draft | null>(null)
  const [confirmVersion, setConfirmVersion] = useState<number | null>(null)
  const [error, setError] = useState('')
  const task = useQuery({ queryKey: key, queryFn: () => channelTasks.detail(conversationId, id),
    refetchInterval: query => {
      const row = query.state.data
      return row && (row.can_change || row.delivery_status === 'sending') ? 5_000 : false
    } })
  const update = useMutation({
    mutationFn: (op: { kind: 'revise'; draft: Draft } | { kind: 'cancel'; version: number }) =>
      op.kind === 'cancel'
        ? channelTasks.cancel(conversationId, id, { request_id: createUuid(), expected_version: op.version })
        : channelTasks.revise(conversationId, id, { request_id: createUuid(), expected_version: op.draft.version,
            goal: op.draft.goal.trim(), resources: op.draft.resources }),
    onSuccess: (next: ChannelTaskDetail) => {
      setError(''); setDraft(null); setConfirmVersion(null); cache.setQueryData(key, next)
      void cache.invalidateQueries({ queryKey: base, exact: true })
    },
    onError: cause => {
      setError(cause instanceof ApiError && cause.status === 409 ? '任务状态已变化，请根据最新版本重新操作。' : '操作未确认，请刷新任务后核对。')
      setConfirmVersion(null); void task.refetch()
    },
  })
  if (task.isError) return <Retry onClick={() => void task.refetch()} />
  if (!task.data) return <p role="status">读取任务详情…</p>
  const row = task.data
  const platform = row.channel === 'wechat' ? translateUi("微信", "WeChat") : translateUi("飞书", "Feishu")
  const origin = row.conversation_title.startsWith(platform) ? row.conversation_title : platform + ' · ' + row.conversation_title
  const sourceKey = JSON.stringify([row.source_restricted, ...row.resources.map(f => f.id)])
  const beginEdit = () => {setError(''); setConfirmVersion(null); setDraft({sourceKey,version:row.version,goal:row.source_restricted ? '' : row.goal,resources:row.resources.map(f=>f.id)})}
  const changed = draft && (draft.goal.trim() !== row.goal || draft.resources.length !== row.resources.length)
  return <div className="grid min-w-0 gap-3">
    <p className="break-all font-medium">{row.goal}</p>
    <p className="text-xs text-muted-foreground" aria-live="polite">{readable(statusLabels,row.status)} · 第 {row.version} 版 · {readable(deliveryLabels,row.delivery_status)}</p>
    <p>{translateUi("来源：", "Source: ")}{origin}</p>
    {row.watch_interval_seconds && <p>持续检查 · 第 {row.cycle} 次 · 仅在出现值得通知的变化时回传</p>}
    {row.source_restricted && <p>部分资料已移除或不可访问，原目标与结果不再显示。</p>}
    {row.resources.length > 0 && <section><h3 className="font-medium">任务资料（{row.completed_files}/{row.resources.length} 已处理）</h3>
      <ul className="list-inside list-disc text-muted-foreground">{row.resources.map(f=><li className="break-all" key={f.id}>{f.name}</li>)}</ul></section>}
    {row.result && <section><h3 className="font-medium">{row.delivery_status === 'unknown' ? '待核对的回传内容' : row.status === 'blocked' ? '阻塞原因' : '任务结果'}</h3><p className="whitespace-pre-wrap break-all">{row.result}</p></section>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {draft && row.can_change && draft.sourceKey !== sourceKey ? <div role="alert">资料权限已变化，请重新选择保留的资料。 <Button size="sm" variant="outline" onClick={beginEdit}>重新调整</Button></div> : draft && row.can_change ? <form className="grid gap-2" onSubmit={e=>{e.preventDefault(); if(changed && draft.version===row.version && draft.goal.trim()) update.mutate({kind:'revise',draft})}}>
      <label>新任务目标<Textarea value={draft.goal} maxLength={16000} onChange={e=>setDraft({...draft,goal:e.target.value})} /></label>
      {row.resources.length > 0 && <fieldset><legend>保留的资料</legend>{row.resources.map(file=><label key={file.id} className="flex items-center gap-2">
        <input type="checkbox" checked={draft.resources.includes(file.id)} onChange={e=>setDraft({...draft,resources:e.target.checked?[...draft.resources,file.id]:draft.resources.filter(x=>x!==file.id)})}/>{file.name}
      </label>)}</fieldset>}
      {draft.version !== row.version && <p role="alert">其他入口已更新此任务。请放弃这次编辑，再根据新版本调整。</p>}
      <div className="flex gap-2"><Button type="submit" size="sm" disabled={update.isPending || !changed || draft.version!==row.version || !draft.goal.trim()}>保存调整</Button>
      <Button type="button" variant="ghost" size="sm" disabled={update.isPending} onClick={()=>setDraft(null)}>放弃编辑</Button></div>
    </form> : confirmVersion !== null && row.can_change ? <div className="grid gap-2"><p>取消后将停止后续处理，已发送的消息不会被撤回。</p>
      <div className="flex gap-2"><Button size="sm" variant="destructive" disabled={update.isPending || row.version!==confirmVersion} onClick={()=>update.mutate({kind:'cancel',version:confirmVersion})}>确认取消任务</Button>
      <Button type="button" size="sm" variant="ghost" disabled={update.isPending} onClick={()=>setConfirmVersion(null)}>保留任务</Button></div></div>
    : row.can_change && <div className="flex flex-wrap gap-2"><Button variant="outline" size="sm" onClick={beginEdit}>调整任务</Button>
      <Button variant="ghost" size="sm" onClick={()=>{setError(''); setConfirmVersion(row.version)}}>{translateUi("取消任务", "Cancel task")}</Button></div>}
  </div>
}
