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
  const [open, setOpen] = useState(false)
  const id = useId()
  return <section className="rail-reference-card" aria-label="会话引用">
    <div className="rail-reference-card__header">
      <button type="button" className="rail-reference-card__toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <span className="rail-reference-card__icon"><Quote size={16} aria-hidden="true" /></span>
        <span className="rail-reference-card__copy">
          <span className="rail-reference-card__label">{selection ? '划词引用' : '参考会话'} <small>{status}</small></span>
          <strong title={title}>{title}</strong>
        </span>
        <ChevronDown size={14} className="rail-reference-card__chevron" aria-hidden="true" />
      </button>
      <button type="button" className="rail-reference-card__remove" title="移除引用" aria-label="移除引用" onClick={onRemove}><X size={16} /></button>
    </div>
    <div className="rail-reference-card__details" id={id} hidden={!open}>
      {excerpts.map(item => <Link key={item.id} to={sourceHref(item.id)} className="rail-reference-card__excerpt">
        <span>{item.role === 'user' ? '你的提问' : selection ? '选中的原文' : '助手回答'} <ArrowUpRight size={12} aria-hidden="true" /></span>
        <p>{item.text}</p>
      </Link>)}
      {actions}
    </div>
  </section>
}
