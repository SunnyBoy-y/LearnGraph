import { ChevronDown, Layers } from 'lucide-react'
import { memo, useId, useLayoutEffect, useRef, useState } from 'react'

import { CopyMessageAction } from '@/components/shared/copy-feedback'
import { tx, useI18n } from '@/lib/i18n'
import type { SessionCompaction } from '@/types/sessions'
import './context-summary-divider.css'

export const ContextSummaryDivider = memo(function ContextSummaryDivider({ compaction, onExpand }: {
  compaction: SessionCompaction
  onExpand?: (element: HTMLElement) => void
}) {
  useI18n()
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (open && trigger.current) onExpand?.(trigger.current)
  }, [open, onExpand])
  const { id, turn_count: turns, message_count: messages, summary } = compaction
  const count = turns > 0
    ? tx('{n} 轮对话', turns === 1 ? '{n} turn' : '{n} turns', { n: String(turns) })
    : tx('{n} 条消息', messages === 1 ? '{n} message' : '{n} messages', { n: String(messages) })

  return (
    <div className="context-summary-divider" data-conversation-anchor="context-summary" onKeyDown={event => {
      if (event.key !== 'Escape' || !open) return
      event.stopPropagation()
      setOpen(false)
      trigger.current?.focus({ preventScroll: true })
    }}>
      <div className="context-summary-divider__header">
        <button type="button" ref={trigger} className="context-summary-divider__toggle"
          aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(current => !current)}>
          <span className="context-summary-divider__label">
            <Layers className="context-summary-divider__icon" size={16} aria-hidden />
            <span>{tx('上下文已压缩', 'Context compacted')}</span>
            <span className="context-summary-divider__count">{count}</span>
            <ChevronDown className="context-summary-divider__chevron" size={14} aria-hidden />
          </span>
        </button>
        {open && <CopyMessageAction className="context-summary-divider__copy" label={tx('复制摘要', 'Copy summary')}
          scope={id} text={summary} />}
      </div>
      <div id={bodyId} hidden={!open} className="context-summary-divider__body" role="region"
        aria-label={tx('上下文摘要', 'Context summary')} tabIndex={0}>
        {open && summary}
      </div>
    </div>
  )
})
