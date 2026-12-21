import { ThinkingChain } from '@/components/chat/thinking-chain'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Check, ChevronDown, ListFilter } from 'lucide-react'
import { useState } from 'react'
import type { MessagePart } from '@/types/sessions'
import { tx } from '@/lib/i18n'
import type { Stage, Topic } from './use-teach-back'

export function Process({
  steps,
  live = false,
  duration,
}: {
  steps?: Stage[]
  live?: boolean
  duration?: number
}) {
  if (!steps?.length) return null
  const parts: MessagePart[] = steps.map((step, i) => ({
    id: String(i),
    type: step.kind === 'step' ? 'text' : 'reasoning_summary',
    content: step.text,
    data: step.kind === 'step' ? { kind: 'commentary' } : {},
    status: live && i === steps.length - 1 ? 'streaming' : 'completed',
  }))
  return (
    <ThinkingChain
      chainParts={parts}
      messageStatus={live ? 'streaming' : 'completed'}
      defaultOpen
      completedDurationSec={duration}
      renderPart={(part) =>
        part.type === 'reasoning_summary' ? <span className="tb-process-text">{part.content}</span> : null
      }
    />
  )
}

export function TopicSwitch({
  topics,
  index,
  select,
  manage,
  disabled,
}: {
  topics: Topic[]
  index: number
  select: (id: string) => void
  manage: () => void
  disabled: boolean
}) {
  const [open, setOpen] = useState(false)
  const current = topics[index]
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button className="tb-title" disabled={disabled}>
          <i data-status={current.status} />
          <strong>{current.title}</strong>
          <small>
            {index + 1} / {topics.length}
          </small>
          <ChevronDown />
        </button>
      </PopoverTrigger>
      <PopoverContent className="tb-menu" sideOffset={8} collisionPadding={12}>
        <div className="tb-menu-list">
          {topics.map((t, i) => (
            <button
              key={t.id}
              aria-current={i === index}
              onClick={() => {
                setOpen(false)
                if (i !== index) select(t.id)
              }}
            >
              <small>{String(i + 1).padStart(2, '0')}</small>
              <span>{t.title}</span>
              <small>
                {t.status === 'evaluated'
                  ? t.last_score + tx(' 分', ' pts')
                  : t.attempt
                    ? tx('讲解中', 'Started')
                    : tx('未开始', 'New')}
              </small>
              {i === index && <Check size={15} />}
            </button>
          ))}
        </div>
        <button
          onClick={() => {
            setOpen(false)
            manage()
          }}
        >
          <ListFilter size={15} />
          {tx('调整知识点', 'Edit topics')}
        </button>
      </PopoverContent>
    </Popover>
  )
}
