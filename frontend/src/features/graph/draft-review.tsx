import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronLeft, ChevronRight, GitCompareArrows, List, Minus, Network, Paperclip, Pencil, Plus, Redo2, RefreshCw, Undo2, X } from 'lucide-react'
import { authStore } from '@/api/auth-store'
import { originNames, readReview, relationNames, reviewPageSize, type Counts, type DraftEdit, type DraftReview, type GraphComparison, type ReviewRow } from '@/api/knowledge'
import { confirmGraphChangeSet, redoGraphChangeSet, rejectGraphChangeSet, undoGraphChangeSet } from '@/api/sessions'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { workspaceQueryKey } from '@/lib/query-keys'
import { SourceText } from './relation-evidence'

type Review = ReturnType<typeof useDraftReview>
type Direction = 'undo' | 'redo'
type Decision = 'confirm' | 'reject' | Direction
type Decide = (decision: Decision, version: number, revision?: number) => void | Promise<void>
type Change = Omit<DraftEdit, 'version'>
const total = (c: Counts) => c.nodes + c.edges + c.materials
const status = { proposed: '待审阅', confirmed: '已采纳', rejected: '已放弃', undone: '已撤销' }
const material = { core: '核心资料', example: '示例', supplement: '补充资料', exercise: '练习', extension: '拓展' }
const fieldClass = 'block w-full min-w-0 rounded-md border bg-background p-2 text-sm text-foreground'

export function useDraftReview(workspace: string, session: string, id: string, graph?: string) {
  const client = useQueryClient()
  const scope = useId()
  const submitting = useRef(false)
  const [delegated, setDelegated] = useState(false)
  const [position, setPosition] = useState({ id, start: 0, key: '' })
  const [inspection, setInspection] = useState<{ id: string; focused: boolean }>()
  const [view, setView] = useState<{id: string; mode: GraphComparison}>({ id, mode: 'diff' })
  const start = position.id === id ? position.start : 0
  const prefix = workspaceQueryKey(workspace, 'graph-review', session, id)
  const key = [...prefix, start]
  const query = useQuery({ queryKey: key, queryFn: () => readReview(session, id, start), enabled: !!(session && id),
    // The overlay covers every page. Keep its canvas mounted while fetching the selected row.
    placeholderData: (previous, source) => prefix.every((part, i) => source?.queryKey[i] === part) ? previous : undefined,
    staleTime: 0, retry: false, gcTime: 0, refetchOnWindowFocus: 'always' })
  const draft = query.data
  const mismatch = !!(graph && draft && draft.graph_id !== graph)
  const edit = useMutation({ mutationFn: (input: DraftEdit) => readReview(session, id, start, input),
    onSuccess(updated) {
      client.setQueryData(key, updated)
      void client.invalidateQueries({ queryKey: prefix, predicate: q => q.queryKey.at(-1) !== start })
    },
    onError() { void query.refetch() },
  })
  const decision = useMutation({ mutationFn: (action: Decision) => {
    if (action === 'undo') return undoGraphChangeSet(session, id, draft?.current_revision)
    if (action === 'redo') {
      if (!draft) throw new Error('请重新读取图谱后重做。')
      return redoGraphChangeSet(session, id, draft.current_revision)
    }
    if (action === 'reject') return rejectGraphChangeSet(session, id, '', draft?.version)
    return confirmGraphChangeSet(session, id, draft?.version)
  }, onSuccess: async result => {
    void client.invalidateQueries({ queryKey: ['graph-node-resources', result.graph_id] })
    await Promise.all([['graph-review', session], ['graphs'], ['graph', result.graph_id], ['messages', session],
      ['graph-change-sets', session], ['node-relations'], ['sessions'], ['node-resources']].map(parts =>
      client.invalidateQueries({ queryKey: workspaceQueryKey(workspace, ...parts) })))
  }, onError() { void query.refetch() } })
  const pending = delegated || decision.isPending || edit.isPending || query.isFetching
  async function decide(action: Decision, onDecision?: Decide) {
    if (!draft || pending || submitting.current) return
    submitting.current = true
    setDelegated(true)
    try {
      if (!onDecision) await decision.mutateAsync(action)
      else if (action === 'undo' || action === 'redo') await onDecision(action, draft.version, draft.current_revision)
      else await onDecision(action, draft.version)
    } catch {
      // Local mutations and the chat owner report decision errors.
      if (onDecision) void query.refetch()
    } finally {
      submitting.current = false
      setDelegated(false)
    }
  }
  function select(row: string) {
    if (!draft) return
    const [group, index] = row.split(':')
    const offset = (group === 'nodes' ? 0 : draft.total.nodes) + (group === 'materials' ? draft.total.edges : 0)
    const newStart = Math.floor((offset + Number(index)) / reviewPageSize) * reviewPageSize
    setPosition({ id, start: newStart, key: row })
  }
  return { workspace, scope, draft: mismatch || query.isError ? undefined : draft, select, selected: position.id === id ? position.key : '',
    comparison: view.id === id ? view.mode : 'diff' as GraphComparison,
    compare: (mode: GraphComparison) => setView({ id, mode }),
    inspecting: !!id && inspection?.id === id, focused: inspection?.id === id && inspection.focused,
    inspect: (open: boolean) => {
      setInspection(open ? { id, focused: false } : undefined)
      setPosition({ id, start, key: '' })
    },
    inspectChange: (row: string) => { select(row); setInspection({ id, focused: true }) },
    loadingPage: query.isPlaceholderData,
    pending, decide,
    page: (next: number) => setPosition({ id, start: next, key: '' }),
    error: mismatch ? '这份草案属于另一张图谱。' : (query.error || edit.error || decision.error)?.message,
    refresh: () => { edit.reset(); decision.reset(); void query.refetch() },
    save: (change: Change) => draft && !pending && edit.mutate({ ...change, version: draft.version }) }
}

