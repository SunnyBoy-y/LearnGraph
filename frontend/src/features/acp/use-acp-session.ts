import { useCallback, useEffect, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  attachACPSession,
  cancelACPPrompt,
  detachACPSession,
  getACPSessionBinding,
  listACPAgents,
  resolveACPPermission,
  streamACPPrompt,
  updateACPSessionConfig,
  type ACPAgent,
  type ACPConfigPatch,
  type ACPConfigOption,
  type ACPPendingPermission,
  type ACPSessionBinding,
  type ACPSlashCommand,
} from '@/api/acp'
import { applyStreamUpdates } from '@/features/chat/chat-stream-updates'
import { tx as translateUi } from '@/lib/i18n'
import { workspaceQueryKey } from '@/lib/query-keys'
import type { Message, MessagePart, Session } from '@/types/sessions'
import {
  ACP_DEFAULT_MODEL_ID,
  buildACPModelGroups,
  flattenConfigOptionChoices,
  getACPSelectedModelId,
} from './acp-model-options'

export interface UseACPSessionOptions {
  workspaceId: string
  sessionId?: string
  ensureSessionId: () => Promise<string>
  setLocalMessages: Dispatch<SetStateAction<Message[]>>
  onTurnFinished?: (targetSessionId: string) => void
  onSessionTitleUpdated?: (targetSessionId: string, title: string) => void
}

interface ACPTurn {
  controller: AbortController
  sessionId: string
  workspaceId: string
  scope: string
  stopRequest?: Promise<unknown>
}

function settleUnfinishedParts(message: Message, status: 'cancelled' | 'failed'): Message {
  return {
    ...message,
    status,
    parts: message.parts.map((part) =>
      part.status === 'pending' || part.status === 'streaming'
        ? {
            ...part,
            // Preserve partial text, without presenting an unfinished tool as successful.
            status: status === 'cancelled' && (
              part.type === 'text' || part.type === 'reasoning_content' || part.type === 'reasoning_summary'
            )
              ? 'completed'
              : 'failed',
          }
        : part,
    ),
  }
}

