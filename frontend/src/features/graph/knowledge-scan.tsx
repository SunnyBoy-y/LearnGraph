import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, BookOpenCheck, GitCompareArrows, Pause, Play, Search, X } from 'lucide-react'
import { listFiles } from '@/api/files'
import { ApiError } from '@/api/client'
import { advanceScan, listScans, originNames, proposeScan, readScan, relationNames, startScan, type DraftTarget, type Scan, type Source } from '@/api/knowledge'
import { Button } from '@/components/ui/button'
import { workspaceQueryKey } from '@/lib/query-keys'
import { SourceText } from './relation-evidence'

const roles = { explain: '讲解', use: '使用', assess: '考查', uncertain: '待核对' }
const findings = {
  unknown: '覆盖不完整或有疑点，暂不能判断。', unused: '在指定范围内未找到使用记录。',
  explained: '首次使用前已找到讲解。', missing: '首次使用前，在指定范围内未找到讲解。',
}
type FileChoice = { id: string; original_name: string }
type ScanProps = {
  workspace: string; file?: FileChoice; graph?: string; nodes?: { id: string; label: string; node_type: string }[]
  selection?: string[]; onLocate?: (source: Source) => void; onReview?: (target: DraftTarget) => void; onClose: () => void
}
const input = 'w-full min-w-0 rounded-md border bg-background px-2 py-1.5 text-sm text-foreground'

function Results({ scan, workspace, onLocate, graph }: Pick<ScanProps, 'workspace' | 'onLocate' | 'graph'> & { scan: Scan }) {
  const [role, setRole] = useState('')
  const [count, setCount] = useState(20)
  const hits = scan.observations.map((o, index) => ({ ...o, index })).filter(o => !role || role === o.role)
  return <div className="min-w-0 space-y-3 text-xs leading-relaxed">
    <div className="space-y-1 border-y py-2">
      <p className="font-semibold">核查范围 · {scan.files.length} 份资料</p>
      {scan.files.map((f, i) => <div key={f.file_id}>
        {i+1}. {f.name} · {f.pages ? `${f.covered_pages}/${f.pages} 页` : `${f.segments} 段`}
        {f.incomplete && <p className="text-amber-700 dark:text-amber-300">{f.missing.length ? `未解析：第 ${f.missing.slice(0, 18).join('、')}${f.missing.length > 18 ? ' 等' : ''} 页` : '解析或总页数信息不完整'}</p>}
      </div>)}
    </div>
    {graph ? <>
      <p className="font-medium">{scan.relations.length ? `发现 ${scan.relations.length} 条候选联系` : '尚未发现有两端原文支持的联系。'}</p>
      {scan.limited && <p className="text-muted-foreground">按候选分组对照，未穷举全部组合。</p>}
      {scan.relations.slice(0, count).map((r, i) => <details className="border-t pt-2" key={i} open={i === 0}>
        <summary className="cursor-pointer font-semibold">{r.labels.join(' → ')}</summary>
        <p className="my-1 text-emerald-700 dark:text-emerald-400">{relationNames[r.relation]} · {originNames[r.origin]}</p>
        <p>{r.rationale}</p><p className="text-muted-foreground">适用条件：{r.conditions}</p>
        {r.sources.map((source, j) => <SourceText key={j} {...{ workspace, source }} />)}
      </details>)}
    </> : <>
      <div className="space-y-1"><h4 className="text-sm font-semibold">{scan.topic}</h4>
        <p className="font-medium">{scan.complete ? findings[scan.finding] : '正在读取，结论待核查。'}</p>
        {scan.first_use != null && <p>首次使用：{scan.observations[scan.first_use].source.filename} · {scan.observations[scan.first_use].source.locator.replace(/^(page|slide):(\d+).*$/, '第 $2 页')}</p>}
      </div>
      <div className="flex flex-wrap gap-1">{['', ...Object.keys(roles)].map(k => {
        const n = scan.observations.filter(o => !k || k === o.role).length
        return k !== 'uncertain' || n ? <Button key={k} size="xs" variant={role === k ? 'secondary' : 'ghost'} aria-pressed={k === role} onClick={() => setRole(k)}>
          {roles[k as keyof typeof roles] || '全部'} {n}</Button> : null
      })}</div>
      {hits.slice(0, count).map(o => <div key={o.index} className="border-t pt-2">
        <strong>{o.index === scan.first_use ? '首次使用' : roles[o.role]}</strong>
        <SourceText workspace={workspace} source={o.source} onLocate={onLocate} />
      </div>)}
    </>}
    {count < (graph ? scan.relations.length : hits.length) && <Button size="xs" variant="ghost" onClick={() => setCount(count + 20)}>显示更多</Button>}
  </div>
}

