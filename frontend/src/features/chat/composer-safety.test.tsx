import '@/test/inactive-acp'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Route, Routes, useNavigate } from 'react-router-dom'
import { apiClient } from '@/api/client'
import type { QueuedTurnRecord } from '@/api/queued-turns'
import { TooltipProvider } from '@/components/ui/tooltip'
import { abortSessionStream, getSessionStream } from '@/lib/session-streams'
import { setSessionComposerPrefs } from '@/lib/session-composer-prefs'
import { deferred } from '@/test/async'
import { renderWithProviders } from '@/test/render'
import type { Message, Session } from '@/types/sessions'
import { ChatCanvasPage } from './chat-pages'
import { readComposerField } from './composer-session-state'

vi.mock('@/features/auth/auth-context-value', () => ({ useAuth: () => ({ workspaceId: 'test-workspace', username: 'tester', effectivePermissions: [] }) }))
beforeEach(() => {
  vi.spyOn(apiClient, 'getConditional').mockImplementation((async (path: string, _etag?: string | null, options?: Parameters<typeof apiClient.getConditional>[2]) => ({
    notModified: false, etag: null, data: await apiClient.get(path, options),
  })) as typeof apiClient.getConditional)
})
const dispose: Array<() => void> = []
afterEach(() => { dispose.splice(0).forEach(cleanup => cleanup()) })
function setup(media?: { name: string; type: string; supportsAudio: boolean }, serverQueue = false) {
  const prefix = crypto.randomUUID()
  const a = `${prefix}-A`, b = `${prefix}-B`
  const gates = new Map<string, ReturnType<typeof deferred<void>>>()
  const snapshots = new Map<string, Message>()
  const queuedTurns = new Map<string, QueuedTurnRecord>()
  const records = [a, b].map(id => ({ id, workspace_id: 'test-workspace', title: id, status: 'active', memory_enabled: true, model_snapshot: {}, context_capsule: {} } as Session))
  for (const id of [a, b]) setSessionComposerPrefs(id, { responseMode: 'fast', thinkingMode: 'off', providerId: 'provider-1', modelId: 'model-1' })
  vi.spyOn(apiClient, 'get').mockImplementation(async path => {
    if (path === '/sessions') return records
    if (path === '/settings') return []
    if (serverQueue && path.endsWith('/queued-turns')) return { items: [...queuedTurns.values()].filter(item => path.includes(item.session_id)) }
    if (path === '/providers') return [{ id: 'provider-1', provider_type: 'openai_compatible_chat', display_name: '测试模型', enabled: true, remote_capability: true, capabilities: { default_model: 'model-1' } }]
    if (path === '/providers/provider-1/models') return { provider_id: 'provider-1', status: 'ok', models: [{ id: 'model-1', roles: ['llm'], enabled: true, remote: true, streaming: true, capabilities: { supports_audio_input: media?.supportsAudio } }] }
    if (media && path.startsWith('/files/lookup?')) return { id: 'media-id', original_name: media.name, mime_type: media.type, parse_status: 'indexed' }
    const message = Array.from(snapshots.values()).find(item => path.endsWith(`/messages/${item.id}`))
    if (message) return message
    if (path.endsWith('/messages')) return { items: [], total_count: 0, has_more_before: false }
    return []
  })
  const post = vi.spyOn(apiClient, 'post').mockImplementation(async (path, body) => {
    if (serverQueue && path.endsWith('/queued-turns')) {
      const request = body as { content: string; client_request_id: string; payload: Record<string, unknown> }
      const record: QueuedTurnRecord = { id: crypto.randomUUID(), workspace_id: 'test-workspace', session_id: path.split('/')[2],
        created_by: 'tester', client_request_id: request.client_request_id, position: queuedTurns.size, status: 'queued',
        content: request.content, payload: request.payload, dispatched_message_id: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }
      queuedTurns.set(record.id, record)
      return record
    }
    if (path.endsWith('/cancel')) throw new Error('取消接口离线')
    if (path === `/sessions/${a}/goal`) return {
      id: 'goal-a', objective: '整理研究资料', status: 'queued', rounds_used: 0, max_rounds: 8,
      summary: '', last_message_id: null, updated_at: new Date().toISOString(),
    }
    return records[0]
  })
  const send = vi.spyOn(apiClient, 'postSse').mockImplementation((path, _body, options) => (async function* () {
    const id = path.split('/')[2]
    const gate = deferred<void>(); gates.set(id, gate)
    const answerId = `answer-${id}`
    snapshots.set(answerId, { id: answerId, session_id: id, role: 'assistant', status: 'streaming', version: 1, content: '保留的输出', parts: [], provider_trace: {} } as unknown as Message)
    yield { event: 'message.accepted', rawData: '', data: { type: 'message.accepted', message_id: answerId, payload: { user_message_id: `user-${id}` } } }
    await Promise.race([gate.promise, new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))])
    if (options?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    snapshots.set(answerId, { ...snapshots.get(answerId)!, status: 'completed' })
    yield { event: 'message.completed', rawData: '', data: { type: 'message.completed', message_id: answerId } }
  })())
  function Page() {
    const navigate = useNavigate()
    return <><button onClick={() => navigate(`/w/test-workspace/chat/${a}`)}>会话A</button><button onClick={() => navigate(`/w/test-workspace/chat/${b}`)}>会话B</button><button onClick={() => navigate('/w/test-workspace/chat/new?project=safety-project')}>新草稿</button><ChatCanvasPage /></>
  }
  const view = renderWithProviders(<TooltipProvider><Routes><Route path="/w/:workspaceId/chat/:sessionId" element={<Page />} /></Routes></TooltipProvider>, { initialEntries: [`/w/test-workspace/chat/${a}`] })
  dispose.push(() => { for (const id of [a,b]) { gates.get(id)?.resolve(); abortSessionStream(id) } })
  const input = () => screen.getByRole('combobox', { name: '输入消息' }) as HTMLTextAreaElement
  const submit = async (text: string) => { fireEvent.change(input(), { target: { value: text } }); fireEvent.submit(input().closest('form')!) }
  return { ...view, a, b, input, submit, send, post, gates, snapshots, queuedTurns }
}

