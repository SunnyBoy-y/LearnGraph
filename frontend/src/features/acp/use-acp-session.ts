import { useCallback, useEffect, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  attachACPSession,
  cancelACPPrompt,
  getACPSessionBinding,
  listACPAgents,
  resolveACPPermission,
  streamACPPrompt,
  updateACPSessionConfig,
  type ACPAgent,
  type ACPConfigOption,
  type ACPPendingPermission,
  type ACPSessionBinding,
  type ACPSlashCommand,
} from '@/api/acp'
import { applyStreamUpdates } from '@/features/chat/chat-stream-updates'
import { workspaceQueryKey } from '@/lib/query-keys'
import type { Message, MessagePart, Session } from '@/types/sessions'

export interface UseACPSessionOptions {
  workspaceId: string
  sessionId?: string
  ensureSessionId: () => Promise<string>
  setLocalMessages: Dispatch<SetStateAction<Message[]>>
  onTurnFinished?: (targetSessionId: string) => void
  onSessionTitleUpdated?: (targetSessionId: string, title: string) => void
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
  const [detachedForSession, setDetachedForSession] = useState<string | null>(null)
  const [isStreaming, setIsStreaming] = useState(false)
  const [attaching, setAttaching] = useState(false)
  const [attachingAgentId, setAttachingAgentId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pendingPermissions, setPendingPermissions] = useState<ACPPendingPermission[]>([])
  const abortRef = useRef<AbortController | null>(null)
  const justCreatedSessionRef = useRef<string | null>(null)

  const agentsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'acp-agents'),
    queryFn: () => listACPAgents(),
    enabled: Boolean(workspaceId),
    staleTime: 30_000,
  })

  const bindingQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'acp-binding', sessionId ?? 'new'),
    queryFn: () => getACPSessionBinding(sessionId!),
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
  }, [sessionId])

  const approvedAgents: ACPAgent[] = (agentsQuery.data ?? []).filter(
    (agent) => agent.enabled && agent.launch_status === 'approved',
  )

  const binding: ACPSessionBinding | null =
    detachedForSession && detachedForSession === (sessionId ?? 'new')
      ? null
      : (localBinding ?? bindingQuery.data ?? null)

  const bindingPending = Boolean(sessionId) && bindingQuery.isPending && localBinding === null
  const activeAgent: ACPAgent | null = binding
    ? (approvedAgents.find((a) => a.id === binding.acp_agent_id) ??
        (agentsQuery.data ?? []).find((a) => a.id === binding.acp_agent_id) ??
        null)
    : null

  const isActive = binding !== null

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
      setLocalBinding(next)
      const sid = targetId ?? sessionId
      if (sid) {
        queryClient.setQueryData(workspaceQueryKey(workspaceId, 'acp-binding', sid), next)
      }
    },
    [queryClient, sessionId, workspaceId],
  )

  const attach = useCallback(
    async (agentId: string, cwd?: string | null) => {
      setAttaching(true)
      setAttachingAgentId(agentId)
      setError(null)
      try {
        const targetId = sessionId ?? (await ensureSessionId())
        if (!sessionId) {
          justCreatedSessionRef.current = targetId
        }
        const attached = await attachACPSession(targetId, { agent_id: agentId, cwd })
        setDetachedForSession(null)
        syncBinding(attached, targetId)
        return attached
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        return null
      } finally {
        setAttaching(false)
        setAttachingAgentId(null)
      }
    },
    [ensureSessionId, sessionId, syncBinding],
  )

  const detach = useCallback(() => {
    setDetachedForSession(sessionId ?? 'new')
    setPendingPermissions([])
  }, [sessionId])

  const updateConfig = useCallback(
    async (patch: { mode_id?: string | null; config_id?: string | null; value?: string | null }) => {
      if (!binding) return
      setError(null)
      try {
        const updated = await updateACPSessionConfig(binding.chat_session_id, patch)
        syncBinding(updated, binding.chat_session_id)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [binding, syncBinding],
  )

  const sendPrompt = useCallback(
    async (content: string, contextBlocks: Array<Record<string, unknown>> = []) => {
      if (!binding || !content.trim() || isStreaming) return false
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
      abortRef.current = controller

      try {
        for await (const sse of streamACPPrompt(
          targetSessionId,
          { content, context_blocks: contextBlocks },
          { signal: controller.signal },
        )) {
          const data = sse.data
          if (!data || typeof data !== 'object') continue
          const type = data.type || sse.event

          if (type === 'message.started' && typeof data.message_id === 'string') {
            const realId = data.message_id
            const oldId = assistantId
            assistantId = realId
            setLocalMessages((current) =>
              current.map((msg) => (msg.id === oldId ? { ...msg, id: realId } : msg)),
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
            setLocalBinding((prev) => {
              const base = prev ?? binding
              if (!base) return prev
              const next: ACPSessionBinding = { ...base }
              if (data.key === 'available_commands' && Array.isArray(data.value)) {
                next.available_commands_json = data.value as ACPSlashCommand[]
              } else if (data.key === 'usage' && typeof data.value === 'object' && data.value !== null) {
                next.usage_json = data.value as ACPSessionBinding['usage_json']
              } else if (data.key === 'current_mode' && typeof data.value === 'string') {
                next.current_mode = data.value
              } else if (data.key === 'config_options' && Array.isArray(data.value)) {
                next.config_options_json = data.value as ACPConfigOption[]
              }
              return next
            })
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
                msg.id === assistantId ? applyStreamUpdates(msg, [updatePayload]) : msg,
              ),
            )
          }
        }
        onTurnFinished?.(targetSessionId)
        return true
      } catch (err) {
        if ((err as { name?: string })?.name !== 'AbortError') {
          setError(err instanceof Error ? err.message : String(err))
          setLocalMessages((current) =>
            current.map((msg) =>
              msg.id === assistantId ? { ...msg, status: 'failed' } : msg,
            ),
          )
        }
        return false
      } finally {
        abortRef.current = null
        setIsStreaming(false)
        setPendingPermissions([])
      }
    },
    [binding, isStreaming, onTurnFinished, setLocalMessages, syncSessionTitle, workspaceId],
  )

  const cancel = useCallback(async () => {
    if (!binding) return
    abortRef.current?.abort()
    try {
      await cancelACPPrompt(binding.chat_session_id)
    } catch {
      // Stream abort already notifies server disconnect.
    }
  }, [binding])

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
    isStreaming,
    attaching,
    attachingAgentId,
    error,
    pendingPermissions,
    attach,
    detach,
    updateConfig,
    sendPrompt,
    cancel,
    resolvePermission,
  }
}
