import { useQuery } from '@tanstack/react-query'
import { BookOpenText, ChevronDown, Link2 } from 'lucide-react'
import { Link } from 'react-router-dom'
import { originNames, readRelations, relationNames, sourceParams, type Source } from '@/api/knowledge'
import { workspaceQueryKey } from '@/lib/query-keys'

export function SourceText({ source, workspace, onLocate }: {
  source: Source; workspace: string; onLocate?: (source: Source) => void
}) {
  const locator = source.locator.replace(/^(page|slide):(\d+).*$/, '第 $2 页').replace(/^paragraph:(\d+)$/, '第 $1 段')
  const label = <><BookOpenText className="size-3.5 shrink-0" />{source.filename} · {locator || '原文'}</>
  const url = `/w/${encodeURIComponent(workspace)}/documents/${encodeURIComponent(source.file_id)}?${sourceParams(source)}`
  return <div className="my-2 min-w-0 border-l-2 border-emerald-600/45 pl-2 text-xs leading-relaxed [overflow-wrap:anywhere]">
    <div className="mb-1 flex flex-wrap items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
      {source.side && <span>{source.side === 'source' ? '起点' : '终点'}</span>}
      {onLocate ? <button className="inline-flex items-center gap-1 text-left hover:underline" onClick={() => onLocate(source)}>{label}</button>
        : <Link className="inline-flex min-w-0 items-center gap-1 hover:underline" target="_blank" rel="noopener" to={url}>{label}</Link>}
    </div>
    <p className="whitespace-pre-wrap">{source.excerpt}</p>
  </div>
}

export function RelationEvidence({ workspace, graph, node }: { workspace: string; graph: string; node: string }) {
  const query = useQuery({
    queryKey: workspaceQueryKey(workspace, 'node-relations', graph, node), queryFn: () => readRelations(graph, node),
    enabled: Boolean(graph && node), retry: false, staleTime: 0, gcTime: 0, refetchOnWindowFocus: 'always',
  })
  if (query.isError) return <button className="text-xs text-muted-foreground" onClick={() => void query.refetch()}>关系依据暂不可用，重试</button>
  if (!query.data?.length || query.isFetching) return null
  return <section className="min-w-0 space-y-2 border-t pt-3 text-sm [overflow-wrap:anywhere]">
    <h4 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground"><Link2 className="size-4" />已采纳的联系</h4>
    {query.data.map((r, index) => <details key={r.edge_id} open={index === 0} className="group">
      <summary className="flex cursor-pointer items-center justify-between gap-1 font-medium"><span>{r.source_label} → {r.target_label}</span><ChevronDown className="size-4 shrink-0 group-open:rotate-180" /></summary>
      <div className="my-1 text-xs font-medium text-emerald-700 dark:text-emerald-400">{relationNames[r.relation]} · {originNames[r.origin]}</div>
      {r.stale ? <p className="text-xs text-amber-700 dark:text-amber-300">待复核 · 依据已换版或不可访问，暂不用于带学。</p> : <>
        <p className="text-xs leading-relaxed">{r.rationale}</p>
        {r.conditions && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">适用条件：{r.conditions}</p>}
        {r.sources.map((s, i) => <SourceText key={i} workspace={workspace} source={s} />)}
      </>}
    </details>)}
  </section>
}