describe('real chat composer safety', () => {
  it.each([
    { name: 'sample.mp3', type: 'audio/mpeg', supportsAudio: true },
    { name: 'sample.mp4', type: 'video/mp4', supportsAudio: false },
  ])('sends $name to the model attachment path without requiring a transcription provider', async (media) => {
    const view = setup(media)
    vi.spyOn(apiClient, 'upload').mockResolvedValue({ id: 'media-id', original_name: media.name, mime_type: media.type })
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    const file = new File(['mock bytes'], media.name, { type: media.type })
    fireEvent.change(screen.getByLabelText('Upload files'), { target: { files: [file] } })
    await view.submit('请理解附件')
    await waitFor(() => expect(view.send).toHaveBeenCalledWith(expect.any(String),
      expect.objectContaining({ file_ids: ['media-id'], agent_mode: false }), expect.anything()))
    expect([...vi.mocked(apiClient.get).mock.calls, ...view.post.mock.calls].some(([url]) => url.includes('transcription'))).toBe(false)
  })

  it('keeps an unsupported audio clip in the draft when there is no ASR route', async () => {
    const view = setup()
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    fireEvent.change(screen.getByLabelText('Upload files'), { target: { files: [new File(['test'], 'sample.mp3', { type: 'audio/mpeg' })] } })
    await view.submit('请理解附件')
    await waitFor(() => expect(document.querySelector('.composer-feedback')).toHaveTextContent('配置文件转写服务'))
    expect(view.send).not.toHaveBeenCalled()
    expect(view.input()).toHaveValue('请理解附件')
  })

  it('submits rapid repeated Enter once and exposes stop after the message is sent', async () => {
    const view = setup()
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    fireEvent.change(view.input(), { target: { value: '只发送一次' } })
    for (let i = 0; i < 8; i++) fireEvent.keyDown(view.input(), { key: 'Enter' })
    const sending = document.querySelector('.chat-composer__submit')!
    expect(sending).toBeDisabled()
    expect(sending).toHaveAttribute('aria-busy', 'true')
    expect(sending.querySelector('[data-slot="spinner"]')).not.toBeNull()
    await waitFor(() => expect(getSessionStream(view.a)?.messageId).toBeTruthy())
    const stop = await screen.findByRole('button', { name: '中断回答' })
    await waitFor(() => expect(stop).toBeEnabled())
    expect(stop.querySelector('svg.lucide-square')).not.toBeNull()
    expect(view.send).toHaveBeenCalledTimes(1)
    expect(view.input()).toHaveValue('')
    expect(screen.queryByRole('region', { name: '待发送队列' })).toBeNull()
  })
  it('starts /goal in the current session without sending an ordinary chat message', async () => {
    const view = setup()
    await screen.findByText('极速')
    await view.submit('/goal --rounds 8 整理研究资料')
    const goalBar = await screen.findByRole('region', { name: '长程任务' })
    expect(goalBar).toHaveTextContent('排队中的目标')
    expect(goalBar.parentElement).toHaveClass('chat-composer-anchor')
    const composer = goalBar.parentElement?.querySelector('.chat-composer')
    expect(composer?.parentElement).toBe(goalBar.parentElement)
    expect(goalBar.compareDocumentPosition(composer!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(view.post).toHaveBeenCalledWith(`/sessions/${view.a}/goal`, expect.objectContaining({
      objective: '整理研究资料', provider_id: 'provider-1', model_id: 'model-1',
    }))
    expect(view.post.mock.calls.find(([path]) => path.endsWith('/goal'))?.[1]).not.toHaveProperty('max_rounds')
    expect(view.send).not.toHaveBeenCalled()
    expect(view.input()).toHaveValue('')
  })
  it('preserves raw Markdown drafts without preview when switching sessions', async () => {
    const view = setup()
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    fireEvent.change(view.input(), { target: { value: '#### A 的格式化草稿' } })
    expect(view.input()).toHaveValue('#### A 的格式化草稿')
    expect(screen.queryByRole('heading', { level: 4, name: 'A 的格式化草稿' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '会话B' }))
    await waitFor(() => expect(document.querySelector('.chat-canvas-page')).toHaveAttribute('data-session-id', view.b))
    fireEvent.change(view.input(), { target: { value: 'B 独立草稿' } })
    fireEvent.click(screen.getByRole('button', { name: '会话A' }))
    await waitFor(() => expect(document.querySelector('.chat-canvas-page')).toHaveAttribute('data-session-id', view.a))
    await waitFor(() => expect(view.input()).toHaveValue('#### A 的格式化草稿'))
    expect(document.querySelector('[contenteditable="true"]')).toBeNull()
    expect(readComposerField(`test-workspace:${view.b}`, 'text', '')).toBe('B 独立草稿')
  })
  it('keeps unsupported attachment feedback beside the composer and isolates it on session switch', async () => {
    const view = setup()
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    const file = new File(['legacy presentation'], 'legacy.ppt', { type: 'application/vnd.ms-powerpoint' })
    fireEvent.change(screen.getByLabelText('Upload files'), { target: { files: [file] } })
    await view.submit('请解释这个附件')
    await waitFor(() => expect(document.querySelector('.composer-feedback')).toHaveTextContent('legacy.ppt'))
    expect(view.input()).toHaveValue('请解释这个附件')
    expect(view.send).not.toHaveBeenCalled()
    expect(view.input()).toHaveAttribute('aria-describedby')
    fireEvent.click(screen.getByRole('button', { name: '会话B' }))
    await waitFor(() => expect(document.querySelector('.chat-canvas-page')).toHaveAttribute('data-session-id', view.b))
    expect(document.querySelector('.composer-feedback')).toBeNull()
  })
  it('does not dispatch A queued text into B and keeps it when returning to A', async () => {
    const view = setup()
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    await view.submit('A 正在执行')
    await waitFor(() => expect(getSessionStream(view.a)?.messageId).toBe(`answer-${view.a}`))
    await view.submit('只属于 A 的排队消息')
    await screen.findByRole('region', { name: '待发送队列' })
    fireEvent.click(screen.getByRole('button', { name: '会话B' }))
    await waitFor(() => expect(document.querySelector('.chat-canvas-page')).toHaveAttribute('data-session-id', view.b))
    expect(screen.queryByRole('region', { name: '待发送队列' })).toBeNull()
    expect(view.send).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '会话A' }))
    expect(await screen.findByRole('region', { name: '待发送队列' })).toHaveTextContent('只属于 A 的排队消息')
    expect(view.send).toHaveBeenCalledTimes(1)
  })
  it('preserves a fresh draft and direct File on an immediate A/B switch', async () => {
    const view = setup()
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    const file = new File(['draft bytes'], 'draft.txt', { type: 'text/plain' })
    fireEvent.change(view.input(), { target: { value: '来不及等待去抖的草稿' } })
    fireEvent.change(screen.getByLabelText('Upload files'), { target: { files: [file] } })
    fireEvent.click(screen.getByRole('button', { name: '会话B' }))
    fireEvent.change(view.input(), { target: { value: 'B 独立草稿' } })
    fireEvent.click(screen.getByRole('button', { name: '会话A' }))
    await waitFor(() => expect(view.input()).toHaveValue('来不及等待去抖的草稿'))
    expect(readComposerField<Array<{ localFile: File }>>(`test-workspace:${view.a}`, 'files', [])[0].localFile).toBe(file)
    expect(screen.getByRole('button', { name: '预览附件 draft.txt' })).toBeInTheDocument()
  })
  it('edits a queued item in place without replacing another composer draft or dropping its File', async () => {
    const view = setup()
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    await view.submit('执行中')
    await waitFor(() => expect(getSessionStream(view.a)?.messageId).toBeTruthy())
    const file = new File(['queue bytes'], 'queued.txt', { type: 'text/plain' })
    fireEvent.change(screen.getByLabelText('Upload files'), { target: { files: [file] } })
    await view.submit('旧队列消息')
    const queue = await screen.findByRole('region', { name: '待发送队列' })
    fireEvent.change(view.input(), { target: { value: '当前正在写的新草稿' } })
    const draftFile = new File(['draft bytes'], 'parked.txt', { type: 'text/plain' })
    fireEvent.change(screen.getByLabelText('Upload files'), { target: { files: [draftFile] } })
    const originalInput = view.input()
    fireEvent.click(within(queue).getByRole('button', { name: '重新编辑' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(view.input()).toBe(originalInput)
    expect(view.input()).toHaveValue('旧队列消息')
    expect(view.input().closest('form')).toHaveAttribute('data-queue-editing', 'true')
    expect(document.querySelector('.chat-queue-edit')).toBeNull()
    const editSubmit = screen.getByRole('button', { name: '保存修改' })
    expect(editSubmit.querySelector('svg.lucide-arrow-up')).not.toBeNull()
    expect(editSubmit.querySelector('svg.lucide-check')).toBeNull()
    expect(screen.queryByRole('button', { name: '预览附件 parked.txt' })).toBeNull()
    fireEvent.change(view.input(), { target: { value: '修改后的队列消息' } })
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(view.input()).toHaveValue('当前正在写的新草稿'))
    expect(queue).toHaveTextContent('修改后的队列消息')
    expect(readComposerField<Array<{ files: Array<{ localFile: File }> }>>(`test-workspace:${view.a}`, 'queue', [])[0].files[0].localFile).toBe(file)
    expect(readComposerField<Array<{ localFile: File }>>(`test-workspace:${view.a}`, 'files', [])[0].localFile).toBe(draftFile)
    expect(screen.getByRole('button', { name: '预览附件 parked.txt' })).toBeInTheDocument()
    expect(view.send).toHaveBeenCalledTimes(1)
  })
  it.each(['button', 'Escape'])('cancels inline queue edits with %s and restores the parked draft', async method => {
    const view = setup(undefined, true)
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    await view.submit('执行中')
    await waitFor(() => expect(getSessionStream(view.a)?.messageId).toBeTruthy())
    await view.submit('原排队文字')
    const queue = await screen.findByRole('region', { name: '待发送队列' })
    await waitFor(() => expect(within(queue).getByRole('button', { name: '重新编辑' })).toBeEnabled())
    fireEvent.change(view.input(), { target: { value: '未发送的新草稿' } })
    fireEvent.click(within(queue).getByRole('button', { name: '重新编辑' }))
    fireEvent.change(view.input(), { target: { value: '放弃这些修改' } })
    if (method === 'Escape') fireEvent.keyDown(view.input(), { key: 'Escape' })
    else fireEvent.click(screen.getByRole('button', { name: '取消编辑' }))
    expect(view.input()).toHaveValue('未发送的新草稿')
    expect(queue).toHaveTextContent('原排队文字')
    expect(queue).not.toHaveTextContent('放弃这些修改')
    expect(getSessionStream(view.a)?.controller.signal.aborted).toBe(false)
  })
  it('keeps queue edits scoped across A/B switches and saves with Enter without sending a new turn', async () => {
    const view = setup(undefined, true)
    const patch = vi.spyOn(apiClient, 'patch').mockImplementation(async (_path, body) => {
      const record = [...view.queuedTurns.values()][0]
      const saved = { ...record, content: (body as { content: string }).content }
      view.queuedTurns.set(saved.id, saved)
      return saved
    })
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    await view.submit('执行中')
    await waitFor(() => expect(getSessionStream(view.a)?.messageId).toBeTruthy())
    await view.submit('A 排队原文')
    const queue = await screen.findByRole('region', { name: '待发送队列' })
    await waitFor(() => expect(within(queue).getByRole('button', { name: '重新编辑' })).toBeEnabled())
    fireEvent.change(view.input(), { target: { value: 'A 的独立草稿' } })
    fireEvent.click(within(queue).getByRole('button', { name: '重新编辑' }))
    fireEvent.change(view.input(), { target: { value: 'A 修改后的队列文字' } })
    fireEvent.click(screen.getByRole('button', { name: '会话B' }))
    expect(view.input().closest('form')).not.toHaveAttribute('data-queue-editing')
    fireEvent.change(view.input(), { target: { value: 'B 的独立草稿' } })
    fireEvent.click(screen.getByRole('button', { name: '会话A' }))
    await waitFor(() => expect(view.input()).toHaveValue('A 修改后的队列文字'))
    fireEvent.keyDown(view.input(), { key: 'Enter' })
    await waitFor(() => expect(view.input()).toHaveValue('A 的独立草稿'))
    expect(patch).toHaveBeenCalledExactlyOnceWith(`/sessions/${view.a}/queued-turns/${[...view.queuedTurns.keys()][0]}`, { content: 'A 修改后的队列文字' })
    expect(screen.getByRole('region', { name: '待发送队列' })).toHaveTextContent('A 修改后的队列文字')
    expect(readComposerField(`test-workspace:${view.b}`, 'text', '')).toBe('B 的独立草稿')
    expect(view.send).toHaveBeenCalledTimes(1)
  })
  it('retains failed edits, prevents duplicate saves, and leaves another session draft intact when a save completes', async () => {
    const view = setup(undefined, true)
    const gate = deferred<QueuedTurnRecord>()
    const patch = vi.spyOn(apiClient, 'patch').mockRejectedValueOnce(new Error('offline')).mockImplementation(() => gate.promise)
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    await view.submit('执行中')
    await waitFor(() => expect(getSessionStream(view.a)?.messageId).toBeTruthy())
    await view.submit('服务器队列原文')
    const queue = await screen.findByRole('region', { name: '待发送队列' })
    await waitFor(() => expect(within(queue).getByRole('button', { name: '重新编辑' })).toBeEnabled())
    fireEvent.change(view.input(), { target: { value: 'A 原草稿' } })
    fireEvent.click(within(queue).getByRole('button', { name: '重新编辑' }))
    fireEvent.change(view.input(), { target: { value: '重试保存的文字' } })
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    expect(view.input()).toHaveValue('重试保存的文字')
    expect(readComposerField(`test-workspace:${view.a}`, 'text', '')).toBe('A 原草稿')
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2))
    fireEvent.submit(view.input().closest('form')!)
    expect(patch).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: '会话B' }))
    fireEvent.change(view.input(), { target: { value: '保存期间的 B 草稿' } })
    const saved = { ...[...view.queuedTurns.values()][0], content: '重试保存的文字' }
    view.queuedTurns.set(saved.id, saved)
    gate.resolve(saved)
    await waitFor(() => expect(readComposerField(`test-workspace:${view.a}`, 'queueEdit', { itemId: '', text: '' }).itemId).toBe(''))
    expect(view.input()).toHaveValue('保存期间的 B 草稿')
    fireEvent.click(screen.getByRole('button', { name: '会话A' }))
    await waitFor(() => expect(view.input()).toHaveValue('A 原草稿'))
    expect(view.send).toHaveBeenCalledTimes(1)
  })
  it('pauses automatic queue dispatch while editing and replays only the saved text after generation ends', async () => {
    const view = setup({ name: 'queued.txt', type: 'text/plain', supportsAudio: false })
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    await view.submit('先完成这个回答')
    await waitFor(() => expect(getSessionStream(view.a)?.messageId).toBeTruthy())
    fireEvent.change(screen.getByLabelText('Upload files'), { target: { files: [new File(['queue'], 'queued.txt', { type: 'text/plain' })] } })
    await view.submit('等待编辑的旧文字')
    const queue = await screen.findByRole('region', { name: '待发送队列' })
    fireEvent.change(view.input(), { target: { value: '保留的新草稿' } })
    fireEvent.click(within(queue).getByRole('button', { name: '重新编辑' }))
    fireEvent.change(view.input(), { target: { value: '保存后实际发送的文字' } })
    view.gates.get(view.a)!.resolve()
    await waitFor(() => expect(getSessionStream(view.a)).toBeUndefined())
    expect(view.send).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('region', { name: '待发送队列' })).toHaveTextContent('等待编辑的旧文字')
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(view.send).toHaveBeenCalledTimes(2))
    expect(view.send.mock.calls[1][1]).toEqual(expect.objectContaining({ content: '保存后实际发送的文字', file_ids: ['media-id'] }))
    expect(view.input()).toHaveValue('保留的新草稿')
  })
  it('keeps the stream alive and blocks sending when cancellation fails', async () => {
    const view = setup()
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    await view.submit('执行中')
    await waitFor(() => expect(getSessionStream(view.a)?.messageId).toBeTruthy())
    fireEvent.click(await screen.findByRole('button', { name: '中断回答' }))
    await screen.findByText(/停止未确认，任务可能仍在运行/)
    expect(getSessionStream(view.a)?.controller.signal.aborted).toBe(false)
    await view.submit('未确认停止前不得发送')
    expect(view.send).toHaveBeenCalledTimes(1)
    expect(view.input()).toHaveValue('未确认停止前不得发送')
  })
  it('runs draft toolbar callbacks against the newly selected session', async () => {
    const view = setup()
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    fireEvent.paste(view.input(), { clipboardData: { getData: () => 'A'.repeat(10001) } })
    fireEvent.click(screen.getByRole('button', { name: '会话B' }))
    fireEvent.paste(view.input(), { clipboardData: { getData: () => 'B'.repeat(10001) } })
    fireEvent.click(screen.getByRole('button', { name: '移除粘贴的文本', exact: true }))
    expect(readComposerField(`test-workspace:${view.b}`, 'longPaste', null)).toBeNull()
    expect(readComposerField(`test-workspace:${view.a}`, 'longPaste', null)).toBe('A'.repeat(10001))
  })

  it('places long pasted text alongside uploaded attachments and restores the full text at the selection', async () => {
    const view = setup()
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    const text = '好，我建议我们就正式开始。\n'.repeat(800)
    fireEvent.change(view.input(), { target: { value: '前后' } })
    view.input().setSelectionRange(1, 1)
    fireEvent.change(screen.getByLabelText('Upload files'), {
      target: { files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })] },
    })
    fireEvent.paste(view.input(), { clipboardData: { getData: () => text } })
    const row = screen.getByLabelText('待发送附件')
    expect(row.parentElement).toHaveClass('chat-attachment-row')
    expect(within(row).getByRole('button', { name: '预览附件 notes.txt' })).toBeInTheDocument()
    expect(within(row).getByText(/好，我建议我们就正式开始/)).toBeInTheDocument()
    expect(view.input()).toHaveValue('前后')
    expect(view.post.mock.calls.some(([path]) => path.startsWith('/files'))).toBe(false)
    fireEvent.click(within(row).getByRole('button', { name: '在文本框中显示', exact: true }))
    await waitFor(() => expect(view.input()).toHaveValue(`前${text}后`))
    await waitFor(() => expect(view.input()).toHaveFocus())
    expect(screen.queryByRole('button', { name: '移除粘贴的文本' })).toBeNull()
    expect(within(row).getByRole('button', { name: '预览附件 notes.txt' })).toBeInTheDocument()
    expect(readComposerField(`test-workspace:${view.a}`, 'longPaste', null)).toBeNull()
  })

  it('keeps a new project draft when navigating away and back', async () => {
    const view = setup()
    await waitFor(() => expect(view.input()).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: '新草稿' }))
    fireEvent.change(view.input(), { target: { value: '新会话也必须保留' } })
    fireEvent.click(screen.getByRole('button', { name: '会话A' }))
    fireEvent.click(screen.getByRole('button', { name: '新草稿' }))
    await waitFor(() => expect(view.input()).toHaveValue('新会话也必须保留'))
  })
})