export function useACPSession({
  workspaceId,
  sessionId,
  ensureSessionId,
  setLocalMessages,
  onTurnFinished,
  onSessionTitleUpdated,
}: UseACPSessionOptions) {
  const queryClient = useQueryClient()
  const [localBinding, setLocalBinding] = useState<ACPSessionBinding | null>(null)
  const [isStreaming, setIsStreaming] = useState(false)
  const [attaching, setAttaching] = useState(false)
  const [detachingScope, setDetachingScope] = useState<string | null>(null)
  const [attachingAgentId, setAttachingAgentId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pendingPermissions, setPendingPermissions] = useState<ACPPendingPermission[]>([])
  const activeTurnRef = useRef<ACPTurn | null>(null)
  const attachingRef = useRef(false)
  const modelSelectionRef = useRef(false)
  const detachingRef = useRef<string | null>(null)
  const bindingRevisionRef = useRef(new Map<string, number>())
  const scope = JSON.stringify([workspaceId, sessionId ?? 'new'])
  const currentScopeRef = useRef(scope)
  currentScopeRef.current = scope
  const detaching = detachingScope === scope
  const justCreatedSessionRef = useRef<string | null>(null)

  const agentsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'acp-agents'),
    queryFn: () => listACPAgents(),
    enabled: Boolean(workspaceId),
    staleTime: 30_000,
  })

  const bindingQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'acp-binding', sessionId ?? 'new'),
    queryFn: ({ signal }) => getACPSessionBinding(sessionId!, { signal }),
    enabled: Boolean(workspaceId && sessionId),
    staleTime: 15_000,
  })

  useEffect(() => {
    setLocalBinding(null)
    setPendingPermissions([])
    if (sessionId && justCreatedSessionRef.current === sessionId) {
      justCreatedSessionRef.current = null
      return
    }
    setError(null)
  }, [sessionId, workspaceId])

  const approvedAgents: ACPAgent[] = (agentsQuery.data ?? []).filter(
    (agent) => agent.enabled && agent.launch_status === 'approved',
  )

  const visibleLocalBinding = localBinding?.workspace_id === workspaceId && (
    localBinding.chat_session_id === sessionId || (
      !sessionId && justCreatedSessionRef.current === localBinding.chat_session_id
    )
  ) ? localBinding : null
  const binding: ACPSessionBinding | null = visibleLocalBinding ?? bindingQuery.data ?? null

  const bindingPending = Boolean(sessionId) && bindingQuery.isPending && visibleLocalBinding === null
  const activeAgent: ACPAgent | null = binding
    ? (approvedAgents.find((a) => a.id === binding.acp_agent_id) ??
        (agentsQuery.data ?? []).find((a) => a.id === binding.acp_agent_id) ??
        null)
    : null

  const isActive = binding !== null
  const modelGroups = buildACPModelGroups(approvedAgents, binding)
  const selectedModelId = getACPSelectedModelId(binding)

  const syncSessionTitle = useCallback(
    (targetSessionId: string, title: string) => {
      const normalized = title.trim()
      if (!targetSessionId || !normalized) return
      queryClient.setQueryData<Session[]>(
        workspaceQueryKey(workspaceId, 'sessions'),
        (current) =>
          current
            ? current.map((item) =>
                item.id === targetSessionId ? { ...item, title: normalized } : item,
              )
            : current,
      )
      onSessionTitleUpdated?.(targetSessionId, normalized)
    },
    [onSessionTitleUpdated, queryClient, workspaceId],
  )

  const syncBinding = useCallback(
    (next: ACPSessionBinding | null, targetId?: string) => {
      const sid = targetId ?? sessionId
      if (currentScopeRef.current === scope || currentScopeRef.current === JSON.stringify([workspaceId, sid])) {
        setLocalBinding(next)
      }
      if (sid) {
        queryClient.setQueryData(workspaceQueryKey(workspaceId, 'acp-binding', sid), next)
      }
    },
    [queryClient, scope, sessionId, workspaceId],
  )

  const attach = useCallback(
    async (agentId: string, cwd?: string | null) => {
      if (detachingRef.current || attachingRef.current || modelSelectionRef.current) return null
      attachingRef.current = true
      setAttaching(true)
      setAttachingAgentId(agentId)
      setError(null)
      try {
        const targetId = sessionId ?? (await ensureSessionId())
        if (!sessionId) {
          justCreatedSessionRef.current = targetId
        }
        const attached = await attachACPSession(targetId, { agent_id: agentId, cwd })
        syncBinding(attached, targetId)
        return attached
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        return null
      } finally {
        attachingRef.current = false
        setAttaching(false)
        setAttachingAgentId(null)
      }
    },
    [ensureSessionId, sessionId, syncBinding],
  )

  const detach = useCallback(async () => {
    if (!binding || detachingRef.current || attachingRef.current || modelSelectionRef.current) return false
    const targetId = binding.chat_session_id
    const bindingKey = workspaceQueryKey(workspaceId, 'acp-binding', targetId)
    const revisionKey = JSON.stringify(bindingKey)
    detachingRef.current = targetId
    setDetachingScope(scope)
    setError(null)
    const activeTurn = activeTurnRef.current
    const targetTurn = activeTurn?.sessionId === targetId && activeTurn.workspaceId === workspaceId
      ? activeTurn
      : null
    const previousStopRequest = targetTurn?.stopRequest
    let stopRequest: Promise<unknown> | undefined
    try {
      const operation = detachACPSession(targetId).then(async () => {
        bindingRevisionRef.current.set(revisionKey, (bindingRevisionRef.current.get(revisionKey) ?? 0) + 1)
        await queryClient.cancelQueries({ queryKey: bindingKey, exact: true })
        queryClient.setQueryData(bindingKey, null)
        void queryClient.invalidateQueries({ queryKey: bindingKey, exact: true, refetchType: 'none' })
        if (currentScopeRef.current === scope) {
          setLocalBinding(null)
          setPendingPermissions([])
        }
        // Leave the active stream and permission prompt intact if DELETE failed.
        targetTurn?.controller.abort()
      })
      // A closing SSE stream must wait for DELETE, cache cleanup, and the local abort.
      if (targetTurn) {
        stopRequest = operation.catch(() => undefined)
        targetTurn.stopRequest = stopRequest
      }
      await operation
      return true
    } catch (err) {
      if (targetTurn && targetTurn.stopRequest === stopRequest) targetTurn.stopRequest = previousStopRequest
      if (currentScopeRef.current === scope) {
        setError(err instanceof Error ? err.message : String(err))
      }
      return false
    } finally {
      detachingRef.current = null
      setDetachingScope(null)
    }
  }, [binding, queryClient, scope, workspaceId])

  const updateConfig = useCallback(
    async (patch: ACPConfigPatch) => {
      if (!binding || detachingRef.current || modelSelectionRef.current) return
      const bindingKey = workspaceQueryKey(workspaceId, 'acp-binding', binding.chat_session_id)
      const revisionKey = JSON.stringify(bindingKey)
      const revision = bindingRevisionRef.current.get(revisionKey) ?? 0
      setError(null)
      try {
        const updated = await updateACPSessionConfig(binding.chat_session_id, patch)
        if (revision === (bindingRevisionRef.current.get(revisionKey) ?? 0)) {
          queryClient.setQueryData(bindingKey, updated)
          if (currentScopeRef.current === scope) setLocalBinding(updated)
        }
      } catch (err) {
        if (revision === (bindingRevisionRef.current.get(revisionKey) ?? 0) && currentScopeRef.current === scope) {
          setError(err instanceof Error ? err.message : String(err))
        }
      }
    },
    [binding, queryClient, scope, workspaceId],
  )

  const selectModel = useCallback(
    async (agentId: string, modelId: string): Promise<boolean> => {
      if (detachingRef.current || attachingRef.current || modelSelectionRef.current || activeTurnRef.current) {
        setError(translateUi('请先等待当前操作完成，再切换 ACP 模型。', 'Wait for the current operation to finish before switching the ACP model.'))
        return false
      }
      const agent = approvedAgents.find((item) => item.id === agentId)
      if (!agent || !modelId.trim()) {
        setError(translateUi('请选择已启用且获准启动的 ACP 代理和有效模型。', 'Select an enabled, approved ACP agent and a valid model.'))
        return false
      }
      modelSelectionRef.current = true
      attachingRef.current = true
      setAttaching(true)
      setAttachingAgentId(agentId)
      setError(null)
      let targetId = binding?.chat_session_id ?? sessionId
      const confirmBinding = async (next: ACPSessionBinding) => {
        if (next.workspace_id !== workspaceId || next.chat_session_id !== targetId || next.acp_agent_id !== agentId) {
          throw new Error(translateUi('ACP 返回了不匹配的会话绑定。', 'ACP returned a mismatched session binding.'))
        }
        const key = workspaceQueryKey(workspaceId, 'acp-binding', next.chat_session_id)
        const revisionKey = JSON.stringify(key)
        bindingRevisionRef.current.set(revisionKey, (bindingRevisionRef.current.get(revisionKey) ?? 0) + 1)
        await queryClient.cancelQueries({ queryKey: key, exact: true })
        syncBinding(next, next.chat_session_id)
      }
      try {
        let targetBinding = binding?.acp_agent_id === agentId ? binding : null
        if (!targetBinding) {
          targetId ??= await ensureSessionId()
          if (!sessionId) justCreatedSessionRef.current = targetId
          targetBinding = await attachACPSession(targetId, { agent_id: agentId })
          await confirmBinding(targetBinding)
        }
        if (modelId === ACP_DEFAULT_MODEL_ID || getACPSelectedModelId(targetBinding) === modelId) {
          if (currentScopeRef.current === scope || currentScopeRef.current === JSON.stringify([workspaceId, targetId])) setError(null)
          return true
        }

        const modelConfig = targetBinding.config_options_json.find((option) => option.id === 'model')
        const flattenedModelChoices = flattenConfigOptionChoices(modelConfig?.options)
        if (flattenedModelChoices.length > 0 && !flattenedModelChoices.some((option) => option.value === modelId)) {
          throw new Error(translateUi('ACP 会话未提供所选模型。', 'The ACP session does not offer the selected model.'))
        }
        // Older ACP agents expose models through session/set_model rather than config options.
        const patch: ACPConfigPatch = modelConfig
          ? { config_id: modelConfig.id, value: modelId }
          : { model_id: modelId }
        const updated = await updateACPSessionConfig(targetBinding.chat_session_id, patch)
        await confirmBinding(updated)
        if (getACPSelectedModelId(updated) !== modelId) {
          throw new Error(translateUi('ACP 代理未确认切换到所选模型。', 'The ACP agent did not confirm the selected model.'))
        }
        if (currentScopeRef.current === scope || currentScopeRef.current === JSON.stringify([workspaceId, targetId])) setError(null)
        return true
      } catch (err) {
        if (currentScopeRef.current === scope || currentScopeRef.current === JSON.stringify([workspaceId, targetId])) {
          setError(err instanceof Error ? err.message : String(err))
        }
        return false
      } finally {
        modelSelectionRef.current = false
        attachingRef.current = false
        setAttaching(false)
        setAttachingAgentId(null)
      }
    },
    [approvedAgents, binding, ensureSessionId, queryClient, scope, sessionId, syncBinding, workspaceId],
  )

  const sendPrompt = useCallback(
    async (content: string, contextBlocks: Array<Record<string, unknown>> = []) => {
      if (!binding || !content.trim() || isStreaming || activeTurnRef.current || detachingRef.current || modelSelectionRef.current) return false
      const targetSessionId = binding.chat_session_id
      const nowIso = new Date().toISOString()
      const tempUserId = `acp-user-${Date.now()}`
      let assistantId = `acp-asst-${Date.now()}`

      const userMessage: Message = {
        id: tempUserId,
        workspace_id: workspaceId,
        session_id: targetSessionId,
        parent_message_id: null,
        role: 'user',
        version: 1,
        status: 'completed',
        content,
        parts: [{ id: `${tempUserId}-p0`, type: 'text', status: 'completed', content, sequence: 0, data: {} }],
        provider_trace: { transport: 'acp' },
        created_at: nowIso,
      }
      const assistantMessage: Message = {
        id: assistantId,
        workspace_id: workspaceId,
        session_id: targetSessionId,
        parent_message_id: tempUserId,
        role: 'assistant',
        version: 1,
        status: 'streaming',
        content: '',
        parts: [],
        provider_trace: { transport: 'acp' },
        created_at: nowIso,
      }

      setLocalMessages((current) => [...current, userMessage, assistantMessage])
      setIsStreaming(true)
      setError(null)
      const controller = new AbortController()
      const turn: ACPTurn = { controller, sessionId: targetSessionId, workspaceId, scope }
      activeTurnRef.current = turn
      const matchesAssistant = (message: Message) =>
        message.id === assistantId && message.session_id === targetSessionId && message.workspace_id === workspaceId

      try {
        for await (const sse of streamACPPrompt(
          targetSessionId,
          { content, context_blocks: contextBlocks },
          { signal: controller.signal },
        )) {
          if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
          const data = sse.data
          if (!data || typeof data !== 'object') continue
          const type = data.type || sse.event

          if (type === 'message.started' && typeof data.message_id === 'string') {
            const realId = data.message_id
            const oldId = assistantId
            assistantId = realId
            setLocalMessages((current) =>
              current.map((msg) => (msg.id === oldId && msg.session_id === targetSessionId && msg.workspace_id === workspaceId ? { ...msg, id: realId } : msg)),
            )
            if (typeof data.session_title === 'string' && data.session_title.trim()) {
              syncSessionTitle(targetSessionId, data.session_title)
            }
            continue
          }

          if (type === 'session.title_updated' && typeof data.title === 'string' && data.title.trim()) {
            syncSessionTitle(targetSessionId, data.title)
            continue
          }

          if (type === 'acp.permission_request' && data.request_id) {
            if (currentScopeRef.current !== turn.scope) continue
            setPendingPermissions((prev) =>
              prev.some((p) => p.request_id === data.request_id)
                ? prev
                : [
                    ...prev,
                    {
                      session_id: targetSessionId,
                      request_id: data.request_id!,
                      tool_call: data.tool_call ?? {},
                      options: data.options ?? [],
                    },
                  ],
            )
            continue
          }

          if (type === 'acp.session_meta' && data.key) {
            if (currentScopeRef.current !== turn.scope) continue
            const metaKey = data.key
            const metaValue = data.value
            const applyMeta = (prev: ACPSessionBinding | null): ACPSessionBinding | null => {
              if (currentScopeRef.current !== turn.scope || controller.signal.aborted) return prev
              const base = prev ?? binding
              if (!base) return prev
              const next: ACPSessionBinding = { ...base }
              if (metaKey === 'available_commands' && Array.isArray(metaValue)) {
                next.available_commands_json = metaValue as ACPSlashCommand[]
              } else if (metaKey === 'usage' && typeof metaValue === 'object' && metaValue !== null) {
                next.usage_json = metaValue as ACPSessionBinding['usage_json']
              } else if (metaKey === 'current_mode' && typeof metaValue === 'string') {
                next.current_mode = metaValue
              } else if (metaKey === 'current_model' && typeof metaValue === 'string' && metaValue.trim()) {
                next.current_model = metaValue.trim()
                next.models_json = { ...next.models_json, currentModelId: metaValue.trim() }
              } else if (metaKey === 'config_options' && Array.isArray(metaValue)) {
                next.config_options_json = metaValue as ACPConfigOption[]
                const modelOpt = next.config_options_json.find((option) => option.id === 'model')
                if (modelOpt?.currentValue?.trim()) {
                  next.current_model = modelOpt.currentValue.trim()
                  next.models_json = { ...next.models_json, currentModelId: modelOpt.currentValue.trim() }
                }
              }
              return next
            }
            setLocalBinding(applyMeta)
            queryClient.setQueryData<ACPSessionBinding | null>(
              workspaceQueryKey(workspaceId, 'acp-binding', targetSessionId),
              (prev) => applyMeta(prev ?? null),
            )
            continue
          }

          if (
            type === 'part.delta' ||
            type === 'part.updated' ||
            type === 'message.completed' ||
            type === 'message.cancelled' ||
            type === 'message.failed'
          ) {
            const updatePayload = { ...data, type } as Record<string, unknown>
            if (type === 'part.updated' && data.part) {
              updatePayload.part = data.part as unknown as MessagePart
            }
            setLocalMessages((current) =>
              current.map((msg) =>
                matchesAssistant(msg) && msg.status === 'streaming'
                  ? type === 'message.cancelled' || type === 'message.failed'
                    ? settleUnfinishedParts(applyStreamUpdates(msg, [updatePayload]), type === 'message.cancelled' ? 'cancelled' : 'failed')
                    : applyStreamUpdates(msg, [updatePayload])
                  : msg,
              ),
            )
          }
        }
        return true
      } catch (err) {
        const aborted = controller.signal.aborted || (err as { name?: string })?.name === 'AbortError'
        if (!aborted && currentScopeRef.current === turn.scope) {
          setError(err instanceof Error ? err.message : String(err))
        }
        setLocalMessages((current) =>
          current.map((msg) =>
            matchesAssistant(msg) && msg.status === 'streaming'
              ? settleUnfinishedParts(msg, aborted ? 'cancelled' : 'failed')
              : msg,
          ),
        )
        return false
      } finally {
        await turn.stopRequest
        // Some stream readers finish cleanly on abort instead of throwing AbortError.
        if (controller.signal.aborted) {
          setLocalMessages((current) => current.map((msg) =>
            matchesAssistant(msg) && msg.status === 'streaming'
              ? settleUnfinishedParts(msg, 'cancelled')
              : msg,
          ))
        }
        if (activeTurnRef.current === turn) {
          activeTurnRef.current = null
          setIsStreaming(false)
        }
        if (currentScopeRef.current === turn.scope) {
          setPendingPermissions((current) => current.filter((item) => item.session_id !== targetSessionId))
        }
        onTurnFinished?.(targetSessionId)
      }
    },
    [binding, isStreaming, onTurnFinished, queryClient, scope, setLocalMessages, syncSessionTitle, workspaceId],
  )

  const cancel = useCallback(async () => {
    const turn = activeTurnRef.current
    if (!binding || !turn || turn.sessionId !== binding.chat_session_id || turn.workspaceId !== workspaceId) return
    if (turn.stopRequest) {
      await turn.stopRequest
      if (turn.controller.signal.aborted || activeTurnRef.current !== turn) return
    }
    if (!turn.stopRequest) {
      turn.stopRequest = cancelACPPrompt(turn.sessionId).catch((err) => {
        if (currentScopeRef.current === turn.scope) {
          setError(err instanceof Error ? err.message : String(err))
        }
      })
      turn.controller.abort()
    }
    await turn.stopRequest
  }, [binding, workspaceId])

  const resolvePermission = useCallback(
    async (requestId: string, outcome: 'selected' | 'cancelled', optionId?: string) => {
      if (!binding) return
      setPendingPermissions((prev) => prev.filter((item) => item.request_id !== requestId))
      try {
        await resolveACPPermission(binding.chat_session_id, requestId, {
          outcome,
          option_id: optionId ?? null,
        })
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [binding],
  )

  return {
    approvedAgents,
    activeAgent,
    binding,
    bindingPending,
    isActive,
    modelGroups,
    selectedModelId,
    isStreaming,
    attaching,
    detaching,
    attachingAgentId,
    error,
    pendingPermissions,
    attach,
    detach,
    updateConfig,
    selectModel,
    sendPrompt,
    cancel,
    resolvePermission,
  }
}
