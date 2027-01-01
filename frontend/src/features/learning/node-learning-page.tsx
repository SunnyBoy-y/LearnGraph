import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { ArrowLeft, BookOpen, Check, FlaskConical, LoaderCircle, Medal, MessageCircle, Settings2 } from 'lucide-react'
import { toast } from '@/lib/notifications'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { useActionConfirmation } from '@/components/shared/use-action-confirmation'
import { ApiError, apiClient } from '@/api/client'
import { sandboxedHtmlPreviewDocument } from '@/lib/sandboxed-html-preview'
import { createUuid } from '@/lib/uuid'
import { workspaceQueryKey } from '@/lib/query-keys'
import { adaptivePollInterval } from '@/lib/network-quality'
import { learningApi, type ActivitySpec, type ActivityState, type Attempt, type Build, type Enrollment, type LearningPageData, type Policy } from './node-learning-api'
import './node-learning.css'
import { IncrementalMarkdown } from '@/components/ai-elements/incremental-markdown'
import { LearningActivityScene } from './learning-activity-scene'
import { ActivityControls, ActivityMeter } from './activity-instruments'
import { LearningBuildProgress } from './learning-build-progress'
import { LearningModelSelect } from './learning-model-select'
import { normalizeLearningMarkdown } from './learning-markdown'

function InlinePreview({html, title}: {html: string; title: string}) {
  const doc = useMemo(() => sandboxedHtmlPreviewDocument(html, {offline: true}), [html])
  return <iframe className="learning-demo" title={title} srcDoc={doc} sandbox="allow-scripts" referrerPolicy="no-referrer" />
}

function LessonImage({fileId, alt}: {fileId: string; alt: string}) {
  const [url, setUrl] = useState('')
  useEffect(() => { let active = true; let objectUrl = ''; void apiClient.getBlob(`/files/${fileId}/content`).then(blob => { if (active) { objectUrl = URL.createObjectURL(blob); setUrl(objectUrl) } }).catch(() => {}); return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl) } }, [fileId])
  return url ? <img className="learning-image" src={url} alt={alt} /> : <p className="learning-muted">插图暂不可用，仍可阅读下方图解。</p>
}

export function LearningBuildSettings({graphId}: {graphId: string}) {
  useUiLocale();
  const {workspaceId = ''} = useParams()
  const [open, setOpen] = useState(false)
  const key = workspaceQueryKey(workspaceId, 'learning-policy', graphId)
  const policy = useQuery({queryKey: key, queryFn: () => learningApi.policy(graphId), enabled: open})
  const builds = useQuery({queryKey: workspaceQueryKey(workspaceId, 'learning-builds', graphId), queryFn: () => learningApi.builds(graphId), enabled: open, refetchInterval: () => adaptivePollInterval(open ? 5000 : false)})
  const client = useQueryClient()
  const save = useMutation({mutationFn: (value: Policy) => learningApi.setPolicy(graphId, value), onSuccess: value => {client.setQueryData(key, value); void builds.refetch()}, onError: (e: Error) => {toast.error(e); void policy.refetch()}})
  const control = useMutation({mutationFn: ({id, action}: {id: string; action: 'cancel' | 'retry'}) => learningApi.control(id, action), onSuccess: row => {void builds.refetch(); void client.invalidateQueries({queryKey: workspaceQueryKey(workspaceId, 'learning-page', row.node_id)})}, onError: (e: Error) => toast.error(e)})
  return <><Button size="sm" variant="outline" onClick={() => setOpen(true)}><Settings2 className="size-4" />内容准备</Button><Dialog open={open} onOpenChange={setOpen}><DialogContent className="learning-settings"><DialogHeader><DialogTitle>提前准备节点学习页</DialogTitle><DialogDescription>开启后，仅为新增且尚未提问的节点准备教材、实验与测评。已准备内容会保留；生成使用下面选择的模型。</DialogDescription></DialogHeader>{policy.data ? <div className="learning-settings-fields"><label className="flex cursor-pointer items-center justify-between gap-3"><span>自动准备新节点</span><Switch checked={policy.data.enabled} disabled={save.isPending} onCheckedChange={enabled => save.mutate({...policy.data!, enabled})} /></label><label>准备范围<select className="h-8 rounded-lg border border-input bg-background px-2.5 text-sm" value={policy.data.mode} disabled={save.isPending} onChange={e => save.mutate({...policy.data!, mode: e.target.value as Policy['mode']})}><option value="path">优先准备接下来的 3 个节点</option><option value="all">全部符合条件的新节点</option></select></label><label className="flex cursor-pointer items-center justify-between gap-3"><span>必要时生成插画（增加模型费用）</span><Switch checked={policy.data.image_enabled} disabled={save.isPending} onCheckedChange={image_enabled => save.mutate({...policy.data!, image_enabled})} /></label><label className="learning-settings-model">生成模型<LearningModelSelect workspaceId={workspaceId} ariaLabel="教学包生成模型（内容准备）" /><span className="learning-muted">教材、互动实验、小剧场与闯关测评共用；未配置时跟随对话模型。</span></label></div> : <p>{policy.error?.message ?? '读取设置…'}</p>}<div className="learning-build-list">{builds.data?.length === 0 && <p className="learning-muted">暂无构建任务。开启前的旧节点不会自动补建。</p>}{builds.data?.map(b => <div key={b.id}><Link to={`/w/${workspaceId}/learn/nodes/${b.node_id}`}>查看节点</Link><span>{b.stage} · {({queued:translateUi("排队中", "Queued"),running:'构建中',ready:'已准备',failed:translateUi("失败", "Failed"),cancelled:translateUi("已取消", "Canceled"),skipped:translateUi("已跳过", "Skipped")} as Record<string,string>)[b.status] ?? b.status}</span>{b.error && <p role="status">{b.error}</p>}{b.status === 'failed' && <Button size="xs" variant="outline" disabled={control.isPending} onClick={() => control.mutate({id:b.id,action:'retry'})}>重试失败阶段</Button>}{['queued','running'].includes(b.status) && <Button size="xs" variant="ghost" disabled={control.isPending} onClick={() => control.mutate({id:b.id,action:'cancel'})}>{translateUi("取消", "Cancel")}</Button>}</div>)}</div></DialogContent></Dialog></>
}

