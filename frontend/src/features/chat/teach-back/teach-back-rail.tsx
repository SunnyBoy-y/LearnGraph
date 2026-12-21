import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowRight,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  FileText,
  Lightbulb,
  Paperclip,
  Presentation,
  RefreshCw,
  RotateCcw,
  Shuffle,
  X,
} from 'lucide-react'
import { getFile, listFiles, parseFile, pollParseJob, uploadFile } from '@/api/files'
import { tx } from '@/lib/i18n'
import { fileExtension, LOCAL_TEXT_EXTENSIONS } from '@/lib/chat-attachment-policy'
import { workspaceQueryKey } from '@/lib/query-keys'
import type { FileRecord } from '@/types/files'
import type { Session } from '@/types/sessions'
import { useComposerField } from '../composer-session-state'
import { RailConversationComposer, RailConversationMessage } from '../rail-conversation'
import { useRailConversationModel } from '../use-rail-conversation-model'
import { Annotations, Evaluation } from './teach-back-evaluation'
import { TeachBackTopics } from './teach-back-topics'
import { Process, TopicSwitch } from './teach-back-process'
import { References } from './teach-back-material'
import { metadata, useTeachBack, type Operation } from './use-teach-back'
import './teach-back.css'

export function requestsTeachBack(text: string) {
  return /(?:^|[。！!，,；;\n]\s*)(?:那|现在|这次|接下来|请|让|就|我想|帮我打开|开启)*(?:换我来(?:讲|教你)|我来教你|让我给你讲)(?:吧|啦|了|一遍|一下|讲)?(?:$|[，,。！!：:\s])/u.test(
    text.trim(),
  )
}

type Props = { workspaceId: string; session: Session; visible?: boolean; onRunning?: (value: boolean) => void }

