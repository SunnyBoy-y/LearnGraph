import { ArrowUp, Check, GripVertical, Pencil, Plus, Undo2, X } from 'lucide-react'
import { useState } from 'react'
import { tx } from '@/lib/i18n'
import type { Operation, Topic } from './use-teach-back'

type Props = {
  topics: Topic[]
  undo: boolean
  onSelect: (id: string) => void
  perform: (op: Operation) => Promise<boolean>
  busy: boolean
}
export function TeachBackTopics({ topics, undo, onSelect, perform, busy }: Props) {
  const [edit, setEdit] = useState<{ index: number; title: string }>()
  const items = topics.map(({ id, title }) => ({ id, title }))
  const move = (from: number, to: number) => {
    if (from === to || !items[from] || busy) return
    items.splice(to, 0, ...items.splice(from, 1))
    void perform({ kind: 'topics', items })
  }
  const form = edit && (
    <form
      className="tb-row"
      onSubmit={async (e) => {
        e.preventDefault()
        const title = edit.title.trim()
        if (!title) return
        const next: { id?: string; title: string }[] = items.slice()
        next[edit.index] = { ...next[edit.index], title }
        if (await perform({ kind: 'topics', items: next })) setEdit(undefined)
      }}
    >
      <input
        aria-label={tx('知识点名称', 'Topic name')}
        autoFocus
        maxLength={180}
        value={edit.title}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setEdit(undefined)
        }}
        onChange={(e) => setEdit({ ...edit, title: e.target.value })}
      />
      <button className="tb-tool" disabled={busy || !edit.title.trim()} title={tx('保存', 'Save')}>
        <Check />
      </button>
      <button type="button" className="tb-tool" onClick={() => setEdit(undefined)} title={tx('取消', 'Cancel')}>
        <X />
      </button>
    </form>
  )
  return (
    <div className="tb-list">
      {topics.map((t, i) => (
        <div
          key={t.id}
          className="tb-topic"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            const from = e.dataTransfer.getData('application/x-teach-back')
            if (from) {
              e.preventDefault()
              move(Number(from), i)
            }
          }}
        >
          {edit?.index === i ? (
            form
          ) : (
            <>
              <span
                draggable={!busy}
                onDragStart={(e) => e.dataTransfer.setData('application/x-teach-back', String(i))}
              >
                <GripVertical />
              </span>
              <button className="tb-line" disabled={busy} onClick={() => onSelect(t.id)}>
                <small>{String(i + 1).padStart(2, '0')}</small>
                <span>{t.title}</span>
                {t.last_score != null ? (
                  <b>{t.last_score}</b>
                ) : (
                  t.attempt > 0 && <small>{tx('讲解中', 'Started')}</small>
                )}
              </button>
              {i > 0 && (
                <button
                  className="tb-tool tb-up"
                  title={tx('上移', 'Move up')}
                  disabled={busy}
                  onClick={() => move(i, i - 1)}
                >
                  <ArrowUp />
                </button>
              )}
              <button
                className="tb-tool"
                title={tx('重命名', 'Rename')}
                disabled={busy}
                onClick={() => setEdit({ index: i, title: t.title })}
              >
                <Pencil />
              </button>
              <button
                className="tb-tool"
                title={tx('移除', 'Remove')}
                disabled={busy}
                onClick={() => void perform({ kind: 'topics', items: items.filter((a) => a.id !== t.id) })}
              >
                <X />
              </button>
            </>
          )}
        </div>
      ))}
      {edit?.index === items.length && form}
      <div className="tb-row">
        <button className="tb-tool" disabled={busy} onClick={() => setEdit({ index: topics.length, title: '' })}>
          <Plus />
          {tx('添加知识点', 'Add topic')}
        </button>
        {undo && (
          <button
            className="tb-tool"
            title={tx('撤销修改', 'Undo changes')}
            disabled={busy}
            onClick={() => void perform({ kind: 'topics', undo: true })}
          >
            <Undo2 />
          </button>
        )}
      </div>
    </div>
  )
}