function ActionHistory({spec, state, selection, setSelection, busy}: {
  spec: ActivitySpec; state: ActivityState; selection?: number; setSelection: (index?:number) => void; busy:boolean
}) {
  const actions = state.attempts ?? []
  const step = selection != null ? actions[selection] : undefined
  const label = (id: string) => spec.actions.find(a => a.id === id)?.label ?? id
  const blocked = new Map<string, number>()
  const previous = actions.map((a, i) => {
    if (a.outcome === 'blocked') { blocked.set(a.action_id, i); return undefined }
    const prior = blocked.get(a.action_id)
    blocked.delete(a.action_id)
    return prior
  })
  const old = state.history.slice(0, Math.max(0, state.history.length - actions.filter(a => a.outcome === 'executed').length))
  return <details open className="mt-3 min-w-0 border-t pt-3">
    <summary className="cursor-pointer text-sm font-semibold">操作记录 · 已执行 {state.history.length} 步 · 受阻 {actions.reduce((n, a) => n + (a.outcome === 'blocked' ? a.count ?? 1 : 0), 0)} 次</summary>
    <ol className="mt-2 max-h-64 space-y-1 overflow-auto">
      {old.map((id, i) => <li key={i} className="px-2 py-1 text-xs text-muted-foreground">{label(id)} · 已执行</li>)}
      {actions.map((a, i) => {
        const prior = previous[i]
        const corrections = prior != null ? actions.slice(prior + 1, i).filter(s => s.outcome === 'executed').map(s => label(s.action_id)) : []
        return <li key={`${i}:${a.action_id}`}>
          <button type="button" disabled={busy} className="w-full rounded-md px-2 py-2 text-left text-sm hover:bg-muted aria-pressed:bg-muted" aria-pressed={selection === i} onClick={() => setSelection(selection === i ? undefined : i)}>
            <span className="mr-2 text-xs text-muted-foreground">{i+old.length+1}.</span>{label(a.action_id)}
            <span className={a.outcome === 'blocked' ? 'ml-2 text-xs text-amber-700 dark:text-amber-300' : 'ml-2 text-xs text-emerald-700 dark:text-emerald-400'}>
              {a.outcome === 'blocked' ? `未执行${a.count ? ` × ${a.count}` : ''}` : prior != null ? '重试成功' : '已执行'}
            </span>
            {a.outcome === 'blocked' && <span className="mt-1 block text-xs text-muted-foreground">{a.feedback}</span>}
            {corrections.length > 0 && <span className="mt-1 block text-xs text-muted-foreground">先执行「{corrections.join(' → ')}」，再「{label(a.action_id)}」成功。</span>}
          </button>
        </li>
      })}
    </ol>
    {step && selection != null && <div className="mt-2 border-l-2 border-emerald-600 pl-3 text-sm" aria-label="历史快照">
      <strong>回看第 {selection + old.length + 1} 步 · {label(step.action_id)}</strong>
      <div className="learning-state">{spec.variables.map(v => <div key={v.id}><span>{v.label}</span><strong>{v.states?.[String(step.values[v.id])] ?? step.values[v.id] ?? '—'} {v.unit}</strong></div>)}</div>
      <p>{step.feedback}</p><Button size="xs" variant="ghost" onClick={() => setSelection(undefined)}>结束回看</Button>
    </div>}
  </details>
}

