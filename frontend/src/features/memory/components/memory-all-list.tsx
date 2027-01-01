import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { History, Info, MoreHorizontal, Pencil, RotateCcw, Trash2 } from 'lucide-react'
import { toast } from '@/lib/notifications'

import { getMemory, listMemoryPage, listMemorySelection, listMemoryRevisions, updateMemory, type MemoryListGroup, type MemoryManagementCounts, type MemorySelectionItem } from '@/api'
import { ClearableSearchInput } from '@/components/shared/clearable-search-input'
import { EmptyState, ErrorState, LoadingState } from '@/components/shared/page-elements'
import { Pagination } from '@/components/shared/pagination'
import { applyRangeSelection, useEscapeKey } from '@/lib/list-selection'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { workspaceQueryKey } from '@/lib/query-keys'
import type { MemoryEntry, MemoryRevision, MemoryZone } from '@/types/memory'
import { formatMemoryTime, memoryCategoryLabel, memoryCategoryOptions, memoryOccurrenceHint, memoryUpdatedHint } from '../memory-display'
import { MemoryTimelinePanel } from './memory-timeline-panel'
import { MemoryGovernancePanel } from './memory-governance-panel'

const zoneOptions: Array<{ zone: MemoryZone; title: string }> = [
  { zone: 'hot', title: '热摘要' },
  { zone: 'recent', title: '近期事件' },
  { zone: 'topics', title: '主题记忆' },
  { zone: 'archive', title: '冷区归档' },
]

function memoryBody(markdown: string | null): string {
  if (!markdown) return ''
  const lines = markdown.split('\n')
  if (lines[0]?.startsWith('# ')) lines.shift()
  while (lines[0] === '') lines.shift()
  return lines.join('\n').trimEnd()
}

