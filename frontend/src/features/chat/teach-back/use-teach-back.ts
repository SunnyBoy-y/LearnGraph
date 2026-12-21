import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiClient } from '@/api/client'
import { workspaceQueryKey } from '@/lib/query-keys'
import type { Message } from '@/types/sessions'

export type Topic = {
  id: string
  title: string
  status: 'new' | 'explaining' | 'evaluated'
  attempt_id?: string
  attempt: number
  hint_level: number
  last_score?: number
  answers?: number
  suggest?: boolean
}
export type Mark = {
  type: 'correct' | 'incorrect' | 'corrected' | 'imprecise'
  quote: string
  explanation: string
  message_id: string
  start: number
  end: number
}
export type Report = {
  points?: string[]
  score: number
  previous?: number
  annotations: Mark[]
  comments: string[]
  missing: string[]
  suggestion: string
  hints: number
  turns: number
}
export type Citation = {
  key?: string
  kind?: string
  page?: number
  region?: number[]
  effect?: string
  span?: number[]
  version?: number
  revision?: string
  label: string
  session_id?: string
  message_id?: string
  file_id?: string
  chunk_id?: string
}
export type Stage = { kind: 'step' | 'summary'; text: string }
type Meta = {
  topic_id?: string
  attempt_id?: string
  event: string
  report?: Report
  citations?: Citation[]
  process?: Stage[]
  duration?: number
  diagram?: string
}
type StreamEvent =
  | { type: 'step' | 'summary' | 'text'; value: string }
  | { type: 'snapshot'; value: Snapshot }
  | { type: 'message.failed'; payload: { error: { message: string } } }
export function metadata(m: Message) {
  return m.parts.find((p) => p.data?.teach_back)?.data?.teach_back as Meta | undefined
}
export type Snapshot = {
  state: {
    revision: number
    topics: Topic[]
    active_topic_id?: string
    undo?: unknown
    phase?: string
    last_request?: string
    summary?: string
    source_session_id?: string
    instruction?: string
    file_ids: string[]
    files?: { id: string; name: string }[]
    pages?: number[]
  }
  messages: Message[]
}
export type Operation =
  | { kind: 'prepare'; content?: string; file_ids?: string[]; refresh?: boolean }
  | { kind: 'topics'; items?: { id?: string; title: string }[]; undo?: boolean }
  | {
      kind: 'turn'
      action: 'start' | 'next' | 'explain' | 'hint' | 'retry' | 'rephrase' | 'finish'
      topic_id: string
      content?: string
    }

export function useTeachBack(
  workspaceId: string,
  id: string,
  preferences: object,
  onRunning?: (v: boolean) => void,
) {
  const client = useQueryClient()
  const key = workspaceQueryKey(workspaceId, 'teach-back', id)
  const url = `/sessions/${encodeURIComponent(id)}/teach-back`
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => apiClient.get<Snapshot>(url, { signal }),
    refetchOnWindowFocus: false,
    retry: false,
  })
  const running = useRef(false)
  const notify = useRef(onRunning)
  notify.current = onRunning
  const [pending, setPending] = useState<Operation>()
  const [steps, setSteps] = useState<Stage[]>([])
  const [reply, setReply] = useState('')
  const [failure, setFailure] = useState<{ message: string; op: Operation; request: string; revision: number }>()
  const perform = useCallback(
    async (op: Operation, request = crypto.randomUUID() as string) => {
      const data = client.getQueryData<Snapshot>(key)
      if (!data || running.current) return false
      running.current = true
      notify.current?.(true)
      setPending(op)
      setSteps([])
      setReply('')
      setFailure(undefined)
      const { kind, ...body } = op
      const payload = { ...preferences, ...body, revision: data.state.revision, request_id: request }
      const options = { timeoutMs: 300000 }
      try {
        await client.cancelQueries({ queryKey: key })
        let next: Snapshot | undefined
        if (kind === 'topics') next = await apiClient.patch<Snapshot>(url + '/topics', payload, options)
        else {
          const stream = apiClient.postSse<StreamEvent, typeof payload>(url + '/stream', payload, options)
          let output = '',
            shown = 0
          const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
          function typeNext() {
            if (shown === output.length) return
            const end = shown + Math.max(1, Math.ceil((output.length - shown) / 14))
            shown = reduced
              ? output.length
              : Math.min(output.length, end + Number(/[\uD800-\uDBFF]/.test(output.charAt(end - 1))))
            setReply(output.slice(0, shown))
          }
          const timer = window.setInterval(typeNext, 24)
          try {
            for await (const { data: event } of stream) {
              if (event.type === 'message.failed') throw new Error(event.payload.error.message)
              if (event.type === 'snapshot') next = event.value
              if (event.type === 'text') output += event.value
              if (event.type === 'step') {
                if (output) {
                  output = ''
                  shown = 0
                  setReply('')
                }
                setSteps((prev) => [...prev, { kind: 'step', text: event.value }])
              }
              if (event.type === 'summary')
                setSteps((prev) =>
                  prev.at(-1)?.kind === 'summary'
                    ? [...prev.slice(0, -1), { kind: 'summary', text: prev.at(-1)!.text + event.value }]
                    : [...prev, { kind: 'summary', text: event.value }],
                )
            }
            if (!next) throw new Error('讲解连接中断，请重试。')
            const until = Date.now() + 700
            while (shown < output.length && Date.now() < until && !document.hidden)
              await new Promise((r) => setTimeout(r, 24))
          } finally {
            window.clearInterval(timer)
          }
        }
        client.setQueryData(key, next)
        return true
      } catch (e) {
        await client.invalidateQueries({ queryKey: key })
        const latest = client.getQueryData<Snapshot>(key)
        if (latest?.state.last_request === request) return true
        setFailure({
          message: e instanceof Error ? e.message : String(e),
          op,
          request,
          revision: data.state.revision,
        })
        return false
      } finally {
        running.current = false
        setSteps([])
        setReply('')
        setPending(undefined)
        notify.current?.(false)
      }
    },
    [client, key, preferences, url],
  )
  useEffect(
    () => () => {
      if (running.current) notify.current?.(false)
    },
    [],
  )
  return { query, pending, perform, failure, steps, reply }
}
