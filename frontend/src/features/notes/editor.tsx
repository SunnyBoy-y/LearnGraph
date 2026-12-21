import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { BlockNoteSchema, defaultBlockSpecs, filterSuggestionItems, insertOrUpdateBlockForSlashMenu } from '@blocknote/core'
import { zh, en } from '@blocknote/core/locales'
import { createReactBlockSpec, getDefaultReactSlashMenuItems, SuggestionMenuController, useCreateBlockNote } from '@blocknote/react'
import { BlockNoteView } from '@blocknote/mantine'
import '@blocknote/mantine/style.css'
import { ArrowLeft, Bold, Check, Heading2, Italic, List, Maximize2, Minimize2, Paperclip, PencilRuler, Redo2, Undo2, X } from 'lucide-react'
import { apiClient } from '@/api/client'
import { uploadFile, downloadFile } from '@/api/files'
import { tx, getLocale } from '@/lib/i18n'
import { toast } from '@/lib/notifications'
import { Board } from './drawing'
import { useAutosave } from './autosave'
import { ExportNoteMenu } from './export'

const drawing = createReactBlockSpec({ type: 'drawing', propSchema: { ink: { default: '[]' } }, content: 'none' }, {
  render: ({ block, editor }) => <Board ink={block.props.ink} save={ink => editor.updateBlock(block, { props: { ink } })} />,
})()
const schema = BlockNoteSchema.create({ blockSpecs: { ...defaultBlockSpecs, drawing } })
export type DocumentData = { id: string, title: string, revision: number, blocks: typeof schema.Block[] }
type Review = { id: string, block_id: string, original: string, replacement: string | null, comment: string }
type Props = { initial: DocumentData, compact?: boolean, onBack: () => void, onCopy: (draft: Partial<DocumentData>) => Promise<unknown> }