export function MemoryAllList({
  busy,
  createAction,
  counts,
  items = [],
  workspaceId,
  onDelete,
  onDeleteMany,
  onRestoreRevision,
  onUpdate,
}: {
  busy: boolean
  createAction?: ReactNode
  items?: MemoryEntry[]
  counts?: MemoryManagementCounts
  workspaceId: string
  onDelete: (id: string) => void
  onDeleteMany: (ids: string[]) => Promise<void>
  onRestoreRevision: (item: MemoryEntry, revision: number) => void
  onUpdate: (id: string, payload: Parameters<typeof updateMemory>[1]) => Promise<void>
}) {
  useUiLocale();
  const [category, setCategory] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [deleteTarget, setDeleteTarget] = useState<MemorySelectionItem[] | null>(null)
  const anchorRef = useRef<string | null>(null)
  const shiftRef = useRef(false)
  const [group, setGroup] = useState<MemoryListGroup>('current')
  const [selectedMeta, setSelectedMeta] = useState<Record<string, MemorySelectionItem>>({})
  const [selectionBusy, setSelectionBusy] = useState(false)
  const [debouncedSearch, setDebouncedSearch] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 200)
    return () => clearTimeout(timer)
  }, [search])
  const filter = { group, category: category ?? undefined, search: debouncedSearch || undefined }
  const pageQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'memory', 'management-page', { ...filter, page, size: pageSize }),
    queryFn: () => listMemoryPage({ ...filter, page, size: pageSize }),
    enabled: Boolean(counts),
  })
  const categoryCounts = counts?.categories[group]
  const groupCount = counts ? (group === 'all' ? counts.total : group === 'archive' ? counts.archived : counts.current) : items.length
  const options = categoryCounts ? Object.keys(categoryCounts).sort((a, b) => a.localeCompare(b, 'zh')) : memoryCategoryOptions(items)
  const query = search.trim().toLocaleLowerCase()
  const visible = useMemo(() => {
    if (counts) return pageQuery.data?.items ?? []
    const byCategory = category ? items.filter((item) => memoryCategoryLabel(item) === category) : items
    if (!query) return byCategory
    return byCategory.filter((item) =>
      `${item.title} ${item.content ?? ''} ${memoryCategoryLabel(item)}`
        .toLocaleLowerCase()
        .includes(query),
    )
  }, [category, items, query, counts, pageQuery.data])
  const total = counts ? pageQuery.data?.total ?? 0 : visible.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const safePage = pageQuery.data?.page ?? Math.min(page, totalPages)
  const pagedVisible = useMemo(
    () => counts ? visible : visible.slice((safePage - 1) * pageSize, safePage * pageSize),
    [counts, pageSize, safePage, visible],
  )
  const pagedVisibleIds = useMemo(() => pagedVisible.map((item) => item.id), [pagedVisible])
  const selected = counts ? [...selectedIds].flatMap((id) => selectedMeta[id] ? [selectedMeta[id]] : []) : items.filter((item) => selectedIds.has(item.id))
  const [selectionFilter, setSelectionFilter] = useState('')
  const filterKey = JSON.stringify(filter)
  const allSelected = counts ? Boolean(total && selectionFilter === filterKey && selectedIds.size >= total) : visible.length > 0 && visible.every((item) => selectedIds.has(item.id))
  const visibleSelected = visible.filter((item) => selectedIds.has(item.id)).length
  const clearSelection = useCallback(() => {
    setSelectedIds(new Set())
    setSelectionFilter('')
    anchorRef.current = null
  }, [])
  useEscapeKey(selectedIds.size > 0, clearSelection)

  async function performSelection(all: boolean, checked = true) {
    if (selectionBusy) return
    setSelectionBusy(true)
    try {
      const matches = await listMemorySelection(all ? {} : filter)
      if (all) { setDeleteTarget(matches); return }
      setSelectedMeta((old) => ({ ...old, ...Object.fromEntries(matches.map((item) => [item.id, item])) }))
      setSelectedIds((old) => {
        const next = new Set(old)
        for (const item of matches) { if (checked) next.add(item.id); else next.delete(item.id) }
        return next
      })
      setSelectionFilter(checked ? filterKey : '')
    } catch (error) {
      toast.error(error instanceof Error ? error : '无法读取记忆选择范围')
    } finally { setSelectionBusy(false) }
  }

  function selectVisible(checked: boolean) {
    if (counts) { void performSelection(false, checked); return }
    setSelectedIds((previous) => {
      const next = new Set(previous)
      for (const item of visible) {
        if (checked) next.add(item.id)
        else next.delete(item.id)
      }
      return next
    })
  }

  function toggleRowSelection(id: string, checked: boolean) {
    setSelectionFilter('')
    if (counts) setSelectedMeta((old) => ({ ...old, ...Object.fromEntries(pagedVisible.map((item) => [item.id, { id: item.id, view_source: item.view_source }])) }))
    const useShift = shiftRef.current
    shiftRef.current = false
    setSelectedIds((previous) => {
      if (useShift && anchorRef.current) {
        return applyRangeSelection(previous, pagedVisibleIds, anchorRef.current, id, checked)
      }
      const next = new Set(previous)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
    anchorRef.current = id
  }

  async function confirmDelete() {
    if (!deleteTarget || busy) return
    try {
      await onDeleteMany(deleteTarget.map((item) => item.id))
      setSelectedIds((previous) => new Set([...previous].filter((id) => !deleteTarget.some((item) => item.id === id))))
      setSelectionFilter('')
      setDeleteTarget(null)
    } catch {
      // The parent displays the API error; keep the selection for retry.
    }
  }

  return (
    <div className="space-y-3">
      <MemoryTimelinePanel workspaceId={workspaceId} />
      {counts ? <div className="flex flex-wrap gap-2" aria-label="记忆范围">
        {([['current', '当前记忆', counts.current], ['archive', '历史归档', counts.archived], ['all', '全部记忆', counts.total]] as const).map(([value, label, count]) => (
          <Button key={value} aria-pressed={group === value} variant={group === value ? 'secondary' : 'ghost'} size="sm"
            onClick={() => { setGroup(value); setCategory(null); setPage(1) }}>{label} <span className="tabular-nums">{count}</span></Button>
        ))}
      </div> : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            onClick={() => { setCategory(null); setPage(1) }}
            size="sm"
            variant={category === null ? 'default' : 'outline'}
          >
            {translateUi("全部", "All")}
            <span className="ml-1.5 font-mono text-[10px] tabular-nums">{groupCount}</span>
          </Button>
          {options.map((label) => (
            <Button
              key={label}
              onClick={() => { setCategory(label); setPage(1) }}
              size="sm"
              variant={category === label ? 'default' : 'outline'}
            >
              {label}
              <span className="ml-1.5 font-mono text-[10px] tabular-nums">
                {categoryCounts?.[label] ?? items.filter((item) => memoryCategoryLabel(item) === label).length}
              </span>
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ClearableSearchInput
            aria-label="搜索记忆"
            containerClassName="w-56"
            inputClassName="h-8 text-xs"
            onChange={(value) => { setSearch(value); setPage(1) }}
            placeholder="搜索标题或内容…"
            value={search}
          />
          {createAction}
          <Button disabled={busy || selectionBusy || !(counts?.total ?? items.length)} onClick={() => counts ? void performSelection(true) : setDeleteTarget(items)} size="sm" variant="outline">
            <Trash2 className="size-3.5" />清空全部
          </Button>
        </div>
      </div>

      {groupCount || selected.length ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border bg-muted/20 px-5 py-2.5">
          <label className="flex items-center gap-3 text-sm">
            <Checkbox
              aria-label="全选当前分类"
              checked={allSelected ? true : visibleSelected > 0 ? 'indeterminate' : false}
              disabled={busy || selectionBusy || !total}
              onCheckedChange={(checked) => selectVisible(checked === true)}
            />
            全选当前分类
          </label>
          <span aria-live="polite" className="text-xs text-muted-foreground">
            {translateUi("已选", "Selected ")} {selected.length} {translateUi("条", " items")}
          </span>
          {selected.length > visibleSelected ? (
            <span className="text-xs text-muted-foreground">
              {translateUi("（另有", " (plus ")} {selected.length - visibleSelected} 条不在本页）
            </span>
          ) : null}
          {selected.length ? <Button disabled={busy} onClick={clearSelection} size="sm" variant="ghost">{translateUi("取消选择", "Deselect")}</Button> : null}
          <Button className="ml-auto" disabled={busy || !selected.length} onClick={() => setDeleteTarget(selected)} size="sm" variant="destructive">
            <Trash2 className="size-3.5" />{busy ? '处理中…' : '删除所选'}
          </Button>
        </div>
      ) : null}

      {counts && pageQuery.isPending ? <LoadingState /> : counts && pageQuery.error ? <ErrorState message={pageQuery.error.message} /> : !groupCount && !counts ? (
        <div className="surface p-2">
          <EmptyState
            description="在报告页底部直接告诉 AI 导师值得记住的内容，或手动新增一条。事件投影记忆同样会出现在这里。"
            title="当前工作区还没有可见记忆"
          />
        </div>
      ) : (
        <section className="surface overflow-hidden">
          <div className="divide-y">
            {pagedVisible.map((item) => (
              <MemoryListRow
                busy={busy}
                item={item}
                key={item.id}
                selected={selectedIds.has(item.id)}
                onSelectShift={(shift) => { shiftRef.current = shift }}
                onSelect={(checked) => toggleRowSelection(item.id, checked)}
                onDelete={() => onDelete(item.id)}
                onOpenDetail={() => setDetailId(item.id)}
                onRestoreRevision={(revision) => onRestoreRevision(item, revision)}
                onUpdate={(payload) => onUpdate(item.id, payload)}
                workspaceId={workspaceId}
              />
            ))}
          </div>
          {!visible.length ? (
            <EmptyState
              description={query ? `没有匹配「${search.trim()}」的记忆，可清空搜索重试。` : '换一个分类，或在报告里让 AI 导师学习新的偏好。'}
              title={query ? '没有匹配的记忆' : '该分类下没有记忆'}
            />
          ) : null}
          {total > pageSize || pageSize !== 20 ? (
            <div className="border-t px-4 py-3">
              <Pagination
                onPageChange={setPage}
                onPageSizeChange={(size) => { setPageSize(size); setPage(1) }}
                page={safePage}
                pageSize={pageSize}
                sizes={[20, 50, 100]}
                total={total}
              />
            </div>
          ) : null}
        </section>
      )}

      <TechnicalDetailDialog
        memoryId={detailId}
        onClose={() => setDetailId(null)}
        workspaceId={workspaceId}
      />
      <AlertDialog onOpenChange={(open) => !busy && !open && setDeleteTarget(null)} open={deleteTarget !== null}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
            <AlertDialogTitle>删除这 {deleteTarget?.length ?? 0} 条记忆？</AlertDialogTitle>
            <AlertDialogDescription>
              这些记忆将从报告和后续召回中移除。普通记忆移入回收站，30 分钟内可恢复。
              {deleteTarget?.some((item) => item.view_source === 'event') ? '来自学习记录的只读记忆将永久删除，无法恢复。' : ''}
              清空全部会处理所有分类中的记忆。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{translateUi("取消", "Cancel")}</AlertDialogCancel>
            <Button disabled={busy} onClick={() => void confirmDelete()} variant="destructive">{busy ? '删除中…' : translateUi("确认删除", "Confirm deletion")}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function MemoryListRow({
  busy,
  item,
  workspaceId,
  onDelete,
  selected,
  onSelect,
  onSelectShift,
  onOpenDetail,
  onRestoreRevision,
  onUpdate,
}: {
  busy: boolean
  item: MemoryEntry
  workspaceId: string
  onDelete: () => void
  selected: boolean
  onSelect: (checked: boolean) => void
  onSelectShift?: (shift: boolean) => void
  onOpenDetail: () => void
  onRestoreRevision: (revision: number) => void
  onUpdate: (payload: Parameters<typeof updateMemory>[1]) => Promise<void>
}) {
  useUiLocale();
  const [revisionOpen, setRevisionOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const readOnly = item.view_source === 'event'
  const sourceCount = item.source_ids?.length ?? 0
  const updated = memoryUpdatedHint(item.updated_at)

  return (
    <div className={`flex items-start gap-3 px-5 py-3.5 ${selected ? 'bg-primary/5' : ''}`}>
      <Checkbox
        aria-label={`选择记忆：${item.title}`}
        checked={selected}
        className="mt-0.5"
        disabled={busy}
        onClickCapture={(event) => onSelectShift?.(event.shiftKey)}
        onCheckedChange={(checked) => onSelect(checked === true)}
      />
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 text-sm font-medium leading-5">{item.title}</p>
        {memoryOccurrenceHint(item) ? <p className="mt-1 text-xs text-muted-foreground">发生时间：{memoryOccurrenceHint(item)}</p> : null}
        <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span>{memoryCategoryLabel(item)}</span>
          {sourceCount ? (
            <>
              <span className="text-border">·</span>
              <span>{sourceCount} {translateUi("个来源", " sources")}</span>
            </>
          ) : null}
          {updated ? (
            <>
              <span className="text-border">·</span>
              <span>{updated}</span>
            </>
          ) : null}
          {readOnly ? (
            <>
              <span className="text-border">·</span>
              <span>来自学习记录（只读）</span>
            </>
          ) : null}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <Button aria-label={`删除记忆：${item.title}`} disabled={busy} onClick={() => setDeleteOpen(true)} size="icon-xs" variant="ghost"><Trash2 className="size-3.5" /></Button>
        {readOnly ? null : (
          <EditMemoryDialog
            busy={busy}
            item={item}
            onUpdate={onUpdate}
            workspaceId={workspaceId}
          />
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button aria-label={`${item.title} 的更多操作`} size="icon-xs" variant="ghost">
                <MoreHorizontal className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem onClick={onOpenDetail}>
              <Info className="size-3.5" />技术详情
            </DropdownMenuItem>
            <DropdownMenuItem disabled={readOnly} onClick={() => setRevisionOpen(true)}>
              <History className="size-3.5" />历史版本
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={busy}
              onSelect={() => setDeleteOpen(true)}
              variant="destructive"
            >
              <Trash2 className="size-3.5" />{translateUi("删除", "Delete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <Dialog onOpenChange={setRevisionOpen} open={revisionOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>历史版本 · {item.title}</DialogTitle>
            <DialogDescription>
              恢复旧版不会覆盖历史，而是基于旧内容创建新的版本。
            </DialogDescription>
          </DialogHeader>
          <RevisionList
            busy={busy}
            currentRevision={item.revision}
            onRestore={(revision) => {
              setRevisionOpen(false)
              onRestoreRevision(revision)
            }}
            workspaceId={workspaceId}
            memoryId={item.id}
          />
        </DialogContent>
      </Dialog>

      <AlertDialog onOpenChange={setDeleteOpen} open={deleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <Trash2 />
            </AlertDialogMedia>
            <AlertDialogTitle>删除“{item.title}”？</AlertDialogTitle>
            <AlertDialogDescription>
              {readOnly ? '这条记忆来自学习记录，将从报告和召回中永久删除，无法恢复。' : '删除后会从报告中移除。30 分钟内可以在 ··· → 回收站直接恢复；之后正文不可恢复。'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{translateUi("取消", "Cancel")}</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={onDelete} variant="destructive">
              {translateUi("确认删除", "Confirm deletion")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function RevisionList({
  busy,
  currentRevision,
  memoryId,
  workspaceId,
  onRestore,
}: {
  busy: boolean
  currentRevision: number
  memoryId: string
  workspaceId: string
  onRestore: (revision: number) => void
}) {
  const revisions = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'memory', 'revisions', memoryId),
    queryFn: () => listMemoryRevisions(memoryId),
  })

  if (revisions.isPending) return <LoadingState />
  if (revisions.isError) return <ErrorState message={revisions.error.message} />

  return (
    <div className="max-h-[55vh] divide-y overflow-auto border-y">
      {(revisions.data ?? []).map((revision) => (
        <RevisionRow
          busy={busy}
          currentRevision={currentRevision}
          key={revision.id}
          onRestore={onRestore}
          revision={revision}
        />
      ))}
    </div>
  )
}

function RevisionRow({
  busy,
  currentRevision,
  revision,
  onRestore,
}: {
  busy: boolean
  currentRevision: number
  revision: MemoryRevision
  onRestore: (revision: number) => void
}) {
  useUiLocale();
  return (
    <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="font-mono text-xs">{translateUi("版本", "Version")} {revision.revision}</p>
          <Badge variant="outline">{revision.operation}</Badge>
          {revision.is_active ? <Badge>当前</Badge> : null}
        </div>
        <p className="mt-2 line-clamp-2 text-xs leading-5 text-muted-foreground">
          {revision.content ?? '正文已按保留策略销毁'}
        </p>
        <p className="mt-1 text-[10px] text-muted-foreground">
          {formatMemoryTime(revision.created_at)} · {revision.reason}
        </p>
      </div>
      <Button
        disabled={busy || revision.revision === currentRevision || revision.content === null}
        onClick={() => onRestore(revision.revision)}
        size="sm"
        variant="outline"
      >
        <RotateCcw className="size-4" />恢复此版
      </Button>
    </div>
  )
}

function EditMemoryDialog({
  busy,
  item,
  workspaceId,
  onUpdate,
}: {
  busy: boolean
  item: MemoryEntry
  workspaceId: string
  onUpdate: (payload: Parameters<typeof updateMemory>[1]) => Promise<void>
}) {
  useUiLocale();
  const [open, setOpen] = useState(false)
  const detail = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'memory', 'detail', item.id),
    queryFn: () => getMemory(item.id),
    enabled: open,
  })
  const [title, setTitle] = useState(item.title)
  const [content, setContent] = useState('')
  const [timeExpression, setTimeExpression] = useState(item.temporal_semantics?.original_expression ?? '')
  const [timezoneName, setTimezoneName] = useState(item.timezone_name || 'Asia/Shanghai')
  const [zone, setZone] = useState<MemoryZone>(item.zone)

  useEffect(() => {
    if (detail.data) {
      setTitle(detail.data.title)
      setContent(memoryBody(detail.data.content))
      setTimeExpression(detail.data.temporal_semantics?.original_expression ?? '')
      setTimezoneName(detail.data.timezone_name || 'Asia/Shanghai')
      setZone(detail.data.zone)
    }
  }, [detail.data])

  async function submit(event: FormEvent) {
    event.preventDefault()
    try {
      await onUpdate({
        expected_revision: detail.data?.revision ?? item.revision,
        title: title.trim(),
        content: content.trim(),
        zone,
        reason: 'user_edit',
        ...(timeExpression !== (detail.data?.temporal_semantics?.original_expression ?? '') ? { time_expression: timeExpression || null } : {}),
        ...(timezoneName !== (detail.data?.timezone_name || 'Asia/Shanghai') ? { timezone_name: timezoneName } : {}),
      })
    } catch {
      await detail.refetch()
      toast.error('保存未完成：记忆可能已在其他窗口更新，已刷新为最新版本后请检查并重试。')
      return
    }
    setOpen(false)
  }

  return (
    <Dialog onOpenChange={setOpen} open={open}>
      <DialogTrigger asChild>
        <Button size="xs" variant="ghost">
          <Pencil className="size-3" />{translateUi("编辑", "Edit")}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form onSubmit={(event) => void submit(event)}>
          <DialogHeader>
            <DialogTitle>编辑记忆</DialogTitle>
            <DialogDescription>
              保存会创建新的版本；如果其他窗口已经修改过，会返回冲突而不是覆盖。
            </DialogDescription>
          </DialogHeader>
          {detail.isPending ? (
            <LoadingState />
          ) : detail.isError ? (
            <ErrorState message={detail.error.message} />
          ) : (
            <div className="space-y-4 py-5">
              <div className="space-y-2">
                <Label htmlFor={`memory-title-${item.id}`}>标题</Label>
                <Input
                  id={`memory-title-${item.id}`}
                  onChange={(event) => setTitle(event.target.value)}
                  value={title}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor={`memory-content-${item.id}`}>{translateUi("内容", "Content")}</Label>
                <Textarea
                  className="min-h-48 font-mono text-xs"
                  id={`memory-content-${item.id}`}
                  onChange={(event) => setContent(event.target.value)}
                  value={content}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor={`memory-time-${item.id}`}>发生时间（保留原始表达）</Label>
                <Input id={`memory-time-${item.id}`} maxLength={120} value={timeExpression} onChange={(event) => setTimeExpression(event.target.value)} placeholder="例如：昨天、2026年10月18日" />
                <p className="text-xs text-muted-foreground">{memoryOccurrenceHint(detail.data ?? item) || '未标注时间'}；留空可清除时间表达。</p>
              </div>
              <div className="space-y-2">
                <Label htmlFor={`memory-timezone-${item.id}`}>时间表达的时区</Label>
                <Input id={`memory-timezone-${item.id}`} value={timezoneName} onChange={(event) => setTimezoneName(event.target.value)} required maxLength={80} />
              </div>
              <div className="space-y-2">
                <Label htmlFor={`memory-zone-${item.id}`}>读取优先级</Label>
                <Select onValueChange={(value) => setZone(value as MemoryZone)} value={zone}>
                  <SelectTrigger id={`memory-zone-${item.id}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {zoneOptions.map((option) => (
                      <SelectItem key={option.zone} value={option.zone}>
                        {option.title}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button disabled={busy || detail.isPending || !title.trim() || !content.trim()} type="submit">
              {translateUi("保存", "Save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/**
 * 工程字段（ID / 版本 / 作用域 / Provider / 哈希）全部收进这里，
 * 普通阅读路径上不再出现。
 */
function TechnicalDetailDialog({
  memoryId,
  workspaceId,
  onClose,
}: {
  memoryId: string | null
  workspaceId: string
  onClose: () => void
}) {
  const memory = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'memory', 'detail', memoryId),
    queryFn: () => getMemory(memoryId ?? ''),
    enabled: Boolean(memoryId),
  })
  const metadata = memory.data
    ? [
        ['lg_memory_id', memory.data.lg_memory_id],
        ['revision', String(memory.data.revision)],
        ['zone', memory.data.zone],
        ['scope', memory.data.session_id ?? memory.data.namespace],
        ['record_kind', memory.data.record_kind],
        ['发生时间', memoryOccurrenceHint(memory.data) ?? '未标注'],
        ['event_at', memory.data.event_at ?? '—'],
        ['timezone', memory.data.timezone_name || 'Asia/Shanghai'],
        ['观测时间', memory.data.temporal_semantics?.observed_at ?? '—'],
        ['provider', memory.data.provider_id],
        ['sha256', memory.data.content_hash],
      ]
    : []

  return (
    <Dialog onOpenChange={(open) => !open && onClose()} open={Boolean(memoryId)}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{memory.data?.title ?? '记忆详情'}</DialogTitle>
          <DialogDescription>技术详情与治理操作</DialogDescription>
        </DialogHeader>
        {memory.isPending ? (
          <LoadingState />
        ) : memory.isError ? (
          <ErrorState message={memory.error.message} />
        ) : memory.data ? (
          <div className="space-y-4">
            <dl className="grid gap-x-4 gap-y-2 rounded-xl bg-muted/45 p-4 text-xs sm:grid-cols-[120px_1fr]">
              {metadata.map(([key, value]) => (
                <div className="contents" key={key}>
                  <dt className="text-muted-foreground">{key}</dt>
                  <dd className="break-all font-mono">{value}</dd>
                </div>
              ))}
            </dl>
            <pre className="max-h-[42vh] overflow-auto whitespace-pre-wrap rounded-xl border p-4 font-mono text-xs leading-6">
              {memory.data.content ?? '正文不可用'}
            </pre>
            <MemoryGovernancePanel key={memory.data.id} memory={memory.data} workspaceId={workspaceId} onForgotten={onClose} />
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