export function ActivityCard({spec, state, onAction, onReset, busy, exam = false}: {
  spec: ActivitySpec; state: ActivityState; onAction: (id: string) => Promise<unknown>
  onReset: () => void; busy: boolean; exam?: boolean
}) {
  useUiLocale();
  const [selection, setSelection] = useState<number>()
  const pending = useRef(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  const attempts = state.attempts ?? []
  const step = selection == null || exam ? undefined : attempts[selection]
  const locked = busy || saving || !!step
  const sceneState = step && selection != null ? {
    ...step, attempts:attempts.slice(0, selection + 1),
    history:state.history.slice(0, state.history.length - attempts.slice(selection + 1).filter(a=>a.outcome==='executed').length),
  } : state
  const customHtml = spec.html && !spec.html.includes('data-lg-fallback') ? spec.html : ''
  const hasScene = !!(spec.scene_preview || customHtml.includes('data-lg-action') || customHtml.includes('__lgSubapp'))
  const act = async (id:string) => {
    if (locked || pending.current || !spec.actions.some(a=>a.id===id)) throw new Error('操作不可用')
    pending.current = true
    setSaving(true)
    setError(false)
    try { return await onAction(id) }
    catch (e) { setError(true); throw e }
    finally {pending.current = false; setSaving(false)}
  }
  return <section className="learning-activity">
    <div className="learning-section-heading"><FlaskConical className="size-5" /><h2>{spec.title}</h2>{!exam && state.completed && <span className="learning-success">目标已完成</span>}</div>
    <p>{spec.instructions}</p>
    {step && <div className="mb-2 flex items-center justify-between gap-2 text-sm text-muted-foreground">回看 · {spec.actions.find(a=>a.id===step.action_id)?.label}<Button size="xs" variant="outline" onClick={()=>setSelection(undefined)}>返回当前实验</Button></div>}
    <div className="lab-workbench">
      <div className="min-w-0">
        {spec.scene_preview && !spec.html && <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="size-3 animate-spin"/>正在绘制实验装置</div>}
        {hasScene ? <LearningActivityScene spec={spec} state={sceneState} busy={locked} onAction={act} /> : <>
          <ActivityMeter spec={spec} state={sceneState} />
          {customHtml && <details className="mt-2 text-sm"><summary>原实验演示</summary><InlinePreview html={customHtml} title={`${spec.title} · 原实验演示`} /></details>}
        </>}
      </div>
      <div className="min-w-0">
        <div className="mb-2 flex items-center justify-between gap-2"><strong className="text-sm">当前读数</strong>
          <Button size="xs" variant="ghost" onClick={()=>{setError(false);onReset()}} disabled={locked}>重新实验</Button>
        </div>
        <ActivityControls spec={spec} state={state} busy={locked} onAction={act} />
        <div aria-live="polite" className="lab-feedback" data-blocked={sceneState.attempts?.at(-1)?.outcome === 'blocked'}>
          {error ? '操作未保存，请重试。' : sceneState.feedback || (exam ? '实验进行中' : '等待操作')}
        </div>
      </div>
    </div>
    {!exam && state.attempts?.length ? <ActionHistory spec={spec} state={state} busy={busy || saving} selection={selection} setSelection={setSelection} /> :
      <details><summary>操作记录 · {state.history.length} {translateUi("步", " steps")}</summary><ol>{state.history.map((id,i) => <li key={`${id}-${i}`}>{spec.actions.find(a => a.id === id)?.label ?? id}</li>)}</ol></details>}
  </section>
}

function ExamView({attemptId, onRestart}: {attemptId: string; onRestart: () => void}) {
  useUiLocale();
  const {workspaceId = ''} = useParams()
  const query = useQuery({queryKey: workspaceQueryKey(workspaceId, 'learning-attempt', attemptId), queryFn: () => learningApi.attempt(attemptId), refetchInterval: q => adaptivePollInterval(q.state.data?.status === 'grading' ? 2000 : false)})
  const client = useQueryClient()
  const attempt = query.data
  useEffect(()=>{if(attempt && ['passed','failed','needs_review'].includes(attempt.status)){void client.invalidateQueries({queryKey:workspaceQueryKey(workspaceId,'learning-page',attempt.node_id)});void client.invalidateQueries({queryKey:workspaceQueryKey(workspaceId,'graph')})}},[attempt,client,workspaceId])
  const draftKey = `lg:exam-draft:${workspaceId}:${attemptId}`
  const [answers, setAnswers] = useState<Attempt['answers'] | null>(null)
  const [dirty, setDirty] = useState(false)
  const [conflict, setConflict] = useState(false)
  const latest = useRef<Attempt['answers']>({})
  const baseRevision = useRef<number | null>(null)
  const update = (row: Attempt) => client.setQueryData<Attempt>(workspaceQueryKey(workspaceId, 'learning-attempt', attemptId), current => !current || current.revision <= row.revision ? row : current)
  function storeDraft(revision: number, value: Attempt['answers']) {
    try { localStorage.setItem(draftKey, JSON.stringify({ revision, answers: value })) } catch { /* storage unavailable */ }
  }
  function clearDraft() {
    try { localStorage.removeItem(draftKey) } catch { /* storage unavailable */ }
  }
  const save = useMutation({
    mutationFn: ({ revision, value }: { revision: number; value: Attempt['answers'] }) => learningApi.save(attemptId, revision, value),
    onSuccess: (row, sent) => {
      baseRevision.current = row.revision
      update(row)
      if (latest.current === sent.value) { setDirty(false); clearDraft() }
      else storeDraft(row.revision, latest.current)
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.status === 409) setConflict(true)
      toast.error(error, { errorSummary: "答案尚未同步" })
      void query.refetch()
    },
  })
  useEffect(() => {
    if (!attempt) return
    if (attempt.status !== 'active') {
      latest.current = attempt.answers; setAnswers(attempt.answers); setDirty(false); setConflict(false); return
    }
    if (answers === null && !query.isFetching) {
      let initial = attempt.answers
      try {
        const raw = localStorage.getItem(draftKey)
        const saved = raw ? JSON.parse(raw) : null
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
          const hasRevision = typeof saved.revision === 'number' && saved.answers && typeof saved.answers === 'object' && !Array.isArray(saved.answers)
          const draft = (hasRevision ? saved.answers : saved) as Attempt['answers']
          if (Object.values(draft).every(value => typeof value === 'string' || Array.isArray(value) && value.every(item => typeof item === 'string'))) {
            initial = draft
            setDirty(true)
            baseRevision.current = hasRevision ? saved.revision : null
            setConflict(!hasRevision || saved.revision !== attempt.revision)
          }
        }
      } catch { /* use the server draft */ }
      latest.current = initial; setAnswers(initial)
    } else if (dirty && baseRevision.current !== attempt.revision && !save.isPending) {
      setConflict(true)
    } else if (!dirty && answers !== null && latest.current !== attempt.answers) {
      latest.current = attempt.answers; setAnswers(attempt.answers)
    }
  }, [attempt, answers, dirty, draftKey, query.isFetching, save.isPending])
  function saveAnswers() {
    const revision = baseRevision.current
    if (conflict || revision === null || revision !== attempt?.revision) return
    save.mutate({ revision, value: latest.current })
  }
  useEffect(() => {
    if (!dirty || conflict || !attempt || attempt.status !== 'active' || save.isPending || save.isError || query.isFetching) return
    const timer = setTimeout(saveAnswers, 800)
    return () => clearTimeout(timer)
  }, [dirty, conflict, answers, attempt, save.isPending, save.isError, query.isFetching]) // eslint-disable-line react-hooks/exhaustive-deps
  const edit = (id: string, value: string | string[]) => {
    if (!attempt || conflict || answers === null) return
    if (!dirty) baseRevision.current = attempt.revision
    const next = { ...latest.current, [id]: value }
    latest.current = next; setAnswers(next); setDirty(true)
    if (save.isError) save.reset()
    if (baseRevision.current !== null) storeDraft(baseRevision.current, next)
  }
  function useServerAnswers() {
    if (!attempt || query.isFetching) return
    clearDraft(); save.reset(); baseRevision.current = null
    latest.current = attempt.answers; setAnswers(attempt.answers); setDirty(false); setConflict(false)
  }
  const action = useMutation({mutationFn: ({id, reset}: {id?: string; reset?: boolean}) => learningApi.action(attemptId, attempt!.revision, id, reset), onSuccess: update, onError: (e: Error) => {toast.error(e); void query.refetch()}})
  const submit = useMutation({mutationFn: () => learningApi.submit(attemptId), onSuccess: row => {update(row); void client.invalidateQueries({queryKey: workspaceQueryKey(workspaceId, 'graphs')})}, onError: (e: Error) => toast.error(e)})
  const { confirm, dialog: confirmDialog } = useActionConfirmation()
  if (!attempt || answers === null) return <div role="status"><p>{query.error?.message ?? '读取试卷…'}</p>{query.isError && <Button variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>重新读取试卷</Button>}</div>
  const active = attempt.status === 'active'
  const busy = save.isPending || action.isPending || submit.isPending || query.isFetching
  const disabledFields = !active || conflict || answers === null || submit.isPending || action.isPending
  return <section className="learning-exam">{confirmDialog}<header><span>节点关卡 · 满分 100</span><h2>{attempt.paper.title}</h2><p>{attempt.paper.pass_score} 分通过{attempt.paper.practical_points > 0 ? '，且必须独立通过实践卡' : ''} · 试卷版本已固定</p><p aria-live="polite">{active ? dirty ? save.isPending ? translateUi("正在保存…", "Saving…") : '有尚未同步的答案' : '答案已保存' : attempt.status === 'grading' ? '正在评分，离开页面后仍会继续' : '本次测评已结束'}</p>{active && conflict && <div className="learning-feedback" role="alert"><p>本地草稿不是基于当前试卷版本，已停止同步。你可以先复制下方的本地答案，再载入服务器答案。</p><Button variant="outline" disabled={busy} onClick={useServerAnswers}>放弃本地草稿并载入服务器答案</Button></div>}</header><div className="learning-answer-index">{attempt.paper.questions.map((q,i) => <a href={`#exam-${q.id}`} key={q.id} aria-label={`第${i+1}题`}>{i+1}{answers?.[q.id]?.length ? ' ✓' : ''}</a>)}</div>{attempt.paper.questions.map((q,i) => <fieldset disabled={disabledFields} key={q.id} id={`exam-${q.id}`}><legend>{i+1}. {q.prompt} <small>{q.points} {translateUi("分", " points")}{q.critical ? ' · 关键题' : ''}</small></legend>{q.options.length > 0 ? q.kind === 'multiple_choice' ? <div className="space-y-1">{q.options.map((option,j) => {const value = answers?.[q.id]; const selected = Array.isArray(value) && value.includes(String(j)); return <label key={j} className="cursor-pointer"><Checkbox className="mt-1" disabled={disabledFields} checked={selected} onCheckedChange={checked => edit(q.id, checked === true ? [...(Array.isArray(value)?value:[]),String(j)] : (Array.isArray(value)?value:[]).filter(x=>x!==String(j)))} /><span>{option}</span></label>})}</div> : <RadioGroup disabled={disabledFields} value={typeof answers?.[q.id] === 'string' ? String(answers[q.id]) : ''} onValueChange={next => edit(q.id, next)} className="gap-1">{q.options.map((option,j) => <label key={j} className="cursor-pointer"><RadioGroupItem className="mt-1" value={String(j)} /><span>{option}</span></label>)}</RadioGroup> : q.kind === 'fill_blank' ? <Input className="mt-3 h-10" aria-label={`第${i+1}题答案`} maxLength={2000} value={String(answers?.[q.id] ?? '')} onChange={e=>edit(q.id,e.target.value)} /> : <Textarea className="mt-3" aria-label={`第${i+1}题答案`} rows={6} maxLength={8000} value={String(answers?.[q.id] ?? '')} onChange={e=>edit(q.id,e.target.value)} placeholder="写出判断、理由与关键步骤…" />}</fieldset>)}{attempt.activity_spec && attempt.paper.practical_points > 0 && <ActivityCard spec={attempt.activity_spec} state={attempt.activity} exam busy={!active || busy || dirty} onAction={id=>action.mutateAsync({id})} onReset={()=>action.mutate({reset:true})} />}{active && <div className="learning-actions">{dirty && !conflict && <Button variant="outline" disabled={busy} onClick={saveAnswers}>保存答案</Button>}<Button disabled={dirty || busy} onClick={()=>{const missing=attempt.paper.questions.filter(q=>!answers?.[q.id]?.length).length;if(!missing){submit.mutate();return}confirm({title:'确认交卷？',description:`还有 ${missing} 道题未答，交卷后将立即开始评分。`,label:'仍然交卷',run:()=>submit.mutate()})}}>交卷评分</Button></div>}{attempt.result && <div className={attempt.status==='passed'?'learning-award':'learning-feedback'} aria-live="polite">{attempt.status==='passed' && <Medal className="size-8" />}<h2>{attempt.result.score !== undefined ? `${attempt.result.score} / 100` : '待复核'}</h2><p>{attempt.result.message}</p>{attempt.result.practical_passed === false && <p>实践必过项尚未通过。</p>}{attempt.result.questions?.map(q=><p key={q.id}><strong>{q.points}/{q.max_points}</strong> · {q.feedback}</p>)}<Button variant="outline" onClick={onRestart}>再挑战一次</Button></div>}</section>
}

