import { useState } from 'react'
import { tx } from '@/lib/i18n'
import type { Mark, Report } from './use-teach-back'

export function Annotations({ text, marks }: { text: string; marks: Mark[] }) {
  const [open, setOpen] = useState<number>()
  const chars = Array.from(text)
  const labels = {
    correct: tx('正确', 'Correct'),
    incorrect: tx('错误', 'Incorrect'),
    corrected: tx('自行纠正', 'Self-corrected'),
    imprecise: tx('表达存疑', 'Ambiguous'),
  }
  const spans = []
  let pos = 0
  for (const mark of [...marks].sort((a, b) => a.start - b.start)) {
    if (mark.start < pos || chars.slice(mark.start, mark.end).join('') !== mark.quote) continue
    spans.push(chars.slice(pos, mark.start).join(''))
    const title = `${labels[mark.type]} · ${mark.explanation}`
    spans.push(
      <span
        key={mark.start}
        role="button"
        tabIndex={0}
        className={`tb-mark ${mark.type}`}
        title={title}
        aria-label={`${mark.quote} · ${title}`}
        aria-expanded={open === mark.start}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            e.currentTarget.click()
          }
        }}
        onClick={() => setOpen(open === mark.start ? undefined : mark.start)}
      >
        {mark.quote}
      </span>,
    )
    pos = mark.end
  }
  const detail = marks.find((m) => m.start === open)
  return (
    <>
      {spans}
      {chars.slice(pos).join('')}
      {detail && (
        <span className="tb-detail">
          {labels[detail.type]} · {detail.explanation}
        </span>
      )}
    </>
  )
}

export function Evaluation({ report: r, text, animate }: { report: Report; text: string; animate: boolean }) {
  return (
    <section className={`tb-report ${animate ? 'tb-reveal' : ''}`} aria-label={tx('讲解评价', 'Feedback')}>
      <div className="tb-score">
        <strong>{r.score}</strong>
        <small>/ 100</small>
        {r.previous != null && (
          <small>
            {tx('上次', 'Previous')} {r.previous}
          </small>
        )}
        <small>
          {r.turns} {tx('轮讲解', 'turns')} · {r.hints} {tx('次提示', 'hints')}
        </small>
      </div>
      <p>{text}</p>
      {r.comments.map((line, i) => (
        <p key={i}>{line}</p>
      ))}
      {r.annotations
        .filter((a) => a.type === 'corrected')
        .map((a, i) => (
          <p className="tb-corrected" key={i}>
            {tx('自行纠正', 'Self-corrected')} · {a.explanation}
          </p>
        ))}
      {r.missing.map((line, i) => (
        <p key={i} className="tb-missing">
          {tx('还差一点', 'Missing')} · {line}
        </p>
      ))}
      <p>
        <b>{tx('建议', 'Suggestion')}</b>　{r.suggestion}
      </p>
      {!!r.points?.length && (
        <details>
          <summary>{tx('本题采分点', 'Answer criteria')}</summary>
          {r.points.map((point, i) => (
            <p key={i}>
              {i + 1}. {point}
            </p>
          ))}
        </details>
      )}
    </section>
  )
}