export function TeachBackRail({ workspaceId, session, visible = true, onRunning }: Props) {
  const model = useRailConversationModel(workspaceId, session.id, session.id, session.model_snapshot)
  const { agent_mode: _agent, ...prefs } = model.requestPreferences
  const { query, pending, perform, failure, steps, reply } = useTeachBack(
    workspaceId,
    session.id,
    prefs,
    onRunning,
  )
  const state = query.data?.state
  const planMessage = query.data?.messages.findLast((m) => metadata(m)?.event === 'plan')
  const plan = planMessage && metadata(planMessage)
  const topics = state?.topics ?? []
  const index = topics.findIndex((t) => t.id === state?.active_topic_id)
  const topic = topics[index]
  const [managing, setManaging] = useState(false)
  const planning = managing || !topic || state?.phase === 'planning'
  const [draft, setDraft] = useComposerField(
    `${workspaceId}:${session.id}:teach:${planning ? 'plan' : topic.attempt_id}`,
    'text',
    '',
  )
  const [files, setFiles] = useState<FileRecord[]>([])
  const [search, setSearch] = useState('')
  const [picker, setPicker] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState('')
  const [animate, setAnimate] = useState('')
  const [optimistic, setOptimistic] = useState('')
  const [bubble, setBubble] = useState(false)
  const auto = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const feed = useRef<HTMLDivElement>(null)
  const offsets = useRef(new Map<string, number>())
  const previousView = useRef<string>('')
  const touch = useRef<{ x: number; y: number } | null>(null)
  const library = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'teach-materials', search),
    queryFn: () => listFiles({ q: search, limit: 50 }),
    enabled: picker,
  })
  const history = (query.data?.messages ?? []).filter((m) => topic && metadata(m)?.topic_id === topic.id)
  const annotations = history.flatMap((row) => metadata(row)?.report?.annotations ?? [])
  const current = history.filter((m) => metadata(m)?.attempt_id === topic?.attempt_id)
  const last = current.at(-1)
  const report = last && metadata(last)?.report
  const scoring = pending?.kind === 'turn' && pending.action === 'finish'
  const busy = !!pending || uploading || session.status === 'closed'
  const disabled = busy || !model.canSend
  const thisView = planning ? 'planning' : topic.attempt_id!
  const selected = topic?.id
  const ready = !!topic?.suggest && !draft.trim() && !busy && !report && !planning
  const sourceId = state?.source_session_id
  const revealing = !!report && animate === thisView

  useEffect(() => {
    if (
      !visible ||
      !state ||
      state.revision ||
      state.topics.length ||
      auto.current ||
      disabled ||
      (!sourceId && !state.instruction && !state.file_ids.length)
    )
      return
    auto.current = true
    void perform({ kind: 'prepare' })
  }, [state, visible, disabled, sourceId, perform])
  useEffect(() => {
    if (!ready) {
      setBubble(false)
      return
    }
    setBubble(true)
    const id = setTimeout(() => setBubble(false), 4200)
    return () => clearTimeout(id)
  }, [ready, last?.id])
  useEffect(() => {
    if (!revealing) return
    const id = setTimeout(() => setAnimate(''), 1200)
    return () => clearTimeout(id)
  }, [revealing])
  useLayoutEffect(() => {
    const el = feed.current
    if (!el || !visible) return
    el.scrollTop = offsets.current.get(thisView) ?? (planning ? 0 : el.scrollHeight)
    return () => {
      offsets.current.set(thisView, el.scrollTop)
    }
  }, [thisView, visible, planning])
  useLayoutEffect(() => {
    if (
      feed.current &&
      (!planning || pending) &&
      (previousView.current === thisView || !offsets.current.has(thisView))
    ) {
      feed.current.scrollTop = feed.current.scrollHeight
    }
    previousView.current = thisView
  }, [optimistic, pending, last?.id, planning, thisView, steps, reply])

  async function attach(local: File[], saved: FileRecord[] = []) {
    if (busy) return
    setUploading(true)
    setError('')
    try {
      const records = [...saved]
      for (const file of local) records.push(await uploadFile(file, { source: 'chat_attachment' }))
      for (let file of records) {
        if (
          !file.mime_type.startsWith('image/') &&
          !LOCAL_TEXT_EXTENSIONS.has(fileExtension(file.original_name)) &&
          file.parse_status !== 'indexed'
        ) {
          await pollParseJob(await parseFile(file.id))
          file = await getFile(file.id)
        }
        setFiles((prev) => (prev.some((x) => x.id === file.id) ? prev : [...prev, file]))
      }
      setManaging(true)
      setPicker(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setUploading(false)
    }
  }
  async function run(op: Operation, request?: string) {
    if (busy) return false
    if (op.kind === 'turn' && op.action === 'explain') setOptimistic(op.content ?? '')
    if (op.kind === 'turn' && op.action === 'finish') setAnimate(thisView)
    const ok = await perform(op, request)
    setOptimistic('')
    if (ok) {
      if (op.kind === 'turn') {
        setManaging(false)
        if (op.action === 'explain') setDraft('')
      }
      if (op.kind === 'prepare' && !op.refresh) {
        setDraft('')
        setFiles([])
        setManaging(false)
      }
    } else setAnimate('')
    return ok
  }
  function select(id: string) {
    if (!disabled && id) void run({ kind: 'turn', action: 'start', topic_id: id })
  }
  const step = (n: number) => select(topics[index + n]?.id)
  const turn = (action: 'finish' | 'retry' | 'rephrase' | 'hint') =>
    void run({ kind: 'turn', action, topic_id: topic.id })
  if (!state)
    return (
      <div className="tb-loading">
        {query.isError ? (
          <button onClick={() => void query.refetch()}>{tx('重新读取讲解', 'Reload')}</button>
        ) : (
          tx('读取讲解记录…', 'Loading session…')
        )}
      </div>
    )

  return (
    <section
      className="tb-rail right-rail-panel right-rail-conversation"
      aria-label={tx('换我来讲', 'Teach back')}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault()
      }}
      onDrop={(e) => {
        if (e.dataTransfer.files.length) {
          e.preventDefault()
          e.stopPropagation()
          void attach([...e.dataTransfer.files])
        }
      }}
    >
      <header className="tb-head">
        <Presentation />
        <strong>{tx('换我来讲', 'Teach back')}</strong>
        {sourceId && (
          <a className="tb-source" href={`/w/${workspaceId}/chat/${sourceId}`} target="_blank" rel="noreferrer">
            {tx('主会话', 'Source chat')}
          </a>
        )}
        {topic && planning && (
          <button className="tb-tool" disabled={busy} onClick={() => select(topic.id)}>
            <ChevronLeft />
            {tx('继续讲解', 'Resume')}
          </button>
        )}
        {(sourceId || state.file_ids.length > 0) && (
          <button
            className="tb-tool"
            title={tx('更新知识点', 'Update topics')}
            disabled={disabled}
            onClick={() => {
              setManaging(true)
              void run({ kind: 'prepare', refresh: true })
            }}
          >
            <RefreshCw />
          </button>
        )}
      </header>
      {!planning && (
        <nav className="tb-nav">
          <button
            className="tb-tool"
            disabled={disabled || index === 0}
            title={tx('上一个知识点', 'Previous topic')}
            onClick={() => step(-1)}
          >
            <ChevronLeft />
          </button>
          <TopicSwitch
            topics={topics}
            index={index}
            select={select}
            manage={() => setManaging(true)}
            disabled={busy}
          />
          <div className="tb-progress" aria-hidden>
            {topics.map((t) => (
              <i key={t.id} data-status={t.status} />
            ))}
          </div>
          <button
            className="tb-tool"
            disabled={disabled || index === topics.length - 1}
            title={tx('下一个知识点', 'Next topic')}
            onClick={() => step(1)}
          >
            <ChevronRight />
          </button>
        </nav>
      )}
      <div
        className="tb-feed"
        ref={feed}
        onTouchStart={(e) => {
          const t = e.touches[0]
          touch.current = { x: t.clientX, y: t.clientY }
        }}
        onTouchEnd={(e) => {
          if (planning || !touch.current) return
          const t = e.changedTouches[0],
            dx = t.clientX - touch.current.x,
            dy = t.clientY - touch.current.y
          if (Math.abs(dx) > 64 && Math.abs(dx) > Math.abs(dy) * 1.8) step(dx < 0 ? 1 : -1)
          touch.current = null
        }}
      >
        {planning ? (
          <>
            {!topics.length && !pending && !state.summary && (
              <div className="tb-empty">
                <Presentation />
                <h3>{tx('今天想教我什么？', 'What will you teach me?')}</h3>
                <button className="tb-tool" disabled={busy} onClick={() => input.current?.click()}>
                  <Paperclip />
                  {tx('添加学习资料', 'Add materials')}
                </button>
              </div>
            )}
            {state.summary && (
              <>
                <Process steps={plan?.process} duration={plan?.duration} />
                <p className="tb-summary">{state.summary}</p>
              </>
            )}
            {state.files?.map((f) => (
              <a
                key={f.id}
                className="tb-source"
                href={`/w/${workspaceId}/documents/${f.id}`}
                target="_blank"
                rel="noreferrer"
              >
                <FileText />
                {f.name}
                {state.pages && ` · ${state.pages.join('–')}`}
              </a>
            ))}
            <TeachBackTopics
              key={state.revision}
              busy={busy}
              perform={perform}
              onSelect={select}
              topics={topics}
              undo={!!state.undo}
            />
            {!!topics.length && (
              <button className="tb-primary" disabled={disabled} onClick={() => select(selected ?? topics[0].id)}>
                {selected ? tx('继续讲解', 'Resume') : tx('开始讲解', 'Start')}
                <ArrowRight />
              </button>
            )}
          </>
        ) : (
          history.map((m, i) => {
            const meta = metadata(m)!
            const marks = annotations.filter((a) => a.message_id === m.id)
            return (
              <div key={m.id} className={animate === meta.attempt_id ? 'tb-animated' : ''}>
                {i > 0 && meta.attempt_id !== metadata(history[i - 1])?.attempt_id && <hr />}
                <Process steps={meta.process} duration={meta.duration} />
                {meta.report ? (
                  <Evaluation report={meta.report} text={m.content} animate={animate === meta.attempt_id} />
                ) : m.role === 'assistant' ? (
                  m.content
                    .split(/\n\s*\n/)
                    .map((part, n) => (
                      <RailConversationMessage
                        key={n}
                        message={{ ...m, content: part, parts: [{ ...m.parts[0], content: part }] }}
                      />
                    ))
                ) : (
                  <RailConversationMessage
                    message={m}
                    userContent={marks.length ? <Annotations text={m.content} marks={marks} /> : undefined}
                  />
                )}
                <References
                  diagram={meta.diagram}
                  citations={meta.citations}
                  sessionId={session.id}
                  workspaceId={workspaceId}
                  messageId={m.id}
                />
              </div>
            )
          })
        )}
        {optimistic && <p className="tb-optimistic">{optimistic}</p>}
        {busy && session.status !== 'closed' && (
          <div className="tb-live" role="status">
            <Process
              live
              steps={
                steps.length
                  ? steps
                  : [
                      {
                        kind: 'step',
                        text: uploading ? tx('读取资料', 'Reading files') : tx('发送请求', 'Sending request'),
                      },
                    ]
              }
            />
            {reply && <p className="tb-typing">{reply}</p>}
          </div>
        )}
      </div>
      {(failure || error) && (
        <div className="tb-error" role="alert">
          {error || failure?.message}
          {failure?.revision === state.revision && (
            <button className="tb-tool" disabled={busy} onClick={() => void run(failure.op, failure.request)}>
              <RotateCcw />
              {tx('重试', 'Retry')}
            </button>
          )}
          {error && (
            <button className="tb-tool" title={tx('关闭', 'Close')} onClick={() => setError('')}>
              <X />
            </button>
          )}
        </div>
      )}
      {session.status === 'closed' ? (
        <small>{tx('讲解已关闭', 'Closed')}</small>
      ) : !planning && report ? (
        <div className={`tb-row tb-actions ${revealing ? 'tb-reveal' : ''}`}>
          <button className="tb-tool" disabled={disabled} onClick={() => turn('retry')}>
            <RotateCcw />
            {tx('重新讲一次', 'Retry')}
          </button>
          <button className="tb-tool" disabled={disabled} onClick={() => turn('rephrase')}>
            <Shuffle />
            {tx('换个问法', 'Rephrase')}
          </button>
          <button
            className="tb-tool"
            disabled={disabled}
            onClick={() => (index + 1 < topics.length ? step(1) : setManaging(true))}
          >
            {index + 1 < topics.length ? tx('下一个知识点', 'Next topic') : tx('全部知识点', 'All topics')}
            <ArrowRight />
          </button>
        </div>
      ) : (
        !scoring && (
          <>
            {!planning && (
              <div className={`tb-row tb-actions ${ready ? 'tb-with-invitation' : ''}`}>
                <button
                  className="tb-tool"
                  disabled={disabled || topic.hint_level >= 3}
                  onClick={() => turn('hint')}
                >
                  <Lightbulb />
                  {tx('给点提示', 'Hint')} {topic.hint_level}/3
                </button>
                <button
                  className="tb-tool"
                  title={tx('重新回答', 'Restart')}
                  disabled={disabled}
                  onClick={() => turn('retry')}
                >
                  <RotateCcw />
                </button>
                <div className="tb-finish-wrap">
                  {bubble && (
                    <span role="status" className="tb-bubble">
                      {tx('想听听我的评价吗？', 'Ready for my feedback?')}
                    </span>
                  )}
                  <button
                    className={`tb-tool tb-finish ${ready ? 'tb-ready' : ''}`}
                    disabled={disabled || !topic.answers || !!draft.trim()}
                    onClick={() => turn('finish')}
                  >
                    {tx('我讲完了', 'I’m done')}
                  </button>
                </div>
              </div>
            )}
            {picker && (
              <div className="tb-picker">
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={tx('搜索资料', 'Search files')}
                />
                {library.isLoading ? (
                  <small>{tx('读取资料…', 'Reading files…')}</small>
                ) : library.data?.length ? (
                  library.data.map((f) => (
                    <button key={f.id} className="tb-tool" disabled={busy} onClick={() => void attach([], [f])}>
                      <FileText />
                      {f.original_name}
                    </button>
                  ))
                ) : (
                  <small>{tx('没有可选资料', 'No files')}</small>
                )}
              </div>
            )}
            <input
              hidden
              type="file"
              multiple
              ref={input}
              onChange={(e) => {
                void attach(Array.from(e.target.files ?? []))
                e.target.value = ''
              }}
            />
            <RailConversationComposer
              workspaceId={workspaceId}
              value={draft}
              onChange={setDraft}
              busy={false}
              disabled={disabled}
              label={tx('换我来讲输入', 'Teach-back input')}
              placeholder={
                planning
                  ? topics.length
                    ? tx('想调整哪些知识点？', 'Change the topics…')
                    : tx('我今天学习了…', 'Today I learned…')
                  : tx('讲给我听…', 'Tell me…')
              }
              sendLabel={tx('发送讲解', 'Send')}
              maxLength={planning ? 12000 : 30000}
              controls={model.control}
              hasAttachments={files.length > 0}
              onPaste={(e) => {
                if (e.clipboardData.files.length) {
                  e.preventDefault()
                  void attach([...e.clipboardData.files])
                }
              }}
              startControls={
                <>
                  <button
                    type="button"
                    className="tb-tool"
                    title={tx('上传资料', 'Upload')}
                    disabled={busy}
                    onClick={() => input.current?.click()}
                  >
                    <Paperclip />
                  </button>
                  <button
                    type="button"
                    className="tb-tool"
                    title={tx('资料库', 'Library')}
                    disabled={busy}
                    onClick={() => setPicker((v) => !v)}
                  >
                    <BookOpen />
                  </button>
                </>
              }
              onSubmit={(override) =>
                run(
                  planning
                    ? { kind: 'prepare', content: override ?? draft, file_ids: files.map((f) => f.id) }
                    : { kind: 'turn', action: 'explain', topic_id: topic.id, content: override ?? draft },
                )
              }
            >
              {files.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className="tb-tool"
                  onClick={() => setFiles((prev) => prev.filter((x) => x !== f))}
                >
                  {f.original_name}
                  <X />
                </button>
              ))}
            </RailConversationComposer>
          </>
        )
      )}
    </section>
  )
}
