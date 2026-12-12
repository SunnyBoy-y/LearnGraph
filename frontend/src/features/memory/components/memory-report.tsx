import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { currentWorkspaceQueryKey } from '@/lib/query-keys';
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useContentHighlights } from '@/hooks/use-content-highlights'
import { cn } from '@/lib/utils'
import { memoryParagraphKey, memoryReportContent } from '../memory-motion'
import { Pencil, Sparkles, Trash2 } from 'lucide-react'

import { getMemoryPolicy } from '@/api'
import { MessageResponse } from '@/components/ai-elements/message'
import { EmptyState } from '@/components/shared/page-elements'
import { Button } from '@/components/ui/button'
import type { MemoryProfile, MemoryProfileDimension } from '@/types/memory'
import { buildMemoryReportSections, memoryRefreshFailure } from '../memory-display'
import { workspaceRecallEnabled } from '../memory-policy-state'

export type MemoryReportSelection = { text: string; atomIds: string[] }

const PARAGRAPH_CLASS =
  'whitespace-pre-line break-words selection:bg-primary/20 text-base leading-[1.85] text-foreground'

function ReportBodyParagraphs({ dimensions, changed }: { dimensions: MemoryProfileDimension[]; changed: ReadonlySet<string> }) {
  return (
    <div className="space-y-3.5">
      {dimensions.map((dimension) =>
        dimension.paragraphs.map((paragraph, paragraphIndex) => (
          <p
            className={cn(PARAGRAPH_CLASS, changed.has(memoryParagraphKey(dimension.key, paragraph, paragraphIndex)) && 'memory-content-updated')}
            data-memory-atom-ids={paragraph.atom_ids.join(',')}
            key={memoryParagraphKey(dimension.key, paragraph, paragraphIndex)}
          >
            {paragraph.text}
          </p>
        )),
      )}
    </div>
  )
}

