import { expect, it } from 'vitest'
import { streamTextEpoch } from '@/lib/stream-text-epoch'
import type { Message, MessagePart } from '@/types/sessions'
import { applyStreamUpdates } from './chat-stream-updates'

const text = (id: string, content: string) => ({ id, type: 'text', content, status: 'streaming', data: {} } as MessagePart)
const delta = (id: string, value: string) => ({
  type: 'part.delta', part: { id, type: 'text', status: 'streaming', content_delta: value },
})

it('retains the retry cause through start, replay, exhaustion and terminal trace replacement', () => {
  const original = { parts: [], provider_trace: {} } as unknown as Message
  const budget = { attempt_no: 2, max_retries: 1, max_attempts: null }
  const details = { error_category: 'upstream_transport', error_message: 'connection lost', backoff_ms: 0 }
  const scheduled = { type: 'provider.retry.scheduled', payload: { ...budget, ...details } }
  const started = { type: 'provider.retry.started', payload: budget }
  const retrying = applyStreamUpdates(original, [scheduled, started, started])
  const expected = { attempt_no: 2, max_retries: 1, ...details, phase: 'started' }
  expect(retrying.provider_trace?.retry_attempts).toEqual([expected])
  const exhausted = applyStreamUpdates(retrying, [{ event: 'provider.retry.exhausted', ...budget }])
  expect(exhausted.provider_trace?.retry_attempts).toEqual([{ ...expected, phase: 'exhausted' }])
  const completed = applyStreamUpdates(retrying, [{ type: 'message.completed', provider_trace: { attempts: 2 } }])
  expect(completed.provider_trace).toEqual({ attempts: 2, retry_attempts: [expected] })
  expect(original.provider_trace).toEqual({})
})

it('replays batched updates like individual events without mutating old or final snapshots', () => {
  const optimistic = { ...text('temp', 'placeholder'), data: { optimistic: true } }
  const original = { parts: [optimistic, text('a', 'earlier'), text('b', 'old')], provider_trace: {} } as Message
  const final = [text('b', 'final'), text('a', 'answer')]
  const events = [
    delta('b', '1'), delta('x', '2'), delta('x', '3'), delta('b', '4'),
    { type: 'part.created', part: { id: 'image', type: 'image', status: 'completed' } },
    delta('b', '5'), delta('a', '6'),
    { type: 'part.replaced', part: text('a', '') }, delta('a', '7'),
    { type: 'message.completed', payload: { answer_parts: final } }, delta('b', '8'),
  ]
  const before = structuredClone({ original, events })
  for (const length of [9, events.length]) {
    const batch = events.slice(0, length)
    const single = batch.reduce((msg, event) => applyStreamUpdates(msg, [event]), original)
    expect(applyStreamUpdates(original, batch)).toEqual(single)
  }
  expect({ original, events }).toEqual(before)
})

it('keeps the append epoch across a burst, but resets it on a full replacement', () => {
  const seed = applyStreamUpdates({ parts: [] } as unknown as Message, [delta('a', 'start')])
  const updates = Array.from({ length: 500 }, () => delta('a', 'x'))
  const next = applyStreamUpdates(seed, updates)
  expect(next.parts[0].content).toBe('start' + 'x'.repeat(500))
  expect(streamTextEpoch(next.parts[0])).toBe(streamTextEpoch(seed.parts[0]))
  const replaced = applyStreamUpdates(next, [{ type: 'part.replaced', part: text('a', '') }, ...updates])
  expect(replaced.parts[0].content).toBe('x'.repeat(500))
  expect(streamTextEpoch(replaced.parts[0])).not.toBe(streamTextEpoch(next.parts[0]))
})