export function KnowledgeScanPanel({ workspace, graph = '', nodes = [], selection = [], file, onReview, onLocate, onClose }: ScanProps) {
  const [topic, setTopic] = useState('')
  const [files, setFiles] = useState<FileChoice[]>(file ? [file] : [])
  const [branches, setBranches] = useState(selection)
  const [search, setSearch] = useState('')
  const [scan, setScan] = useState<Scan>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [paused, setPaused] = useState(false)
  const [checking, setChecking] = useState(false)
  const stop = useRef(false)
  const client = useQueryClient()
  const recentKey = workspaceQueryKey(workspace, 'knowledge-scans', graph, file?.id)
  const recent = useQuery({ queryKey: recentKey, queryFn: () => listScans(graph, file?.id || ''), staleTime: 0 })
  const library = useQuery({ queryKey: workspaceQueryKey(workspace, 'files', 'scan', search), queryFn: () => listFiles({ q: search, limit: 100 }), enabled: !scan })
  useEffect(() => () => { stop.current = true }, [])
  const scanId = scan?.id
  useEffect(() => {
    if (!scanId || busy) return
    let active = true
    let pending = false
    async function recheck() {
      if (document.hidden || pending || !scanId) return
      pending = true
      setChecking(true)
      try {
        const fresh = await readScan(scanId)
        if (active) setScan(fresh)
      } catch (e) {
        if (active) {
          setScan(undefined)
          setError(e instanceof Error ? e.message : '无法重新核对资料权限。')
        }
      } finally {
        pending = false
        if (active) setChecking(false)
      }
    }
    window.addEventListener('focus', recheck)
    document.addEventListener('visibilitychange', recheck)
    return () => {
      active = false
      window.removeEventListener('focus', recheck)
      document.removeEventListener('visibilitychange', recheck)
    }
  }, [scanId, busy])
  async function run(work: () => Promise<void>) {
    if (busy || checking) return
    stop.current = false
    setBusy(true); setError(''); setPaused(false)
    try { await work() } catch (e) {
      if (e instanceof ApiError && [401, 403, 404, 409].includes(e.status)) setScan(undefined)
      setError(e instanceof Error ? e.message : '读取失败，请重试。')
    }
    finally { setBusy(false); void client.invalidateQueries({ queryKey: recentKey }) }
  }
  function analyze() {
    void run(async () => {
      let current = scan ? await readScan(scan.id) : await startScan({
        file_ids: files.map(f => f.id), topic: topic.trim(), graph_id: graph || undefined, branch_ids: branches,
      })
      setScan(current)
      while (!stop.current && !current.complete) {
        current = await advanceScan(current)
        setScan(current)
      }
    })
  }
  function move(index: number, step: number) {
    const copy = [...files]
    const [moved] = copy.splice(index, 1)
    copy.splice(index + step, 0, moved)
    setFiles(copy)
  }
  function reset() {
    if (scan) {
      setTopic(scan.topic); setBranches(scan.branches)
      setFiles(scan.files.map(f => ({ id: f.file_id, original_name: f.name })))
    }
    setError(''); setScan(undefined)
  }
  return <section className="flex min-h-0 min-w-0 flex-col gap-3 text-sm [overflow-wrap:anywhere]" aria-label={graph ? '发现联系' : '教材核查'}>
    <header className="flex items-center gap-2"><BookOpenCheck className="size-4" /><strong className="mr-auto">{graph ? '发现跨章节联系' : '教材核查'}</strong>
      {scan && <Button size="xs" variant="ghost" disabled={busy || checking} onClick={reset}>重新选择</Button>}
      <Button variant="ghost" size="icon-sm" title="关闭" aria-label="关闭核查" onClick={onClose}><X /></Button>
    </header>
    {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
    {!scan ? <div className="min-h-0 space-y-3 overflow-y-auto pr-1">
      {!graph && <label className="block space-y-1"><span className="text-xs font-medium">核查知识点</span>
        <input className={input} maxLength={180} value={topic} onChange={e => setTopic(e.target.value)} placeholder="输入概念、方法或公式" /></label>}
      {graph && <details><summary className="cursor-pointer text-xs font-medium">章节范围 · {branches.length ? `已选 ${branches.length} 个分支` : '全图'}</summary>
        <div className="mt-2 max-h-44 overflow-y-auto">{nodes.filter(n => n.node_type !== 'root').map(n => <label className="flex items-center gap-2 py-1 text-xs" key={n.id}>
          <input type="checkbox" checked={branches.includes(n.id)} onChange={e => setBranches(e.target.checked ? [...branches, n.id] : branches.filter(id => id !== n.id))} />{n.label}</label>)}</div>
      </details>}
      <div><p className="mb-1 text-xs font-medium">教学顺序 · {files.length} 份资料</p>
        {files.map((f, i) => <div className="flex items-center gap-0.5 border-t py-1" key={f.id}>
          <span className="mr-auto min-w-0 text-xs">{i+1}. {f.original_name}</span>
          <Button size="icon-sm" variant="ghost" title="上移" aria-label="上移" disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp /></Button>
          <Button size="icon-sm" variant="ghost" title="下移" aria-label="下移" disabled={i === files.length-1} onClick={() => move(i, 1)}><ArrowDown /></Button>
          <Button size="icon-sm" variant="ghost" title="移出范围" aria-label="移出范围" onClick={() => setFiles(files.filter(v => v.id !== f.id))}><X /></Button>
        </div>)}
      </div>
      <label className="flex items-center gap-1.5"><Search className="size-4" /><input value={search} onChange={e => setSearch(e.target.value)} className={input} placeholder="搜索资料库" /></label>
      <div className="max-h-44 space-y-1 overflow-y-auto">
        {library.isError && <p role="alert" className="text-xs text-destructive">{library.error.message}</p>}
        {library.data?.filter(f => !files.some(v => v.id === f.id)).map(f => <button key={f.id} disabled={files.length >= 100} className="block w-full rounded px-1.5 py-1.5 text-left text-xs hover:bg-muted" onClick={() => setFiles([...files, f])}>+ {f.original_name}{f.parse_status !== 'indexed' && ' · 未解析'}</button>)}
      </div>
      {!!recent.data?.length && <div className="space-y-1 border-t pt-2"><p className="text-xs text-muted-foreground">最近核查</p>
        {recent.data.map(item => <button key={item.id} className="block w-full py-1 text-left text-xs hover:underline" disabled={busy} onClick={() => void run(async () => {
          if (item.proposal && onReview) onReview(item.proposal)
          else setScan(await readScan(item.id))
        })}>{item.topic || new Date(item.updated_at).toLocaleString()} · {item.proposal ? '查看草案' : item.complete ? '查看结果' : '继续核查'}</button>)}
      </div>}
    </div> : <>
      <div role="status" className="space-y-1 text-xs text-muted-foreground">
        <span>{scan.complete ? '核查结束' : scan.cursor < scan.reading_batches ? '读取教材' : '对照原文'} · {scan.cursor}/{scan.total} 批</span>
        <progress className="block h-1.5 w-full accent-emerald-600" value={scan.cursor} max={scan.total || 1} />
      </div>
      <div className="min-h-0 overflow-y-auto pr-1" hidden={checking}><Results {...{ scan, workspace, graph, onLocate }} /></div>
    </>}
    {checking ? <p role="status" className="text-xs text-muted-foreground">正在核对资料版本和权限</p>
      : !scan ? <Button size="sm" disabled={busy || !files.length || (!graph && !topic.trim())} onClick={analyze}><BookOpenCheck />{busy ? '正在准备' : '开始核查'}</Button>
      : !scan.complete ? busy ? <Button size="sm" variant="outline" disabled={paused} onClick={() => { stop.current = true; setPaused(true) }}><Pause />{paused ? '本批结束后暂停' : '暂停核查'}</Button>
        : <Button size="sm" onClick={analyze}><Play />继续核查</Button>
        : graph && scan.relations.length > 0 && <Button size="sm" disabled={busy} onClick={() => void run(async () => {
          const target = scan.proposal || await proposeScan(scan.id)
          void client.invalidateQueries({ queryKey: workspaceQueryKey(workspace, 'sessions') })
          onReview?.(target)
        })}><GitCompareArrows />{scan.proposal ? '查看原图草案' : '生成草案并审阅'}</Button>}
  </section>
}