function useReviewShortcuts(scope: string, enabled: boolean, toolbar: boolean, move: (direction: Direction) => boolean) {
  const active = useRef(false)
  useEffect(() => {
    if (!enabled) return
    const owner = (target: Element) => target.closest<HTMLElement>('[data-review-scope]')?.dataset.reviewScope
    const activate = (event: Event) => {
      if (event.target instanceof Element) active.current = owner(event.target) === scope
    }
    function keydown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || !(event.ctrlKey || event.metaKey)) return
      const key = event.key.toLowerCase()
      if (key !== 'z' && (key !== 'y' || event.shiftKey)) return
      const target = event.target instanceof Element ? event.target : document.activeElement
      if (!target || target.closest('input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox]')) return
      const current = owner(target)
      if (current !== scope) {
        if (current || document.querySelector('[role=dialog][data-state=open]')) return
        // A click may unmount the originating button (e.g. after applying a proposal).
        if (target !== document.body && !(toolbar && target.closest('.react-flow, .graph-workbench-canvas'))) return
        if (!toolbar && !active.current) return
      }
      if (move(key === 'y' || event.shiftKey ? 'redo' : 'undo')) event.preventDefault()
    }
    document.addEventListener('pointerdown', activate, true)
    document.addEventListener('focusin', activate, true)
    window.addEventListener('keydown', keydown)
    return () => {
      document.removeEventListener('pointerdown', activate, true)
      document.removeEventListener('focusin', activate, true)
      window.removeEventListener('keydown', keydown)
    }
  }, [enabled, scope, toolbar, move])
}

