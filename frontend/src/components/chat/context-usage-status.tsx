import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useMemo, useRef, useState } from 'react'
import { compactSessionContext } from '@/api/sessions'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'
import { Spinner } from '@/components/ui/spinner'
import { conversationUsage, shortDuration, shortTokens } from '@/lib/conversation-usage'
import type { CompactContextResult, Message, SessionContextUsage } from '@/types/sessions'
import './context-usage-status.css'

function StatGroup({ title, rows }: { title: string; rows: [string, string][] }) {
  return <section className="context-usage-detail__group">
    <h3>{title}</h3>
    <dl>{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
  </section>
}

/** The desktop footer and mobile sheet share the live statistics and compaction state. */
export function ContextUsageStatus({ usage, messages, sessionId, providerId, modelId, agentMode = false, hasMoreHistory = false, onCompacted, presentation = 'footer', sheetOpen, onSheetOpenChange }: {
  usage: SessionContextUsage
  messages: readonly Message[]
  sessionId: string
  providerId?: string
  modelId?: string
  agentMode?: boolean
  hasMoreHistory?: boolean
  onCompacted?: () => void
  presentation?: 'footer' | 'sheet'
  sheetOpen?: boolean
  onSheetOpenChange?: (open: boolean) => void
}) {
  useUiLocale();
  const [open, setOpen] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const [result, setResult] = useState<CompactContextResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const stats = useMemo(() => conversationUsage(messages), [messages])
  // used_ratio measures proximity to compaction, not occupancy of the model window.
  const percent = Math.round(usage.estimated_tokens / Math.max(1, usage.context_window_tokens) * 100)
  const speed = stats.tokensPerSecond === undefined ? '—' : `${Math.round(stats.tokensPerSecond)} tok/s`
  const hit = stats.cacheHit === undefined ? '—' : `${stats.cacheHit}%`
  const canCompact = !compacting && usage.used_ratio >= 0.5
  const segments = [
    `${stats.rounds} 轮 · ${stats.steps} 步`,
    `上下文 ${percent}%`,
    `总耗时 ${shortDuration(stats.duration)} · 工具 ${stats.tools} 次`,
    `↑${shortTokens(stats.input)} · ↓${shortTokens(stats.output)} · 命中 ${hit}`,
    `TTFT ${shortDuration(stats.firstToken)} · ${speed}`,
  ]

  const cancelTimer = () => { clearTimeout(timer.current) }
  useEffect(() => () => clearTimeout(timer.current), [])
  const changeOpen = (next: boolean) => {
    cancelTimer()
    setOpen(next)
    if (!next) { setResult(null); setError(null) }
  }
  const scheduleClose = () => {
    cancelTimer()
    timer.current = setTimeout(() => { if (!compacting) changeOpen(false) }, 180)
  }
  const compact = async () => {
    if (!canCompact) return
    cancelTimer()
    setCompacting(true); setResult(null); setError(null)
    try {
      const response = await compactSessionContext(sessionId, { provider_id: providerId, model_id: modelId, agent_mode: agentMode })
      setResult(response)
      if (!response.skipped) onCompacted?.()
    } catch {
      setError(translateUi("压缩失败，请稍后重试", "Compaction failed. Please try again later"))
    } finally { setCompacting(false) }
  }

  const details = <>
        <StatGroup title={translateUi("会话规模", "Conversation size")} rows={[
          [translateUi("对话轮次", "Turns"), String(stats.rounds)], [translateUi("推理步数", "Reasoning steps"), String(stats.steps)],
        ]} />
        <StatGroup title={translateUi("上下文窗口", "Context window")} rows={[
          [translateUi("窗口占用", "Window usage"), `${percent}%`],
          [translateUi("上下文大小", "Context size"), `${shortTokens(usage.estimated_tokens)} tok`],
          [translateUi("距自动压缩", "Until auto-compaction"), `${shortTokens(usage.remaining_tokens)} tok`],
        ]} />
        <StatGroup title={translateUi("时间开销", "Timing")} rows={[
          [translateUi("生成总耗时", "Total generation time"), shortDuration(stats.duration)], [translateUi("工具调用", "Tool calls"), `${stats.tools} 次`],
        ]} />
        <StatGroup title={translateUi("TOKEN 用量", "Token usage")} rows={[
          [translateUi("输入 token", "Input tokens"), stats.input === undefined ? '—' : `${shortTokens(stats.input)} tok`],
          [translateUi("输出 token", "Output tokens"), stats.output === undefined ? '—' : `${shortTokens(stats.output)} tok`],
          [translateUi("缓存命中率", "Cache hit rate"), hit],
        ]} />
        <StatGroup title={translateUi("响应性能", "Response performance")} rows={[
          [translateUi("首 token 延迟", "Time to first token"), shortDuration(stats.firstToken)], [translateUi("生成吞吐", "Generation throughput"), speed],
        ]} />
        <StatGroup title={translateUi("历史维护", "History maintenance")} rows={[
          [translateUi("摘要覆盖消息", "Messages covered by summary"), `${usage.compacted_message_count ?? 0} 条`],
        ]} />
        <p className="context-usage-detail__note">
          {hasMoreHistory ? translateUi("轮次、步数与用量仅统计已加载的消息。", "Turns, steps and usage include loaded messages only.") : translateUi("轮次、步数与用量统计当前消息版本。", "Turns, steps and usage reflect the current message versions.")}
          {translateUi("上下文为估算值；吞吐按最近回复的输出与总耗时计算。", "Context size is estimated. Throughput uses the latest response output and total duration.")}
        </p>
        <div className="context-usage-detail__compact">
          <Button size="sm" variant="ghost" disabled={!canCompact} onClick={() => void compact()}>
            {compacting && <Spinner className="size-3" />}{compacting ? translateUi("正在压缩…", "Compacting…") : translateUi("立即压缩上下文", "Compact context now")}
          </Button>
          {!canCompact && !compacting && <p>{translateUi("达到压缩阈值的 50% 后可手动压缩", "Manual compaction is available at 50% of the threshold")}</p>}
          {result && <p role="status">{result.skipped ? (result.reason === 'context_too_small' ? translateUi("上下文还小，暂无需压缩", "Context is small; compaction is not needed") : translateUi("没有可压缩的早期消息", "No earlier messages to compact")) : `已压缩：${shortTokens(result.estimated_tokens_before)} → ${shortTokens(result.estimated_tokens_after)} tok`}</p>}
          {error && <p role="alert">{error}</p>}
        </div>
  </>

  if (presentation === 'sheet') {
    return <Sheet open={sheetOpen} onOpenChange={next => { changeOpen(next); onSheetOpenChange?.(next) }}>
      <SheetContent side="bottom" showCloseButton={false} className="context-usage-sheet" data-drawer-swipe="ignore"
        onCloseAutoFocus={event => {
          const trigger = document.getElementById('chat-page-tools-trigger')
          if (trigger) { event.preventDefault(); trigger.focus({ preventScroll: true }) }
        }}>
        <header className="context-usage-sheet__header">
          <SheetTitle>{translateUi("运行统计", "Run statistics")}</SheetTitle>
          <SheetDescription className="sr-only">{translateUi("当前会话的用量及响应性能", "Usage and response performance for this conversation")}</SheetDescription>
          <SheetClose asChild><Button variant="ghost">{translateUi("关闭", "Close")}</Button></SheetClose>
        </header>
        <div className="context-usage-sheet__body">{details}</div>
      </SheetContent>
    </Sheet>
  }

  return <div className="context-usage-status">
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="context-usage-status__trigger" aria-label={translateUi("上下文用量与会话统计", "Context usage & conversation statistics")}
          onFocus={event => { if (event.target.matches(':focus-visible')) changeOpen(true) }}
          onPointerEnter={event => {
            if (event.pointerType === 'touch') return
            cancelTimer(); timer.current = setTimeout(() => changeOpen(true), 180)
          }} onPointerLeave={scheduleClose}>
          {segments.map(segment => <span key={segment}>{segment}</span>)}
        </button>
      </PopoverTrigger>
      <PopoverContent className="context-usage-detail" align="center" side="top" sideOffset={8}
        aria-label={translateUi("上下文用量详情", "Context usage details")}
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => event.preventDefault()}
        onPointerEnter={cancelTimer} onPointerLeave={scheduleClose}>
        {details}
      </PopoverContent>
    </Popover>
  </div>
}