function locate(container: HTMLElement, review: Review) {
  const target = container.querySelector(`[data-id="${CSS.escape(review.block_id)}"] .bn-inline-content`)
  const text = target?.textContent || ''
  const start = text.indexOf(review.original)
  if (!target || start < 0 || start !== text.lastIndexOf(review.original)) {
    toast.error(tx('原文已变化或有重复', 'Text changed or ambiguous'))
    return
  }
  const end = start + review.original.length
  const nodes = document.createTreeWalker(target, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let offset = 0
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    const next = offset + (node.textContent?.length || 0)
    if (offset <= start && start < next) range.setStart(node, start - offset)
    if (end <= next) {
      range.setEnd(node, end - offset)
      break
    }
    offset = next
  }
  target.scrollIntoView({ block: 'center' })
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

export default function Editor({ initial, compact, onBack, onCopy }: Props) {
  const { current: draft, ...save } = useAutosave(initial)
  const shell = useRef<HTMLElement>(null)
  const files = useRef<HTMLInputElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const applyingReview = useRef(false)
  const [reviewing, setReviewing] = useState(true)
  const urls = useRef(new Map<string, Promise<string>>())
  const path = `/study-notes/${initial.id}/suggestions`
  const reviews = useQuery({ queryKey: ['note-suggestions', initial.id], queryFn: () => apiClient.get<Review[]>(path), refetchInterval: 5000 })
  const editor = useCreateBlockNote({
    schema, dictionary: getLocale().startsWith('zh') ? zh : en,
    initialContent: draft.current.blocks.length ? draft.current.blocks : undefined,
    uploadFile: async file => `lg-file:${(await uploadFile(file, { source: 'library_upload' })).id}`,
    resolveFileUrl: async url => {
      if (!url.startsWith('lg-file:')) return url
      const cache = urls.current
      if (!cache.has(url)) cache.set(url, downloadFile(url.slice(8)).then(blob => URL.createObjectURL(blob)))
      return cache.get(url)!
    },
  })
  useEffect(() => {
    const cache = urls.current
    return () => {
      for (const url of cache.values()) void url.then(value => URL.revokeObjectURL(value), () => {})
      cache.clear()
    }
  }, [])
  const insertBoard = () => insertOrUpdateBlockForSlashMenu(editor, { type: 'drawing' })
  async function attach(file: File) {
    const anchor = editor.getTextCursorPosition().block
    setBusy(true)
    try {
      const record = await uploadFile(file, { source: 'library_upload' })
      const kind = file.type.split('/')[0]
      const type = kind === 'image' || kind === 'video' || kind === 'audio' ? kind : 'file'
      editor.insertBlocks([{ type, props: { name: record.original_name, url: `lg-file:${record.id}` } }], anchor, 'after')
    } catch (error) { toast.error(error as Error) } finally { setBusy(false) }
  }
  async function decide(item: Review, accept: boolean) {
    setBusy(true)
    try {
      if (!await save.flush()) return
      const data = await apiClient.post<DocumentData>(`${path}/${item.id}`, { accept, revision: draft.current.revision })
      if (accept) {
        draft.current = data
        applyingReview.current = true
        try { editor.replaceBlocks(editor.document, data.blocks) }
        finally { applyingReview.current = false }
      }
    } catch (error) { toast.error(error as Error) } finally {
      void reviews.refetch()
      setBusy(false)
    }
  }
  const count = reviews.data?.length || 0
  const view = <section className="study-editor" ref={shell} data-compact={compact && !expanded} data-expanded={expanded}
    onKeyDownCapture={event => {
      if (event.key === 'Escape' && expanded) setExpanded(false)
      if (!(event.ctrlKey || event.metaKey) || event.nativeEvent.isComposing) return
      const key = event.key.toLowerCase()
      if (key === 's') { event.preventDefault(); void save.flush() }
      if ((key === 'z' || key === 'y') && (event.target as HTMLElement).closest('.bn-editor')) {
        event.preventDefault()
        event.stopPropagation()
        if (key === 'y' || event.shiftKey) editor.redo()
        else editor.undo()
      }
    }}>
    <header className="study-bar">
      <button title={tx('返回笔记列表', 'Back to notes')} disabled={busy} onClick={async () => { if (await save.flush()) onBack() }}><ArrowLeft /></button>
      {save.status === 'conflict' ? <button disabled={busy} onClick={async () => {
        setBusy(true)
        try {
          await onCopy({ title: draft.current.title.slice(0, 295) + tx(' 副本', ' copy'), blocks: draft.current.blocks })
          save.discard()
        } catch { setBusy(false) }
      }}>{save.label}</button> : <button disabled={save.status !== 'error'} onClick={() => void save.flush()}>{save.label}</button>}
      <span className="flex-1" />
      {count > 0 && <button aria-pressed={reviewing} onClick={() => setReviewing(!reviewing)}>{tx('审阅', 'Review')} {count}</button>}
      <ExportNoteMenu
        noteId={initial.id}
        getTitle={() => draft.current.title}
        disabled={busy}
        beforeExport={() => save.flush()}
      />
      <button title={expanded ? tx('还原', 'Restore') : tx('全屏编辑', 'Expand')} onClick={() => setExpanded(!expanded)}>{expanded ? <Minimize2 /> : <Maximize2 />}</button>
    </header>
    <fieldset className="study-tools" disabled={busy} onMouseDown={event => event.preventDefault()}>
      <button title={tx('撤销', 'Undo')} onClick={() => editor.undo()}><Undo2 /></button>
      <button title={tx('重做', 'Redo')} onClick={() => editor.redo()}><Redo2 /></button>
      <button title={tx('标题', 'Heading')} onClick={() => editor.updateBlock(editor.getTextCursorPosition().block, { type: 'heading', props: { level: 2 } })}><Heading2 /></button>
      <button title={tx('加粗', 'Bold')} onClick={() => editor.toggleStyles({ bold: true })}><Bold /></button>
      <button title={tx('斜体', 'Italic')} onClick={() => editor.toggleStyles({ italic: true })}><Italic /></button>
      <button title={tx('列表', 'List')} onClick={() => editor.updateBlock(editor.getTextCursorPosition().block, { type: 'bulletListItem' })}><List /></button>
      <button title={tx('插入图片、音频、视频或文件', 'Attach media or file')} onClick={() => files.current?.click()}><Paperclip /></button>
      <input type="file" hidden ref={files} onChange={event => {
        const file = event.target.files?.[0]
        if (file) void attach(file)
        event.target.value = ''
      }} />
      <button title={tx('插入画板', 'Insert drawing')} onClick={insertBoard}><PencilRuler /></button>
    </fieldset>
    {reviews.isError && <button onClick={() => void reviews.refetch()}>{tx('审阅加载失败，重试', 'Retry loading suggestions')}</button>}
    {reviewing && !!count && <aside className="study-reviews">{reviews.data?.map(item => <article key={item.id}>
      <p>{item.comment}</p>
      <button title={tx('定位原文', 'Locate text')} onClick={() => locate(shell.current!, item)}><mark>{item.original}</mark></button>
      {item.replacement !== null && <ins>{item.replacement || tx('删除', 'Delete')}</ins>}
      <div><button disabled={busy} onClick={() => void decide(item, true)}><Check />{tx('接受', 'Accept')}</button>
        <button disabled={busy} onClick={() => void decide(item, false)}><X />{tx('拒绝', 'Reject')}</button></div>
    </article>)}</aside>}
    <div className="study-page" inert={busy}>
      <input className="study-title" maxLength={300} placeholder={tx('无标题笔记', 'Untitled')} defaultValue={draft.current.title}
        onChange={event => save.change({ title: event.target.value })} onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) { editor.setTextCursorPosition(editor.document[0], 'start'); editor.focus() }
        }} />
      <BlockNoteView theme={document.documentElement.classList.contains('dark') ? 'dark' : 'light'} editor={editor} slashMenu={false}
        onChange={() => { if (!applyingReview.current) save.change({ blocks: editor.document }) }}>
        <SuggestionMenuController triggerCharacter="/" getItems={async query => filterSuggestionItems([
          ...getDefaultReactSlashMenuItems(editor),
          { title: tx('画板', 'Drawing'), aliases: ['手写', 'draw', 'huaban'], group: tx('媒体', 'Media'), icon: <PencilRuler size={18} />, onItemClick: insertBoard },
        ], query)} />
      </BlockNoteView>
    </div>
  </section>
  return expanded ? createPortal(view, document.body) : view
}