export function MemoryReport({
  busy,
  legacyCount,
  pendingCount,
  profile,
  refreshing = false,
  onForgetSelection,
  onMigrate,
  onOpenPending,
  onRefresh,
  onRequestComposer,
  onSelectionChange,
}: {
  busy: boolean
  legacyCount: number
  pendingCount: number
  profile: MemoryProfile | undefined
  refreshing?: boolean
  onForgetSelection: (selection: MemoryReportSelection) => void
  onMigrate: () => Promise<void>
  onOpenPending: () => void
  onRefresh: () => Promise<void>
  onRequestComposer: () => void
  onSelectionChange: (selection: MemoryReportSelection | null) => void
}) {
  useUiLocale();
  const documentRef = useRef<HTMLDivElement>(null)
  const selectionCallback = useRef(onSelectionChange)
  // 只有报告正文自己发起的选区才会被自动收起：这样从「待确认」跳回报告页、
  // 或聚焦底部输入框导致的 selectionchange 不会清掉正在纠正的上下文。
  const ownsSelection = useRef(false)
  const [selection, setSelection] = useState<MemoryReportSelection | null>(null)
  const [anchor, setAnchor] = useState<{ top: number; left: number } | null>(null)

  useEffect(() => {
    selectionCallback.current = onSelectionChange
  }, [onSelectionChange])

  // 选区被取消（点击别处、Esc、滚动后 collapse）时同步收起纠正浮层。
  useEffect(() => {
    const handleSelectionChange = () => {
      const text = window.getSelection()?.toString().trim() ?? ''
      if (text || !ownsSelection.current) return
      ownsSelection.current = false
      setSelection(null)
      setAnchor(null)
      selectionCallback.current(null)
    }
    document.addEventListener('selectionchange', handleSelectionChange)
    return () => document.removeEventListener('selectionchange', handleSelectionChange)
  }, [])

  const policy = useQuery({
    queryKey: currentWorkspaceQueryKey('memory-policy'),
    queryFn: () => getMemoryPolicy(),
    retry: false,
    staleTime: 60_000,
  })

  const sections = useMemo(
    () => buildMemoryReportSections(profile?.dimensions.length ? profile.dimensions : (
      profile?.structured_sections
        .filter((section) => !(profile.overview && section.heading === '概览'))
        .map((section) => ({ key: section.heading, title: section.heading, paragraphs: section.paragraphs })) ?? []
    )),
    [profile?.dimensions, profile?.structured_sections, profile?.overview],
  )
  const reportContent = useMemo(() => memoryReportContent(profile), [profile])
  const changed = useContentHighlights(
    `${profile?.workspace_id}:${profile?.owner_subject_id}:${profile?.scope}`,
    reportContent,
    reportContent.size > 0,
    1100,
    true,
  )
  const failure = memoryRefreshFailure(profile?.stale_reason)
  const hasReportContent = Boolean(
    sections.length || profile?.overview || profile?.structured_sections.length || profile?.markdown,
  )
  const reportRefreshing = refreshing || profile?.status === 'building'
  const historicalReport = hasReportContent && (
    reportRefreshing || profile?.status === 'stale' || profile?.status === 'failed'
  )

  function clearSelection() {
    ownsSelection.current = false
    setSelection(null)
    setAnchor(null)
    selectionCallback.current(null)
  }

  /** 只收起浮层，保留交给底部输入框的“正在纠正”上下文。 */
  function hidePopover() {
    ownsSelection.current = false
    setSelection(null)
    setAnchor(null)
  }

  function captureSelection() {
    const current = window.getSelection()
    const text = current?.toString().trim() ?? ''
    const anchorNode = current?.anchorNode
    if (!text || !anchorNode || !documentRef.current?.contains(anchorNode)) {
      if (ownsSelection.current) clearSelection()
      return
    }
    const element = anchorNode instanceof Element ? anchorNode : anchorNode.parentElement
    const paragraph = element?.closest<HTMLElement>('[data-memory-atom-ids]')
    const atomIds = paragraph?.dataset.memoryAtomIds?.split(',').filter(Boolean) ?? []
    if (!atomIds.length) {
      if (ownsSelection.current) clearSelection()
      return
    }
    const range = current?.rangeCount ? current.getRangeAt(0) : null
    const host = documentRef.current.getBoundingClientRect()
    const rect = range?.getBoundingClientRect()
    const next: MemoryReportSelection = { text, atomIds }
    ownsSelection.current = true
    setSelection(next)
    if (rect && rect.width + rect.height > 0) {
      const hostWidth = host.width || 1
      const left = Math.min(Math.max(rect.left - host.left + rect.width / 2 - 132, 8), Math.max(hostWidth - 280, 8))
      // rect 与 host 同为视口坐标系，两者相减即得到浮层在报告正文内的相对位置；
      // 浮层放在选区下方，避免遮住正在阅读的那一句话。
      setAnchor({ top: Math.max(rect.bottom - host.top + 6, 0), left })
    } else {
      setAnchor(null)
    }
    selectionCallback.current(next)
  }

  const recallEnabled = workspaceRecallEnabled(policy.data)
  const overviewAtomIds = profile?.structured_sections
    .find((section) => section.heading === '概览')?.paragraphs.flatMap((paragraph) => paragraph.atom_ids) ?? []

  return (
    <section className="flex min-w-0 flex-col" aria-label="记忆摘要正文">
      <header className="mb-5 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        <span>{historicalReport ? `此版报告基于 ${profile?.source_count ?? 0} 条记忆` : `基于 ${profile?.source_count ?? 0} 条当前有效记忆`}</span>
        {recallEnabled === false ? (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-50/70 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
            <span className="size-1.5 rounded-full bg-amber-500" />
            记忆已暂停
          </span>
        ) : null}
      </header>

      {reportRefreshing || profile?.status === 'stale' || profile?.status === 'failed' ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-500/20 bg-amber-50/70 px-6 py-2.5 text-xs text-amber-800 sm:px-10 dark:bg-amber-950/25 dark:text-amber-200"
        >
          <span className="flex items-center gap-2">
            <span className="size-1.5 shrink-0 rounded-full bg-amber-500" />
            <span>
              {reportRefreshing
                ? hasReportContent ? '正在更新学习报告，仍可查看上一版。' : '正在生成学习报告。'
                : failure
                  ? `上次刷新失败：${failure.message}${failure.at ? `（${failure.at}）` : ''}。${hasReportContent ? '仍可查看上一版报告。' : '可重新生成学习报告。'}`
                  : profile?.status === 'failed'
                    ? hasReportContent ? '报告刷新失败，仍可查看上一版。' : '报告暂时未能生成，可重新刷新报告。'
                    : hasReportContent ? '记忆已有变化，当前显示上一版报告。' : '记忆已经有变化，刷新后会重新整理学习报告。'}
            </span>
          </span>
          <Button
            className="h-7 border-amber-500/30 bg-background/85 text-amber-900 hover:bg-background dark:border-amber-400/30 dark:text-amber-100"
            disabled={busy || reportRefreshing}
            onClick={() => void onRefresh()}
            size="xs"
            variant="outline"
          >
            {reportRefreshing ? translateUi("更新中…", "Updating…") : '立即刷新'}
          </Button>
        </div>
      ) : profile?.status === 'atomic_snapshot' ? (
        <div className="flex items-start gap-2 border-b border-primary/15 bg-primary/[0.04] px-6 py-2.5 text-xs leading-5 text-muted-foreground sm:px-10">
          <Sparkles className="mt-0.5 size-3.5 shrink-0 text-primary" />
          <span>
            当前为原子快照：还没有配置记忆摘要模型，先把每条记忆清晰列出。配置提取/摘要模型后，可在右上角菜单中刷新摘要。
          </span>
        </div>
      ) : null}

      <div className="py-1">
        <div className="relative w-full" onMouseUp={captureSelection} ref={documentRef}>
          <div className="relative">
            {selection && anchor ? (
              <div
                className="absolute z-20"
                style={{ top: anchor.top, left: anchor.left }}
              >
                <div className="flex items-center gap-0.5 rounded-full border bg-popover/95 px-2 py-1 shadow-md backdrop-blur">
                  <span className="pl-1 pr-1.5 text-[11px] text-muted-foreground">
                    这部分不准确？
                  </span>
                  <Button
                    onClick={() => {
                      hidePopover()
                      onRequestComposer()
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                    size="xs"
                    variant="ghost"
                  >
                    <Pencil className="size-3" />修改
                  </Button>
                  <Button
                    onClick={() => {
                      const target = selection
                      clearSelection()
                      onForgetSelection(target)
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                    size="xs"
                    variant="ghost"
                  >
                    <Trash2 className="size-3 text-destructive" />忘记这件事
                  </Button>
                </div>
              </div>
            ) : null}

              {sections.length || profile?.overview ? (
                <article>
                  {profile?.overview ? (
                    <section>
                      <h3 className="text-lg font-semibold">
                        概览
                      </h3>
                      <p data-memory-atom-ids={overviewAtomIds.join(',')} className={cn(PARAGRAPH_CLASS, 'mt-1.5', changed.has('overview') && 'memory-content-updated')}>
                        {profile.overview}
                      </p>
                    </section>
                  ) : null}

                  <div className={profile?.overview ? 'mt-7 space-y-7' : 'space-y-7'}>
                    {sections.map((section) => (
                      <section key={section.id}>
                        <h3 className="text-lg font-semibold">
                          {section.title}
                        </h3>
                        <div className="mt-1.5">
                          <ReportBodyParagraphs dimensions={section.dimensions} changed={changed} />
                        </div>
                      </section>
                    ))}
                  </div>
                </article>
              ) : profile?.markdown ? (
                <div className={changed.has('markdown') ? 'memory-content-updated' : undefined}>
                  <MessageResponse className="text-base leading-[1.85] text-foreground">
                    {profile.markdown}
                  </MessageResponse>
                </div>
              ) : (
                <div>
                  <EmptyState
                    description={reportRefreshing
                      ? '报告生成后会显示在这里。'
                      : profile?.status === 'failed' || profile?.status === 'stale'
                        ? '可以点击「立即刷新」重试，或在下方输入框补充需要记住的内容。'
                        : '在下方输入框告诉 AI 导师值得长期记住的事实、偏好或变化。'}
                    title={reportRefreshing
                      ? '正在生成学习报告'
                      : profile?.status === 'failed'
                        ? '学习报告暂时无法生成'
                        : profile?.status === 'stale'
                          ? '学习报告需要更新'
                          : '还没有可以生成报告的记忆'}
                  />
                  {legacyCount ? (
                    <div className="mt-4 flex justify-center">
                      <Button
                        disabled={busy}
                        onClick={() => void onMigrate()}
                        size="sm"
                        variant="outline"
                      >
                        <Sparkles className="size-3.5" />
                        整理 {legacyCount} 条旧记忆
                      </Button>
                    </div>
                  ) : null}
                </div>
              )}

          </div>
        </div>
      </div>

      {pendingCount ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t bg-muted/15 px-6 py-3.5 sm:px-10">
          <p className="text-sm text-muted-foreground">
            有 {pendingCount} 条新理解等待你的确认
          </p>
          <Button onClick={onOpenPending} size="sm" variant="ghost">
            查看 →
          </Button>
        </div>
      ) : null}
    </section>
  )
}
