import { useState, type PropsWithChildren } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ACPAgent, ACPSessionBinding, ACPStreamEvent } from '@/api/acp'
import type { Message } from '@/types/sessions'
import { workspaceQueryKey } from '@/lib/query-keys'
import { useACPSession } from './use-acp-session'
import { ACP_DEFAULT_MODEL_ID } from './acp-model-options'

const mocks = vi.hoisted(() => ({
  getBinding: vi.fn(),
  listAgents: vi.fn(),
  attach: vi.fn(),
  detach: vi.fn(),
  stream: vi.fn(),
  cancel: vi.fn(),
  updateConfig: vi.fn(),
  discoverModels: vi.fn(),
}))

vi.mock('@/api/acp', () => ({
  getACPSessionBinding: mocks.getBinding,
  listACPAgents: mocks.listAgents,
  attachACPSession: mocks.attach,
  detachACPSession: mocks.detach,
  streamACPPrompt: mocks.stream,
  cancelACPPrompt: mocks.cancel,
  resolveACPPermission: vi.fn(),
  updateACPSessionConfig: mocks.updateConfig,
  discoverACPAgentModels: mocks.discoverModels,
}))

function bindingFor(sessionId: string): ACPSessionBinding {
  return {
    id: `binding-${sessionId}`,
    workspace_id: 'ws-1',
    chat_session_id: sessionId,
    acp_agent_id: 'agent-1',
    external_session_id: `external-${sessionId}`,
    cwd: 'C:/Projects/LearnGraph',
    current_mode: null,
    current_model: null,
    status: 'active',
    modes_json: {},
    models_json: {},
    config_options_json: [],
    available_commands_json: [],
    usage_json: {},
    created_at: '2026-12-21T00:00:00Z',
    updated_at: '2026-12-21T00:00:00Z',
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

const started: ACPStreamEvent = { type: 'message.started', message_id: 'assistant-1' }
const partialText: ACPStreamEvent = {
  type: 'part.updated',
  part: { id: 'text-1', type: 'text', status: 'streaming', content: 'Partial answer', sequence: 0 },
}
const pendingTool: ACPStreamEvent = {
  type: 'part.updated',
  part: { id: 'tool-1', type: 'tool_call', status: 'pending', sequence: 1, data: { title: 'Write file' } },
}
const permission: ACPStreamEvent = {
  type: 'acp.permission_request',
  request_id: 'permission-1',
  tool_call: { title: 'Write file' },
  options: [],
}

function openStream(initial: ACPStreamEvent[] = [started, partialText, pendingTool, permission]) {
  const finish = deferred<ACPStreamEvent[]>()
  let signal!: AbortSignal
  mocks.stream.mockImplementationOnce(async function* (
    _sessionId: string,
    _payload: unknown,
    options: { signal: AbortSignal },
  ) {
    signal = options.signal
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    // Register both handlers before yielding, including cancellation before the first event.
    const remaining = Promise.race([finish.promise, aborted])
    void remaining.catch(() => undefined)
    for (const data of initial) yield { event: data.type, data }
    for (const data of await remaining) yield { event: data.type, data }
  })
  return { finish: finish.resolve, get signal() { return signal } }
}

function setup(initialSessionId: string | null = 'chat-1') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const onTurnFinished = vi.fn()
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const rendered = renderHook(({ sessionId }: { sessionId?: string }) => {
    const [messages, setMessages] = useState<Message[]>([])
    const acp = useACPSession({
      workspaceId: 'ws-1',
      sessionId,
      ensureSessionId: async () => sessionId ?? 'created-1',
      setLocalMessages: setMessages,
      onTurnFinished,
    })
    return { ...acp, messages, setMessages }
  }, { wrapper, initialProps: { sessionId: initialSessionId ?? undefined } })
  return { ...rendered, client, onTurnFinished }
}

beforeEach(() => {
  mocks.getBinding.mockImplementation(async (sessionId: string) => bindingFor(sessionId))
  mocks.listAgents.mockResolvedValue([])
  mocks.cancel.mockResolvedValue({ cancelled: true })
  mocks.detach.mockResolvedValue(undefined)
})

const approvedAgent = {
  id: 'agent-1', workspace_id: 'ws-1', display_name: 'Local agent', enabled: true, launch_status: 'approved',
  capabilities_json: { session_models: { models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }] } },
} as ACPAgent

