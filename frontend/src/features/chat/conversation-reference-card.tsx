import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { ArrowUpRight, ChevronDown, Quote, X } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import './conversation-reference-card.css'

export type ReferenceExcerpt = { id: string; role: string; text: string }

export function ConversationReferenceCard({ title, selection, status, excerpts, sourceHref, onRemove, actions }: {
  title: string
  selection?: boolean
  status: string
  excerpts: ReferenceExcerpt[]
  sourceHref: (id: string) => string
  onRemove: () => void
  actions?: ReactNode
}) {
  useUiLocale();
  const [open, setOpen] = useState(false)
  const id = useId()
  return <section className="rail-reference-card" aria-label={translateUi("会话引用", "Conversation reference")}>
    <div className="rail-reference-card__header">
      <button type="button" className="rail-reference-card__toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <span className="rail-reference-card__icon"><Quote size={16} aria-hidden="true" /></span>
        <span className="rail-reference-card__copy">
          <span className="rail-reference-card__label">{selection ? translateUi("划词引用", "Selected text reference") : translateUi("参考会话", "Referenced conversation")} <small>{status}</small></span>
          <strong title={title}>{title}</strong>
        </span>
        <ChevronDown size={14} className="rail-reference-card__chevron" aria-hidden="true" />
      </button>
      <button type="button" className="rail-reference-card__remove" title={translateUi("移除引用", "Remove reference")} aria-label={translateUi("移除引用", "Remove reference")} onClick={onRemove}><X size={16} /></button>
    </div>
    <div className="rail-reference-card__details" id={id} hidden={!open}>
      {excerpts.map(item => <Link key={item.id} to={sourceHref(item.id)} className="rail-reference-card__excerpt">
        <span>{item.role === 'user' ? translateUi("你的提问", "Your question") : selection ? translateUi("选中的原文", "Selected source text") : translateUi("助手回答", "Assistant response")} <ArrowUpRight size={12} aria-hidden="true" /></span>
        <p>{item.text}</p>
      </Link>)}
      {actions}
    </div>
  </section>
}