export function NodeLearningPage() {
  const {workspaceId = '', nodeId = ''} = useParams()
  return <NodeLearningPageContent key={`${workspaceId}:${nodeId}`} />
}

function NodeLearningPageContent() {
  useUiLocale()
  const { workspaceId = '', nodeId = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null)
  const [tab, setTab] = useState('lesson')
  const [openError, setOpenError] = useState<string | null>(null)
  // Opening a package is an asynchronous shell operation. Keep the guard
  // outside the query data so polling build status cannot create another chat
  // session, and so React StrictMode's effect replay is harmless.
  const openLearningRef = useRef<string | null>(null)
  const client = useQueryClient()
  const page = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'learning-page', nodeId),
    queryFn: ({ signal }) => learningApi.page(nodeId, signal),
    retry: false,
    refetchInterval: (q) => adaptivePollInterval(['queued', 'running'].includes(q.state.data?.build?.status ?? '')
      ? tab === 'lab' && q.state.data?.preview?.activity?.scene_preview ? 1000 : 3000 : false),
  })
  const data = page.data
  const updateBuild = (row: Build) => {
    client.setQueryData<LearningPageData>(workspaceQueryKey(workspaceId, 'learning-page', row.node_id), (current) =>
      current ? { ...current, build: row } : current,
    )
    void page.refetch()
    void client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'learning-builds') })
  }
  const build = useMutation({
    mutationFn: () => learningApi.build(nodeId),
    onSuccess: updateBuild,
    onError: (e: Error) => {
      toast.error(e)
      void page.refetch()
    },
  })
  const control = useMutation({
    mutationFn: (action: 'cancel' | 'retry') => learningApi.control(data!.build!.id, action),
    onSuccess: updateBuild,
    onError: (e: Error) => {
      toast.error(e)
      void page.refetch()
    },
  })
  const start = useMutation({
    mutationFn: () => learningApi.start(nodeId),
    onSuccess: setEnrollment,
    onError: (e: Error) => toast.error(e),
  })
  const progress = useMutation({
    mutationFn: (payload: { section_id?: string; action_id?: string; reset_activity?: boolean }) =>
      learningApi.progress(enrollment!.id, { expected_revision: enrollment!.revision, ...payload }),
    onSuccess: setEnrollment,
    onError: (e: Error) => {
      toast.error(e)
      start.mutate()
    },
  })
  const beginExam = useMutation({
    mutationFn: () => learningApi.startAttempt(nodeId, createUuid()),
    onSuccess: (row) => {
      const next: Record<string, string> = { attempt: row.id }
      if (params.get('mode') === 'activity') next.mode = 'activity'
      const returnSession = params.get('returnSession')
      if (returnSession) next.returnSession = returnSession
      setParams(next)
      setTab('exam')
    },
    onError: (e: Error) => toast.error(e),
  })
  useEffect(() => {
    setEnrollment(null)
    setTab('lesson')
  }, [nodeId])
  useEffect(() => {
    const fresh = data?.enrollment
    const packageId = data?.package?.id ?? data?.preview?.draft_package_id
    setEnrollment(previous => {
      if (!fresh) return packageId && previous?.package_id !== packageId ? null : previous
      return previous?.id === fresh.id && previous.revision > fresh.revision ? previous : fresh
    })
  }, [data?.enrollment, data?.package?.id, data?.preview?.draft_package_id])
  useEffect(() => {
    if (!params.get('attempt') && !params.get('tab'))
      setTab(data?.node.node_type === 'assessment' ? 'exam' : ['practice','lab'].includes(data?.node.node_type ?? '') ? 'lab' : 'lesson')
  }, [data?.node.node_type, nodeId, params])
  useEffect(() => {
    if (params.get('attempt')) setTab('exam')
    else if (params.get('tab')) setTab(params.get('tab')!)
  }, [params])
  useEffect(
    () => () => {
      void client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'graphs') })
      void client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'graph') })
    },
    [client, workspaceId],
  )
  const activityRoute = params.get('mode') === 'activity'
  const examRoute = Boolean(activityRoute || params.get('attempt') || ['lab','exam'].includes(params.get('tab') ?? ''))
  const openInChat = () => {
    if (!data?.node.graph_id || !nodeId) return
    const key = `${workspaceId}:${nodeId}`
    openLearningRef.current = key
    setOpenError(null)
    window.dispatchEvent(
      new CustomEvent('learngraph:open-learning-project', {
        detail: {
          graphId: data.node.graph_id,
          title: data.node.graph_title ?? data.node.label,
          nodeId,
          nodeLabel: data.node.label,
          learningPackage: true,
          onError: (message: string) => {
            if (openLearningRef.current !== key) return
            openLearningRef.current = null
            setOpenError(message || '无法打开学习对话。')
          },
        },
      }),
    )
  }
  useEffect(() => {
    // The assessment remains a deliberately separate route. Every other
    // visit hands the prepared package to the shared conversation canvas,
    // where the package can stream independently from the chat messages.
    if (!data || examRoute || openLearningRef.current === `${workspaceId}:${nodeId}`) return
    openInChat()
    // `data` is intentionally the readiness boundary; the ref prevents a
    // refetch/poll from dispatching another create-conversation request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, examRoute, nodeId, workspaceId])
  if (!data)
    return (
      <div className="node-learning-page">
        <p role="status">{page.error?.message ?? '正在读取节点学习页…'}</p>
        <Button variant="outline" onClick={() => void page.refetch()}>
          {translateUi('重试', 'Retry')}
        </Button>
      </div>
    )
  const manifest = data.package?.manifest
  const activity = manifest ? manifest.activity : tab === 'lab' && data.preview?.training_ready &&
    ['queued','running','failed'].includes(data.build?.status ?? '') ? data.preview.activity : null
  const returnSession = params.get('returnSession')
  const returnHref = returnSession
    ? `/w/${workspaceId}/chat/${encodeURIComponent(returnSession)}`
    : `/w/${workspaceId}/graphs/${data.node.graph_id}?node=${nodeId}`
  const returnLabel = returnSession ? '返回学习对话' : '返回图谱'
  return (
    <main className="node-learning-page">
      <header className="learning-page-header">
        <Link to={returnHref}>
          <ArrowLeft className="size-4" />
          {returnLabel}
        </Link>
        <LearningBuildSettings graphId={data.node.graph_id} />
      </header>
      {openError && (
        <section className="learning-feedback" role="alert">
          <p>学习对话打开失败：{openError}</p>
          <Button size="sm" variant="outline" onClick={openInChat}>
            重试打开对话
          </Button>
        </section>
      )}
      <div className="learning-title">
        <span>{tab === 'lab' ? '交互实验' : data.node.node_type === 'assessment' ? '测评关卡' : '知识教材'}</span>
        <h1>{data.node.label}</h1>
        <p>{data.node.description}</p>
        {data.achievement && (
          <span className="learning-gold">
            <Medal className="size-4" />
            {data.achievement.outdated ? '历史通关（定义已更新）' : '已验证'} · 最佳 {data.achievement.score} {translateUi('分', ' points')}
          </span>
        )}
      </div>
      {!manifest && !activity ? (
        <section className="learning-empty">
          <BookOpen className="size-9" />
          <h2>为这个节点准备一份完整学习页</h2>
          <p>
            {data.node.graph_status === 'candidate'
              ? '请先回到图谱审核并发布，再创建学习页。'
              : '教材、图解、实验和试卷会在后台生成，离开页面也能继续。'}
          </p>
          {data.build && (
            <LearningBuildProgress
              build={data.build}
              busy={control.isPending}
              refreshing={page.isFetching}
              error={control.error?.message ?? page.error?.message}
              onRefresh={() => void page.refetch()}
              onControl={(action) => control.mutate(action)}
            />
          )}
          {build.error && <p role="alert">{build.error.message}</p>}
          {(!data.build || ['cancelled', 'skipped', 'ready'].includes(data.build.status)) && (
            <Button disabled={data.node.graph_status === 'candidate' || build.isPending} onClick={() => build.mutate()}>
              {build.isPending && <LoaderCircle className="size-4 animate-spin" />}
              {build.isPending ? '正在提交任务…' : data.build ? '重新创建学习页' : '创建学习页'}
            </Button>
          )}
        </section>
      ) : (
        <>
          {data.build && ['queued', 'running', 'failed'].includes(data.build.status) && (
            <LearningBuildProgress
              build={data.build}
              busy={control.isPending}
              refreshing={page.isFetching}
              error={control.error?.message ?? page.error?.message}
              onRefresh={() => void page.refetch()}
              onControl={(action) => control.mutate(action)}
            />
          )}
          {data.stale && <p className="learning-feedback">节点定义已更新，当前教材保留原版本。已有进度和试卷不会被覆盖。</p>}
          {manifest && <nav className="learning-tabs" aria-label="学习内容">
            <Button variant={tab === 'lesson' ? 'default' : 'ghost'} onClick={() => setTab('lesson')}>
              教材与任务
            </Button>
            {manifest.activity && (
              <Button variant={tab === 'lab' ? 'default' : 'ghost'} onClick={() => setTab('lab')}>
                互动实验
              </Button>
            )}
            <Button variant={tab === 'exam' ? 'default' : 'ghost'} onClick={() => setTab('exam')}>
              闯关测评
            </Button>
          </nav>}
          {manifest && tab === 'lesson' && (
            <div className="learning-reading">
              <aside>
                <h3>本节目标</h3>
                <ul>
                  {manifest.blueprint.objectives.map((o, i) => (
                    <li key={i}>{o}</li>
                  ))}
                </ul>
                <p>
                  预计 {manifest.blueprint.estimated_minutes} {translateUi('分钟', ' minutes')}
                </p>
                <nav aria-label="章节目录">
                  {manifest.lesson.sections.map((s, i) => (
                    <a key={s.id} href={`#lesson-${s.id}`}>
                      {enrollment?.progress.sections.includes(s.id) ? '✓' : String(i + 1).padStart(2, '0')} {s.title}
                    </a>
                  ))}
                </nav>
                {!enrollment && (
                  <Button disabled={start.isPending} onClick={() => start.mutate()}>
                    开始 / 恢复学习
                  </Button>
                )}
              </aside>
              <article>
                {manifest.image && <LessonImage fileId={manifest.image.file_id} alt={manifest.image.alt} />}
                <figure>
                  <img alt={manifest.lesson.caption} src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(manifest.lesson.svg)}`} />
                  <figcaption>{manifest.lesson.caption}</figcaption>
                </figure>
                {manifest.lesson.sections.map((s) => (
                  <section id={`lesson-${s.id}`} key={s.id}>
                    <h2>{s.title}</h2>
                    <div className="learning-prose">
                      <IncrementalMarkdown text={normalizeLearningMarkdown(s.body)} codeHighlight="plain" />
                    </div>
                    <aside className="learning-takeaway" aria-label="本节小结">
                      <span className="learning-takeaway__label">本节小结</span>
                      <p>{s.takeaway}</p>
                    </aside>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!enrollment || progress.isPending || enrollment.progress.sections.includes(s.id)}
                      onClick={() => progress.mutate({ section_id: s.id })}
                    >
                      <Check className="size-4" />
                      {enrollment?.progress.sections.includes(s.id) ? '本节已读' : '标记本节已读'}
                    </Button>
                  </section>
                ))}
                {manifest.lesson.html && <InlinePreview html={manifest.lesson.html} title="本节交互演示" />}
                <p className="learning-muted">{manifest.provenance}</p>
                {manifest.notes.map((n, i) => (
                  <p className="learning-muted" key={i}>
                    {n}
                  </p>
                ))}
              </article>
            </div>
          )}
          {tab === 'lab' &&
            activity &&
            (enrollment ? (
              <ActivityCard
                key={enrollment.id}
                spec={activity}
                state={enrollment.progress.activity}
                busy={progress.isPending || start.isPending}
                onAction={(action_id) => progress.mutateAsync({ action_id })}
                onReset={() => progress.mutate({ reset_activity: true })}
              />
            ) : (
              <section className="learning-empty">
                <h2>{activity.title}</h2>
                <p>{activity.instructions}</p>
                <Button disabled={start.isPending} onClick={() => start.mutate()}>
                  开始 / 恢复实验
                </Button>
                {(activity.scene_preview || activity.html?.includes('data-lg-action')) && <LearningActivityScene spec={activity} state={{values:{},history:[]}} busy onAction={async()=>{}} />}
              </section>
            ))}
          {manifest && tab === 'exam' &&
            (params.get('attempt') ? (
              <ExamView key={params.get('attempt')} attemptId={params.get('attempt')!} onRestart={() => beginExam.mutate()} />
            ) : (
              <section className="learning-empty">
                <Medal className="size-9" />
                <h2>{manifest.exam.title}</h2>
                <p>
                  {manifest.exam.questions.length} 道笔试题{manifest.exam.practical_points > 0 ? ' + 独立实践卡' : ''} · 满分100 ·{' '}
                  {manifest.exam.pass_score}分通过
                </p>
                <p>交卷后统一反馈。正式挑战不沿用训练完成状态。</p>
                {data.latest_attempt && (
                  <Button
                    variant="outline"
                    onClick={() =>
                      setParams({
                        attempt: data.latest_attempt!.id,
                        ...(activityRoute ? { mode: 'activity' } : {}),
                        ...(returnSession ? { returnSession } : {}),
                      })
                    }
                  >
                    {['active', 'grading'].includes(data.latest_attempt.status) ? '继续上次测评' : '查看上次成绩'}
                  </Button>
                )}
                <Button disabled={beginExam.isPending} onClick={() => beginExam.mutate()}>
                  开始 / 继续测评
                </Button>
              </section>
            ))}
        </>
      )}
      <footer className="learning-page-footer">
        {returnSession ? (
          <Button size="sm" variant="outline" asChild>
            <Link to={returnHref}>
              <MessageCircle className="size-4" />
              返回学习对话
            </Link>
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={openInChat}>
            <MessageCircle className="size-4" />
            打开学习对话
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={openInChat}>
          追问当前节点
        </Button>
        <span>学习进度与正式成绩分别记录，读完教材不会自动获得通关标记。</span>
      </footer>
    </main>
  )
}