function modelBinding(agentId = 'agent-1', sessionId = 'chat-1'): ACPSessionBinding {
  return { ...bindingFor(sessionId), acp_agent_id: agentId, current_model: 'model-a',
    config_options_json: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'model-a',
      options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }] }],
  }
}

function usingModel(binding: ACPSessionBinding, modelId: string): ACPSessionBinding {
  return { ...binding, current_model: modelId, config_options_json: binding.config_options_json.map((option) =>
    option.id === 'model' ? { ...option, currentValue: modelId } : option) }
}

describe('unified ACP model selection', () => {
  beforeEach(() => {
    mocks.listAgents.mockResolvedValue([approvedAgent, { ...approvedAgent, id: 'agent-2', display_name: 'Other agent' }])
    mocks.getBinding.mockResolvedValue(modelBinding())
  })

  it('exposes cached model groups and current model without starting model discovery', async () => {
    const { result } = setup()
    await waitFor(() => expect(result.current.modelGroups).toHaveLength(2))
    expect(result.current.modelGroups[0]).toEqual({
      id: 'acp:agent-1', label: 'ACP · Local agent', models: [{ id: 'model-a', label: 'Model A' }, { id: 'model-b', label: 'Model B' }],
    })
    expect(result.current.selectedModelId).toBe('model-a')
    expect(mocks.discoverModels).not.toHaveBeenCalled()
    expect(mocks.attach).not.toHaveBeenCalled()
  })

  it('changes a model on the current agent without rebuilding its session', async () => {
    mocks.updateConfig.mockResolvedValueOnce(usingModel(modelBinding(), 'model-b'))
    const { result } = setup()
    await waitFor(() => expect(result.current.modelGroups).toHaveLength(2))
    await act(async () => { expect(await result.current.selectModel('agent-1', 'model-b')).toBe(true) })
    expect(mocks.attach).not.toHaveBeenCalled()
    expect(mocks.updateConfig).toHaveBeenCalledExactlyOnceWith('chat-1', { config_id: 'model', value: 'model-b' })
    expect(result.current.selectedModelId).toBe('model-b')
    expect(result.current.error).toBeNull()
  })

  it('uses the newly attached binding to select a model from native mode', async () => {
    mocks.getBinding.mockResolvedValueOnce(null)
    const attached = modelBinding('agent-2')
    mocks.attach.mockResolvedValueOnce(attached)
    mocks.updateConfig.mockResolvedValueOnce(usingModel(attached, 'model-b'))
    const { result } = setup()
    await waitFor(() => expect(result.current.modelGroups).toHaveLength(2))
    await act(async () => { expect(await result.current.selectModel('agent-2', 'model-b')).toBe(true) })
    expect(mocks.attach).toHaveBeenCalledExactlyOnceWith('chat-1', { agent_id: 'agent-2' })
    expect(mocks.updateConfig).toHaveBeenCalledExactlyOnceWith('chat-1', { config_id: 'model', value: 'model-b' })
    expect(result.current.binding?.acp_agent_id).toBe('agent-2')
    expect(result.current.selectedModelId).toBe('model-b')
  })

  it('creates the conversation before attaching and configuring a newly selected agent', async () => {
    const attached = modelBinding('agent-1', 'created-1')
    mocks.attach.mockResolvedValueOnce(attached)
    mocks.updateConfig.mockResolvedValueOnce(usingModel(attached, 'model-b'))
    const { result } = setup(null)
    await waitFor(() => expect(result.current.modelGroups).toHaveLength(2))
    await act(async () => { expect(await result.current.selectModel('agent-1', 'model-b')).toBe(true) })
    expect(mocks.attach).toHaveBeenCalledExactlyOnceWith('created-1', { agent_id: 'agent-1' })
    expect(mocks.updateConfig).toHaveBeenCalledExactlyOnceWith('created-1', { config_id: 'model', value: 'model-b' })
    expect(result.current.selectedModelId).toBe('model-b')
  })

  it('uses SDK model selection when the binding has no model config option', async () => {
    const sdkBinding = { ...modelBinding(), config_options_json: [], models_json: { currentModelId: 'model-a' } }
    mocks.getBinding.mockResolvedValueOnce(sdkBinding)
    mocks.updateConfig.mockResolvedValueOnce({ ...sdkBinding, current_model: 'model-b', models_json: { currentModelId: 'model-b' } })
    const { result } = setup()
    await waitFor(() => expect(result.current.modelGroups).toHaveLength(2))
    await act(async () => { expect(await result.current.selectModel('agent-1', 'model-b')).toBe(true) })
    expect(mocks.updateConfig).toHaveBeenCalledExactlyOnceWith('chat-1', { model_id: 'model-b' })
    expect(result.current.selectedModelId).toBe('model-b')
  })

  it('uses an advertised model config even when its choices list is empty', async () => {
    const attached = modelBinding()
    attached.config_options_json[0].options = []
    mocks.getBinding.mockResolvedValueOnce(attached)
    mocks.updateConfig.mockResolvedValueOnce(usingModel(attached, 'model-b'))
    const { result } = setup()
    await waitFor(() => expect(result.current.modelGroups).toHaveLength(2))
    await act(async () => { expect(await result.current.selectModel('agent-1', 'model-b')).toBe(true) })
    expect(mocks.updateConfig).toHaveBeenCalledExactlyOnceWith('chat-1', { config_id: 'model', value: 'model-b' })
    expect(result.current.selectedModelId).toBe('model-b')
  })

  it('preserves the confirmed model and reports an unsupported SDK change', async () => {
    mocks.getBinding.mockResolvedValueOnce({ ...modelBinding(), config_options_json: [] })
    mocks.updateConfig.mockRejectedValueOnce(new Error('This agent does not support session/set_model'))
    const { result } = setup()
    await waitFor(() => expect(result.current.modelGroups).toHaveLength(2))
    await act(async () => { expect(await result.current.selectModel('agent-1', 'model-b')).toBe(false) })
    expect(result.current.selectedModelId).toBe('model-a')
    expect(result.current.error).toContain('does not support')
  })

  it('does not claim success when the backend returns the previous model', async () => {
    mocks.updateConfig.mockResolvedValueOnce(modelBinding())
    const { result } = setup()
    await waitFor(() => expect(result.current.modelGroups).toHaveLength(2))
    await act(async () => { expect(await result.current.selectModel('agent-1', 'model-b')).toBe(false) })
    expect(result.current.selectedModelId).toBe('model-a')
    expect(result.current.error).toContain('未确认')
  })

  it('keeps a confirmed attach visible when configuring its model fails', async () => {
    const attached = modelBinding('agent-2')
    mocks.attach.mockResolvedValueOnce(attached)
    mocks.updateConfig.mockRejectedValueOnce(new Error('model change failed'))
    const { result } = setup()
    await waitFor(() => expect(result.current.modelGroups).toHaveLength(2))
    await act(async () => { expect(await result.current.selectModel('agent-2', 'model-b')).toBe(false) })
    expect(result.current.binding).toEqual(attached)
    expect(result.current.selectedModelId).toBe('model-a')
    expect(result.current.error).toBe('model change failed')
  })

  it('uses the explicit default entry without sending a fake model ID to the backend', async () => {
    mocks.getBinding.mockResolvedValueOnce(null)
    mocks.listAgents.mockResolvedValueOnce([{ ...approvedAgent, capabilities_json: {} }])
    mocks.attach.mockResolvedValueOnce(bindingFor('chat-1'))
    const { result } = setup()
    await waitFor(() => expect(result.current.modelGroups).toHaveLength(1))
    await act(async () => { expect(await result.current.selectModel('agent-1', ACP_DEFAULT_MODEL_ID)).toBe(true) })
    expect(mocks.attach).toHaveBeenCalledTimes(1)
    expect(mocks.updateConfig).not.toHaveBeenCalled()
    expect(result.current.selectedModelId).toBe(ACP_DEFAULT_MODEL_ID)
  })

  it('does not launch disabled or unapproved agents', async () => {
    mocks.listAgents.mockResolvedValueOnce([{ ...approvedAgent, enabled: false }, { ...approvedAgent, id: 'agent-2', launch_status: 'revoked' }])
    const { result } = setup()
    await waitFor(() => expect(result.current.bindingPending).toBe(false))
    await act(async () => { expect(await result.current.selectModel('agent-1', 'model-b')).toBe(false) })
    expect(result.current.modelGroups).toEqual([])
    expect(result.current.error).toBeTruthy()
    expect(mocks.attach).not.toHaveBeenCalled()
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('blocks duplicate switches, detach, and sends until model selection finishes', async () => {
    const updated = deferred<ACPSessionBinding>()
    mocks.updateConfig.mockReturnValueOnce(updated.promise)
    const { result } = setup()
    await waitFor(() => expect(result.current.modelGroups).toHaveLength(2))
    let switching!: Promise<boolean>
    act(() => { switching = result.current.selectModel('agent-1', 'model-b') })
    expect(result.current.selectedModelId).toBe('model-a')
    await act(async () => {
      expect(await result.current.selectModel('agent-1', 'model-b')).toBe(false)
      expect(await result.current.detach()).toBe(false)
      expect(await result.current.sendPrompt('wait')).toBe(false)
    })
    expect(mocks.updateConfig).toHaveBeenCalledTimes(1)
    await act(async () => { updated.resolve(usingModel(modelBinding(), 'model-b')); expect(await switching).toBe(true) })
    expect(result.current.selectedModelId).toBe('model-b')
    expect(result.current.error).toBeNull()
  })

  it('does not overwrite the next conversation when a model switch completes after navigation', async () => {
    const updated = deferred<ACPSessionBinding>()
    mocks.getBinding.mockImplementation(async (sessionId: string) => modelBinding('agent-1', sessionId))
    mocks.updateConfig.mockReturnValueOnce(updated.promise)
    const { result, rerender, client } = setup()
    await waitFor(() => expect(result.current.modelGroups).toHaveLength(2))
    let switching!: Promise<boolean>
    act(() => { switching = result.current.selectModel('agent-1', 'model-b') })
    rerender({ sessionId: 'chat-2' })
    await waitFor(() => expect(result.current.binding?.chat_session_id).toBe('chat-2'))
    await act(async () => { updated.resolve(usingModel(modelBinding(), 'model-b')); await switching })
    expect(result.current.binding?.chat_session_id).toBe('chat-2')
    expect(result.current.selectedModelId).toBe('model-a')
    expect(client.getQueryData(workspaceQueryKey('ws-1', 'acp-binding', 'chat-1'))).toMatchObject({ current_model: 'model-b' })
    expect(result.current.error).toBeNull()
  })
})

describe('ACP cancellation', () => {
  it('settles the cancelled message and unfinished parts, then refreshes after the stop request', async () => {
    const stop = deferred<{ cancelled: boolean }>()
    mocks.cancel.mockReturnValue(stop.promise)
    openStream()
    const { result, onTurnFinished } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let sending!: Promise<boolean>
    act(() => { sending = result.current.sendPrompt('hello') })
    await waitFor(() => expect(result.current.pendingPermissions).toHaveLength(1))

    let cancelling!: Promise<void>
    act(() => { cancelling = result.current.cancel() })
    await waitFor(() => expect(result.current.messages.at(-1)?.status).toBe('cancelled'))
    expect(onTurnFinished).not.toHaveBeenCalled()
    await act(async () => {
      stop.resolve({ cancelled: true })
      await cancelling
      await sending
    })

    const assistant = result.current.messages.at(-1)!
    expect(assistant.parts.find(part => part.id === 'text-1')).toMatchObject({ content: 'Partial answer', status: 'completed' })
    expect(assistant.parts.find(part => part.id === 'tool-1')?.status).toBe('failed')
    expect(result.current.isStreaming).toBe(false)
    expect(result.current.pendingPermissions).toEqual([])
    expect(onTurnFinished).toHaveBeenCalledExactlyOnceWith('chat-1')
  })

  it('settles an explicit server cancellation without aborting completed parts', async () => {
    const completedTool = { id: 'done-tool', type: 'tool_call', status: 'completed', data: { title: 'Read file' } }
    mocks.stream.mockImplementationOnce(async function* () {
      for (const data of [started, partialText, pendingTool, { type: 'part.updated', part: completedTool }, { type: 'message.cancelled' }]) {
        yield { event: data.type, data }
      }
    })
    const { result, onTurnFinished } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    await act(async () => { await result.current.sendPrompt('hello') })
    expect(result.current.messages.at(-1)?.status).toBe('cancelled')
    expect(result.current.messages.at(-1)?.parts.every(part => part.status !== 'streaming' && part.status !== 'pending')).toBe(true)
    expect(result.current.messages.at(-1)?.parts.find(part => part.id === 'done-tool')).toMatchObject(completedTool)
    expect(onTurnFinished).toHaveBeenCalledExactlyOnceWith('chat-1')
  })

  it('preserves a completed answer when stop races with the end of the stream', async () => {
    openStream([started, { type: 'part.updated', part: { id: 'done', type: 'text', status: 'completed', content: 'Done' } }, { type: 'message.completed' }])
    const { result, onTurnFinished } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let sending!: Promise<boolean>
    act(() => { sending = result.current.sendPrompt('hello') })
    await waitFor(() => expect(result.current.messages.at(-1)?.status).toBe('completed'))
    await act(async () => { await result.current.cancel(); await sending })
    expect(result.current.messages.at(-1)?.status).toBe('completed')
    expect(result.current.messages.at(-1)?.parts[0]).toMatchObject({ content: 'Done', status: 'completed' })
    expect(onTurnFinished).toHaveBeenCalledExactlyOnceWith('chat-1')
  })

  it('does not cancel another session or a same-id message belonging to it', async () => {
    const stream = openStream()
    const { result, rerender, onTurnFinished } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let sending!: Promise<boolean>
    act(() => { sending = result.current.sendPrompt('hello') })
    await waitFor(() => expect(result.current.messages.at(-1)?.id).toBe('assistant-1'))
    const other = { ...result.current.messages.at(-1)!, session_id: 'chat-2', status: 'completed' }
    act(() => { result.current.setMessages(current => [...current, other]) })
    rerender({ sessionId: 'chat-2' })
    await waitFor(() => expect(result.current.binding?.chat_session_id).toBe('chat-2'))
    await act(async () => { await result.current.cancel() })
    expect(mocks.cancel).not.toHaveBeenCalled()
    expect(stream.signal.aborted).toBe(false)
    await act(async () => { stream.finish([{ type: 'message.cancelled' }]); await sending })
    expect(result.current.messages.find(msg => msg.session_id === 'chat-2')).toMatchObject({ status: 'completed' })
    expect(onTurnFinished).toHaveBeenCalledExactlyOnceWith('chat-1')
  })

  it('reports cancellation request failure and still refreshes the aborted turn once', async () => {
    mocks.cancel.mockRejectedValueOnce(new Error('stop failed'))
    openStream()
    const { result, onTurnFinished } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let sending!: Promise<boolean>
    act(() => { sending = result.current.sendPrompt('hello') })
    await waitFor(() => expect(result.current.pendingPermissions).toHaveLength(1))
    await act(async () => { await result.current.cancel(); await sending })
    expect(result.current.error).toBe('stop failed')
    expect(result.current.isStreaming).toBe(false)
    expect(onTurnFinished).toHaveBeenCalledExactlyOnceWith('chat-1')
  })

  it('settles cancellation even when the stream reader returns normally on abort', async () => {
    mocks.stream.mockImplementationOnce(async function* (_sid: string, _payload: unknown, { signal }: { signal: AbortSignal }) {
      const aborted = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      for (const data of [started, partialText]) yield { event: data.type, data }
      await aborted
    })
    const { result, onTurnFinished } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let sending!: Promise<boolean>
    act(() => { sending = result.current.sendPrompt('hello') })
    await waitFor(() => expect(result.current.messages.at(-1)?.parts).toHaveLength(1))
    await act(async () => { await result.current.cancel(); await sending })
    expect(result.current.messages.at(-1)?.status).toBe('cancelled')
    expect(result.current.messages.at(-1)?.parts[0].status).toBe('completed')
    expect(result.current.isStreaming).toBe(false)
    expect(onTurnFinished).toHaveBeenCalledExactlyOnceWith('chat-1')
  })

  it('sends only one stop request for repeated clicks', async () => {
    const stopped = deferred<{ cancelled: boolean }>()
    mocks.cancel.mockReturnValueOnce(stopped.promise)
    openStream()
    const { result, onTurnFinished } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let sending!: Promise<boolean>
    let firstStop!: Promise<void>
    let secondStop!: Promise<void>
    act(() => { sending = result.current.sendPrompt('hello') })
    await waitFor(() => expect(result.current.pendingPermissions).toHaveLength(1))
    act(() => { firstStop = result.current.cancel(); secondStop = result.current.cancel() })
    expect(mocks.cancel).toHaveBeenCalledTimes(1)
    await act(async () => {
      stopped.resolve({ cancelled: true })
      await Promise.all([firstStop, secondStop, sending])
    })
    expect(onTurnFinished).toHaveBeenCalledExactlyOnceWith('chat-1')
  })
})

describe('persistent ACP detach', () => {
  it('deletes the binding and keeps LearnGraph selected after a fresh mount', async () => {
    mocks.detach.mockImplementationOnce(async () => { mocks.getBinding.mockResolvedValue(null) })
    const first = setup()
    await waitFor(() => expect(first.result.current.isActive).toBe(true))
    await act(async () => { expect(await first.result.current.detach()).toBe(true) })
    expect(mocks.detach).toHaveBeenCalledExactlyOnceWith('chat-1')
    expect(first.client.getQueryData(workspaceQueryKey('ws-1', 'acp-binding', 'chat-1'))).toBeNull()
    expect(first.result.current.isActive).toBe(false)
    first.unmount()

    const second = setup()
    await waitFor(() => expect(second.result.current.bindingPending).toBe(false))
    expect(second.result.current.isActive).toBe(false)
  })

  it('retains the binding and pending permissions on failure, and allows retry', async () => {
    mocks.detach.mockRejectedValueOnce(new Error('detach failed'))
    const stream = openStream()
    const { result } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let sending!: Promise<boolean>
    act(() => { sending = result.current.sendPrompt('hello') })
    await waitFor(() => expect(result.current.pendingPermissions).toHaveLength(1))
    await act(async () => { expect(await result.current.detach()).toBe(false) })
    expect(result.current.isActive).toBe(true)
    expect(result.current.error).toBe('detach failed')
    expect(result.current.pendingPermissions).toHaveLength(1)
    expect(stream.signal.aborted).toBe(false)
    await act(async () => { expect(await result.current.detach()).toBe(true); await sending })
    expect(result.current.isActive).toBe(false)
    expect(result.current.error).toBeNull()
    expect(result.current.pendingPermissions).toEqual([])
  })

  it('still allows stopping a turn after a failed detach', async () => {
    mocks.detach.mockRejectedValueOnce(new Error('detach failed'))
    openStream()
    const { result } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let sending!: Promise<boolean>
    act(() => { sending = result.current.sendPrompt('hello') })
    await waitFor(() => expect(result.current.pendingPermissions).toHaveLength(1))
    await act(async () => { expect(await result.current.detach()).toBe(false) })
    await act(async () => { await result.current.cancel(); await sending })
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith('chat-1')
    expect(result.current.messages.at(-1)?.status).toBe('cancelled')
    expect(result.current.isStreaming).toBe(false)
  })

  it('does not clear the next session when an earlier detach completes', async () => {
    const detached = deferred<void>()
    mocks.detach.mockReturnValueOnce(detached.promise)
    const { result, rerender, client } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let detaching!: Promise<boolean>
    act(() => { detaching = result.current.detach() })
    expect(result.current.detaching).toBe(true)
    rerender({ sessionId: 'chat-2' })
    await waitFor(() => expect(result.current.binding?.chat_session_id).toBe('chat-2'))
    expect(result.current.detaching).toBe(false)
    await act(async () => { detached.resolve(); await detaching })
    expect(result.current.binding?.chat_session_id).toBe('chat-2')
    expect(client.getQueryData(workspaceQueryKey('ws-1', 'acp-binding', 'chat-1'))).toBeNull()
    expect(client.getQueryData(workspaceQueryKey('ws-1', 'acp-binding', 'chat-2'))).toEqual(bindingFor('chat-2'))
  })

  it('does not leak an old detach error into the next session', async () => {
    const detached = deferred<void>()
    mocks.detach.mockReturnValueOnce(detached.promise)
    const { result, rerender } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let detaching!: Promise<boolean>
    act(() => { detaching = result.current.detach() })
    rerender({ sessionId: 'chat-2' })
    await waitFor(() => expect(result.current.binding?.chat_session_id).toBe('chat-2'))
    await act(async () => { detached.reject(new Error('old detach failed')); await detaching })
    expect(result.current.error).toBeNull()
    expect(result.current.isActive).toBe(true)
  })

  it('ignores duplicate detach and new prompts until the deletion finishes', async () => {
    const detached = deferred<void>()
    mocks.detach.mockReturnValueOnce(detached.promise)
    const { result } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let detaching!: Promise<boolean>
    act(() => { detaching = result.current.detach() })
    await act(async () => {
      expect(await result.current.detach()).toBe(false)
      expect(await result.current.sendPrompt('do not send')).toBe(false)
    })
    expect(mocks.detach).toHaveBeenCalledTimes(1)
    expect(mocks.stream).not.toHaveBeenCalled()
    await act(async () => { detached.resolve(); await detaching })
    expect(result.current.isActive).toBe(false)
  })

  it('cancels an in-flight binding read so stale data cannot resurrect the deleted binding', async () => {
    const staleBinding = deferred<ACPSessionBinding>()
    const { result, client } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    mocks.getBinding.mockReturnValueOnce(staleBinding.promise)
    const staleRead = client.refetchQueries({ queryKey: workspaceQueryKey('ws-1', 'acp-binding', 'chat-1'), exact: true })
    await waitFor(() => expect(mocks.getBinding).toHaveBeenCalledTimes(2))
    await act(async () => { await result.current.detach() })
    await act(async () => { staleBinding.resolve(bindingFor('chat-1')); await staleRead })
    expect(client.getQueryData(workspaceQueryKey('ws-1', 'acp-binding', 'chat-1'))).toBeNull()
    expect(result.current.isActive).toBe(false)
  })

  it('ignores a config response that finishes after the binding was deleted', async () => {
    const config = deferred<ACPSessionBinding>()
    mocks.updateConfig.mockReturnValueOnce(config.promise)
    const { result, client } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let updating!: Promise<void>
    act(() => { updating = result.current.updateConfig({ mode_id: 'plan' }) })
    await act(async () => { await result.current.detach() })
    await act(async () => { config.resolve({ ...bindingFor('chat-1'), current_mode: 'plan' }); await updating })
    expect(result.current.isActive).toBe(false)
    expect(client.getQueryData(workspaceQueryKey('ws-1', 'acp-binding', 'chat-1'))).toBeNull()
  })

  it('ignores buffered metadata arriving after a successful detach aborts the stream', async () => {
    mocks.stream.mockImplementationOnce(async function* (_sid: string, _payload: unknown, { signal }: { signal: AbortSignal }) {
      const aborted = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      yield { event: started.type, data: started }
      await aborted
      const metadata = { type: 'acp.session_meta', key: 'current_mode', value: 'plan' }
      yield { event: metadata.type, data: metadata }
    })
    const { result, onTurnFinished } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let sending!: Promise<boolean>
    act(() => { sending = result.current.sendPrompt('hello') })
    await waitFor(() => expect(result.current.messages.at(-1)?.id).toBe('assistant-1'))
    await act(async () => { await result.current.detach(); await sending })
    expect(result.current.binding).toBeNull()
    expect(result.current.messages.at(-1)?.status).toBe('cancelled')
    expect(onTurnFinished).toHaveBeenCalledExactlyOnceWith('chat-1')
  })

  it('allows reattaching after a successful detach', async () => {
    const nextBinding = { ...bindingFor('chat-1'), id: 'binding-new', external_session_id: 'external-new' }
    mocks.attach.mockResolvedValueOnce(nextBinding)
    const { result, client } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    await act(async () => { await result.current.detach() })
    expect(result.current.isActive).toBe(false)
    await act(async () => { expect(await result.current.attach('agent-1')).toEqual(nextBinding) })
    expect(result.current.binding).toEqual(nextBinding)
    expect(client.getQueryData(workspaceQueryKey('ws-1', 'acp-binding', 'chat-1'))).toEqual(nextBinding)
  })

  it('settles a stream that closes before DELETE finishes and refreshes only after detach completes', async () => {
    const closed = deferred<void>()
    const deleted = deferred<void>()
    mocks.detach.mockReturnValueOnce(deleted.promise)
    mocks.stream.mockImplementationOnce(async function* () {
      for (const data of [started, partialText]) yield { event: data.type, data }
      await closed.promise
    })
    const { result, onTurnFinished } = setup()
    await waitFor(() => expect(result.current.isActive).toBe(true))
    let sending!: Promise<boolean>
    let detaching!: Promise<boolean>
    act(() => { sending = result.current.sendPrompt('hello') })
    await waitFor(() => expect(result.current.messages.at(-1)?.parts).toHaveLength(1))
    act(() => { detaching = result.current.detach(); closed.resolve() })
    expect(onTurnFinished).not.toHaveBeenCalled()
    await act(async () => { deleted.resolve(); await detaching; await sending })
    expect(result.current.messages.at(-1)?.status).toBe('cancelled')
    expect(result.current.isStreaming).toBe(false)
    expect(result.current.binding).toBeNull()
    expect(onTurnFinished).toHaveBeenCalledExactlyOnceWith('chat-1')
  })
})