function ChangeRow({ row, draft, review, editable, onSelect }: {
  row: ReviewRow; draft: DraftReview; review: Review; editable: boolean; onSelect: (key: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const { group, index, key, change: c } = row
  const ignored = draft.ignored.includes(key)
  const dependent = ignored && !draft.excluded.includes(key)
  const selected = review.selected === key
  const heading = group === 'nodes' ? `${c.node_id ? '修订' : '新增'} · ${c.label}` : group === 'edges'
    ? row.labels.join(' → ') : `${material[c.relation_type as keyof typeof material] || '资料'} · ${row.labels[0]}`
  return <article ref={el => { if (el && selected) el.scrollIntoView?.({ block: 'nearest' }) }}
    className={`min-w-0 border-t px-1 py-3 ${selected ? 'bg-emerald-500/5' : ''}`}>
    <div className="flex items-start justify-between gap-1">
      <button className={`min-w-0 text-left text-sm font-semibold ${ignored ? 'text-muted-foreground line-through' : ''}`} onClick={() => onSelect(key)}>{heading}</button>
      {editable && !dependent && <Button className="shrink-0" size="xs" variant="ghost" disabled={review.pending}
        onClick={() => review.save({ group, index, action: ignored ? 'restore' : 'exclude' })}>
        {ignored ? <Undo2 /> : <X />}{ignored ? '恢复' : '排除'}</Button>}
    </div>
    {dependent && <p className="text-xs text-muted-foreground">随上级改动一同排除</p>}
    {c.relation && <div className="mt-1 text-xs font-medium text-emerald-700 dark:text-emerald-400">{relationNames[c.relation]}{c.origin && ` · ${originNames[c.origin]}`}</div>}
    {c.previous_relation && <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">同时移除正式图中的「{relationNames[c.previous_relation]}」{c.previous_relation === 'prerequisite' && '，取消这项先修要求'}。</p>}
    {!ignored && <>
      {editable && !!row.alternatives?.length && <label className="my-2 block text-xs">原图已有：{row.alternatives.map(e => relationNames[e.relation]).join('、')}
        <select className={`${fieldClass} mt-1`} value={row.replacement_pending ? 'pending' : c.replace_edge_id || ''} disabled={review.pending}
          onChange={e => review.save({ group, index, action: 'replace', replace_edge_id: e.target.value || null })}>
          {row.replacement_pending && <option value="pending" disabled>请选择处理方式</option>}
          <option value="">保留原关系，另增联系</option>
          {row.alternatives.map(e => <option value={e.id} key={e.id}>替换「{relationNames[e.relation]}」</option>)}
        </select>
      </label>}
      {row.issue && <p className="my-2 text-xs text-amber-700 dark:text-amber-300">{row.issue}</p>}
      {row.before && <p className="my-1 text-xs text-muted-foreground">原内容：{row.before.join(' · ')}</p>}
      {editing ? <form className="mt-2 grid min-w-0 gap-2" onSubmit={event => {
        event.preventDefault()
        const fields = Object.fromEntries(new FormData(event.currentTarget))
        review.save({ group, index, action: 'edit', ...fields })
      }}>
        {c.relation ? <>
          <select name="relation" aria-label="关系类型" defaultValue={c.relation} className={fieldClass}>
            {Object.entries(relationNames).filter(([k]) => k !== 'contains' && k !== c.previous_relation).map(([k, name]) =>
              <option value={k} key={k}>{name}</option>)}
          </select>
          <textarea name="conditions" aria-label="适用条件" placeholder="适用条件" className={fieldClass} maxLength={1000} defaultValue={c.conditions} />
        </> : <>
          <input name="label" required aria-label="节点名" className={fieldClass} maxLength={200} defaultValue={c.label} />
          <textarea name="description" required aria-label="节点描述" className={fieldClass} maxLength={2000} defaultValue={c.description} />
        </>}
        <textarea name="rationale" aria-label="判断理由" required className={fieldClass} maxLength={1000} defaultValue={c.rationale} />
        <div className="flex gap-1"><Button size="xs" type="submit" disabled={review.pending}>保存修改</Button>
          <Button size="xs" variant="ghost" type="button" onClick={() => setEditing(false)}>取消</Button></div>
      </form> : <>
        {c.description && <p className="mt-1 text-xs leading-relaxed">{c.description}</p>}
        {c.rationale && <p className="mt-1 text-xs leading-relaxed">{c.rationale}</p>}
        {c.conditions && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">适用条件：{c.conditions}</p>}
        {editable && group !== 'materials' && c.relation !== 'contains' && <Button disabled={review.pending} className="mt-1" size="xs" variant="ghost" onClick={() => setEditing(true)}><Pencil />修改{c.relation ? '关系' : '节点'}</Button>}
      </>}
      {row.sources.length > 0 && <details className="mt-1" open={selected || group === 'materials'}>
        <summary className="cursor-pointer text-xs font-medium text-emerald-700 dark:text-emerald-400">原文依据 · {row.sources.length} 处</summary>
        {row.sources.map((source, i) => <SourceText key={i} source={source} workspace={review.workspace} />)}
      </details>}
    </>}
  </article>
}

function DiffStats({draft}: {draft: DraftReview}) {
  const {overlay} = draft
  if (!overlay) return <span className="text-xs text-muted-foreground">{total(draft.active)} 项变更</span>
  const additions = overlay.nodes.filter(n => n.added).length + overlay.edges.length
  const removals = overlay.edges.filter(e => e.replace_edge_id && e.previous_relation).length
  const edits = overlay.nodes.filter(n => !n.added).length
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-medium tabular-nums" aria-label="与原图比较">
    <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400"><Plus size={14} />新增 {additions}</span>
    <span className="inline-flex items-center gap-1 text-rose-700 dark:text-rose-400"><Minus size={14} />删除 {removals}</span>
    <span className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400"><Pencil size={13} />修改 {edits}</span>
    {!!draft.active.materials && <span className="inline-flex items-center gap-1"><Paperclip size={13} />引用 {draft.active.materials}</span>}
  </div>
}

function ComparisonSwitch({ review }: { review: Review }) {
  return <div className="flex items-center rounded-md bg-muted p-0.5" role="group" aria-label="图谱对照">
    {([['original','原图'],['diff','差异'],['preview','采纳后']] as const).map(([mode, label]) => <button key={mode} type="button"
      aria-pressed={review.comparison === mode} onClick={() => review.compare(mode)} className="rounded px-2.5 py-1 text-xs text-muted-foreground aria-pressed:bg-background aria-pressed:font-medium aria-pressed:text-foreground aria-pressed:shadow-sm">{label}</button>)}
  </div>
}

function AllChanges({ review }: { review: Review }) {
  const open = review.inspecting && !review.focused
  const ignored = review.draft?.ignored.length
  return <Button size="xs" variant={open ? 'secondary' : 'ghost'} aria-pressed={open} onClick={() => review.inspect(!open)}>
    <List />全部条目{ignored ? ` · 已排除 ${ignored}` : ''}
  </Button>
}

function ReviewDetails({ review, draft, editable, graphLink, inline, onMap }: {
  review: Review; draft: DraftReview; editable: boolean; graphLink?: ReactNode; inline?: boolean; onMap?: boolean
}) {
  const showAll = !onMap || !review.focused || !review.selected
  const rows = showAll ? draft.rows : draft.rows.filter(row => row.key === review.selected)
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1" style={{ maxHeight: inline ? '26rem' : undefined }}>
    <div className="min-h-0 overflow-y-auto pr-1">
      {showAll && <>
        <p className="font-medium">{draft.title}</p>
        {draft.mode === 'create' && editable && <p className="mt-1 text-xs text-muted-foreground">新建图谱 · 确认后发布并绑定学习会话</p>}
        <p className="my-1 text-xs leading-relaxed text-muted-foreground">{draft.summary}</p>
        <div className="mb-3 flex flex-wrap gap-x-3 gap-y-1 text-xs">
          <span>{draft.batches} 批</span><span>{draft.active.nodes} 个节点</span><span>{draft.active.edges} 条关系</span><span>{draft.active.materials} 处引用</span>
          {!!draft.ignored.length && <span>已排除 {draft.ignored.length} 项</span>}
        </div>
        {graphLink}
      </>}
      {review.loadingPage ? <p role="status">读取变更中…</p> : rows.map(row => <ChangeRow key={`${draft.id}:${draft.version}:${row.key}`}
        {...{ review, draft, row, editable }} onSelect={onMap ? review.inspectChange : review.select} />)}
    </div>
    {showAll && total(draft.total) > reviewPageSize && <div className="flex items-center justify-between text-xs">
      <Button size="icon-sm" aria-label="上一页" variant="outline" disabled={review.pending || draft.start === 0} onClick={() => review.page(draft.start - reviewPageSize)}><ChevronLeft /></Button>
      {draft.start + 1} 到 {draft.start + draft.rows.length} / {total(draft.total)} 项
      <Button size="icon-sm" aria-label="下一页" variant="outline" disabled={review.pending || draft.start + reviewPageSize >= total(draft.total)} onClick={() => review.page(draft.start + reviewPageSize)}><ChevronRight /></Button>
    </div>}
  </div>
}

export function DraftInspector({ review, editable = true, scope = review.scope }: { review: Review; editable?: boolean; scope?: string }) {
  const { draft } = review
  if (!review.inspecting || !draft) return null
  const label = review.focused ? '所选变更' : '全部变更'
  return <section aria-label={label} data-review-scope={scope} className="flex h-full min-h-0 min-w-0 flex-col text-sm [overflow-wrap:anywhere]">
    <div className="flex shrink-0 items-center justify-between pb-1 text-xs font-semibold">
      {label}
      <Button size="icon-sm" variant="ghost" title="收起条目" aria-label="收起条目" onClick={() => review.inspect(false)}><X /></Button>
    </div>
    <ReviewDetails draft={draft} review={review} editable={editable && draft.status === 'proposed'} onMap />
  </section>
}

const reviewOnGraph = 'learngraph:review-on-graph'
type RailRequest = {
  workspace: string; session: string; graph: string; id: string; revision: number; scope: string; editable: boolean
}

function graphReviewPath(workspace: string, graph: string, draft: DraftReview) {
  return `/w/${encodeURIComponent(workspace)}/graphs/${encodeURIComponent(graph)}?${new URLSearchParams({ review: draft.id, session: draft.session_id })}`
}

// Only a matching, visible conversation graph may take over a normal workbench link.
export function useRailDraft(workspace: string, session: string | undefined, graph: string, revision: number | undefined, visible: boolean) {
  const [request, setRequest] = useState<RailRequest>()
  const matches = request && request.workspace === workspace && request.session === session && request.graph === graph
  const review = useDraftReview(workspace, session || '', matches ? request.id : '', graph)
  const showDiff = useEffectEvent((detail: RailRequest) => {
    review.inspect(false)
    review.compare('diff')
    setRequest(detail)
  })
  useEffect(() => {
    if (!visible || !session || revision === undefined) return
    function open(event: Event) {
      const detail = (event as CustomEvent<RailRequest>).detail
      if (!detail || event.defaultPrevented || detail.workspace !== workspace || detail.session !== session ||
          detail.graph !== graph || detail.revision !== revision) return
      event.preventDefault()
      showDiff(detail)
    }
    window.addEventListener(reviewOnGraph, open)
    return () => window.removeEventListener(reviewOnGraph, open)
  }, [workspace, session, graph, revision, visible])
  if (!matches || !review.draft?.overlay || review.draft.current_revision !== revision) return null
  return { review, scope: request.scope, editable: request.editable, href: graphReviewPath(workspace, graph, review.draft), close: () => setRequest(undefined) }
}

export function RailDraftControls({ rail }: { rail: NonNullable<ReturnType<typeof useRailDraft>> }) {
  return <div className="flex flex-wrap items-center gap-1 py-1" aria-label="图谱变更明细">
    <ComparisonSwitch review={rail.review} />
    <AllChanges review={rail.review} />
    <Button className="ml-auto" size="icon-xs" variant="ghost" aria-label="收起审阅" title="收起审阅" onClick={rail.close}><X /></Button>
    {rail.review.error && <p role="alert" className="text-xs text-destructive">{rail.review.error}</p>}
  </div>
}

export function DraftPanel({ review, onDecision, allowed, onClose, compact = false }: {
  review: Review; onDecision?: Decide
  allowed?: string[]; onClose?: () => void; compact?: boolean
}) {
  const [discardVersion, setDiscardVersion] = useState<number>()
  const { draft, pending, error } = review
  const editable = draft?.status === 'proposed' && (!allowed || allowed.includes('confirm'))
  const changed = draft && editable && draft.current_revision !== draft.base_revision
  const conflicts = Object.keys(draft?.conflicts || {})
  const toolbar = compact && !onDecision
  const canUndo = !!draft?.can_undo && (editable || (draft.status === 'confirmed' && (!allowed || allowed.includes('undo'))))
  const canRedo = !!draft?.can_redo && (editable || (draft.status === 'undone' && (!allowed || allowed.includes('redo'))))
  const removed = draft?.overlay?.edges.filter(e => e.replace_edge_id && e.previous_relation).length || 0
  function move(direction: Direction) {
    if (pending || !(direction === 'undo' ? canUndo : canRedo)) return false
    if (editable) review.save({ action: direction })
    else void review.decide(direction, onDecision)
    return true
  }
  useReviewShortcuts(review.scope, !onClose && !!draft && draft.status !== 'rejected', toolbar, move)
  const mapDetails = !!(draft?.overlay && draft.graph_id && total(draft.active))
  const graphLink = onDecision && draft?.graph_id && <Link className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400"
    title={mapDetails ? '在原图审阅' : undefined}
    onClick={event => {
      if (!mapDetails || !draft.graph_id || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      const handled = !window.dispatchEvent(new CustomEvent<RailRequest>(reviewOnGraph, { cancelable: true, detail: {
        workspace: review.workspace, session: draft.session_id, graph: draft.graph_id, id: draft.id, revision: draft.current_revision,
        scope: review.scope, editable,
      } }))
      if (handled) event.preventDefault()
    }}
    to={graphReviewPath(review.workspace, draft.graph_id, draft)}>
    <Network className="size-4" />{mapDetails ? '变更明细' : draft.status === 'proposed' ? '在原图审阅' : '查看图谱'}
    {mapDetails && !!draft.ignored.length && ` · 已排除 ${draft.ignored.length}`}</Link>
  function decide(action: Decision) {
    if (!draft || pending) return
    void review.decide(action, onDecision)
    if (!compact || toolbar) review.inspect(false)
    setDiscardVersion(undefined)
  }
  return <section data-review-scope={review.scope} className={`flex min-h-0 min-w-0 gap-2 text-sm [overflow-wrap:anywhere] ${toolbar ? 'shrink-0 flex-wrap items-center justify-between border-y py-2' : onClose ? 'flex-1 flex-col' : 'flex-col'}`} aria-label={compact ? '图谱变更控件' : '图谱草案审阅'}>
    <header className="flex min-w-0 flex-wrap items-center gap-1.5">
      {toolbar && draft?.overlay ? <ComparisonSwitch review={review} /> : <><GitCompareArrows className="size-4" />
        <strong className="mr-auto min-w-0 truncate">{onClose ? `变更明细 · ${draft?.title ?? ''}` : '图谱变更提案'}</strong></>}
      {draft && <span className="text-xs text-muted-foreground">{status[draft.status]} · v{draft.version}</span>}
      {(!compact || error) && <Button size="icon-sm" variant="ghost" title="重新读取草案" aria-label="重新读取草案" disabled={pending} onClick={review.refresh}><RefreshCw /></Button>}
      {onClose && <Button size="icon-sm" variant="ghost" title="关闭审阅" aria-label="关闭审阅" onClick={onClose}><X /></Button>}
    </header>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    {!draft ? pending && <p className="text-xs text-muted-foreground">读取草案中…</p> : <>
      {compact ? <>
        {!toolbar && <p className="font-medium">{draft.title}</p>}
        <DiffStats draft={draft} />
        <div className="flex flex-wrap items-center gap-2">
          {graphLink}
          {toolbar ? <AllChanges review={review} /> : !mapDetails && <Button variant="ghost" size="xs" onClick={() => review.inspect(true)}><List />变更明细{draft.ignored.length ? ` · 已排除 ${draft.ignored.length}` : ''}</Button>}
        </div>
        {!toolbar && <Sheet open={review.inspecting} onOpenChange={review.inspect}>
          <SheetContent data-review-scope={review.scope} className="data-[side=right]:w-full p-3 sm:p-4 data-[side=right]:sm:max-w-md" showCloseButton={false} aria-describedby={undefined}>
            <SheetTitle className="sr-only">变更明细</SheetTitle>
            <DraftPanel {...{review, onDecision, allowed}} onClose={() => review.inspect(false)} />
          </SheetContent>
        </Sheet>}
      </> : <ReviewDetails {...{ review, draft, editable, graphLink }} inline={!onClose} />}
      {conflicts.length > 0 && <button className="text-left text-xs text-amber-700 underline dark:text-amber-300" onClick={() => compact ? review.inspectChange(conflicts[0]) : review.select(conflicts[0])}>有 {conflicts.length} 项冲突，定位第一项</button>}
      {changed && <div className="flex flex-wrap items-center gap-1 text-xs">原图 v{draft.base_revision} → v{draft.current_revision}
        <Button disabled={pending || !!conflicts.length} size="xs" variant="outline" onClick={() => review.save({ action: 'rebase' })}>重新对照</Button></div>}
      {!compact && removed > 0 && <p className="text-xs text-rose-700 dark:text-rose-400">将删除 {removed} 条原关系并写入替代关系。</p>}
      {discardVersion === draft.version && editable ? <div className="flex flex-wrap items-center gap-2 text-xs">
        放弃整份草案？<Button size="sm" disabled={pending} onClick={() => decide('reject')}>确认放弃</Button>
        <Button size="sm" variant="ghost" onClick={() => setDiscardVersion(undefined)}>取消</Button>
      </div> : draft.status !== 'rejected' && <div className={`flex flex-wrap items-center justify-end gap-1 ${toolbar ? '' : 'border-t pt-2'}`}>
        <div role="group" aria-label="变更历史" className="mr-auto flex items-center gap-0.5">
          <Button size="icon-sm" variant="ghost" aria-label="撤销" aria-keyshortcuts="Control+z Meta+z" title={`撤销${editable ? '草案编辑' : '本次写入'} (Ctrl+Z / Cmd+Z)`} disabled={pending || !canUndo} onClick={() => move('undo')}><Undo2 /></Button>
          <Button size="icon-sm" variant="ghost" aria-label="重做" aria-keyshortcuts="Control+Shift+z Control+y Meta+Shift+z" title={`重做${editable ? '草案编辑' : '本次写入'} (Ctrl+Y / Ctrl+Shift+Z / Cmd+Shift+Z)`} disabled={pending || !canRedo} onClick={() => move('redo')}><Redo2 /></Button>
        </div>
        {draft.status === 'proposed' && (!allowed || allowed.includes('reject')) && <Button size="sm" variant="ghost" disabled={pending} onClick={() => onDecision ? decide('reject') : setDiscardVersion(draft.version)}>放弃</Button>}
        {editable && <Button size="sm" disabled={pending || !!changed || !!conflicts.length || total(draft.active) === 0} onClick={() => decide('confirm')}><Check />确认全部 {total(draft.active)} 项</Button>}
      </div>}
    </>}
  </section>
}

export function DraftCard({ session, id, onDecision, allowed }: {
  session: string; id: string; allowed: string[]; onDecision: Decide
}) {
  const { workspaceId } = useParams()
  const review = useDraftReview(workspaceId || authStore.getWorkspaceId() || '', session, id)
  return <div className="w-full min-w-0 max-w-lg rounded-lg border bg-background p-3"><DraftPanel {...{ review, onDecision, allowed }} compact={review.draft?.mode !== 'create'} /></div>
}
