import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { apiClient } from '@/api/client'
import type { Session } from '@/types/sessions'
import { Annotations } from './teach-back-evaluation'
import { References } from './teach-back-material'
import { requestsTeachBack, TeachBackRail } from './teach-back-rail'
import type { Snapshot } from './use-teach-back'

vi.mock('../use-rail-conversation-model', () => ({
  useRailConversationModel: () => ({
    canSend: true,
    requestPreferences: { model_id: 'test', agent_mode: true },
  }),
}))
vi.mock('../rail-conversation', () => ({
  RailConversationComposer: () => <textarea />,
  RailConversationMessage: () => null,
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('opens source excerpts only on request and keeps masked text hidden', async () => {
  const get = vi
    .spyOn(apiClient, 'get')
    .mockResolvedValue({ excerpt: '正确答案', before: '这里应填', after: '。', line: 1 })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <References
        workspaceId="ws"
        sessionId="s"
        messageId="m"
        citations={[
          { session_id: 'main', label: '主会话' },
          { key: 'c:1', label: '课堂笔记', kind: 'quote', effect: 'mask' },
        ]}
      />
    </QueryClientProvider>,
  )
  expect(get).not.toHaveBeenCalled()
  expect(screen.queryByText('主会话')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '课堂笔记' }))
  expect(await screen.findByText(/这里应填/)).toBeVisible()
  expect(screen.queryByText(/正确答案/)).toBeNull()
  expect(get.mock.calls[0][0]).toBe('/sessions/s/teach-back/material/m/1')
})

it('recognizes explicit invitations without redirecting ordinary chat about the feature', () => {
  for (const text of ['换我来讲', '现在我来教你，限定前35页', '读完了。换我来讲一下！']) {
    expect(requestsTeachBack(text)).toBe(true)
  }
  for (const text of ['帮我解释换我来讲', '不要换我来讲', '“我来教你”是什么意思？']) {
    expect(requestsTeachBack(text)).toBe(false)
  }
})

it('only requests evaluation on explicit finish and stops at three hints', async () => {
  const data: Snapshot = {
    state: {
      revision: 3,
      active_topic_id: 'topic',
      file_ids: [],
      topics: [
        {
          id: 'topic',
          title: 'TCP',
          status: 'explaining',
          attempt_id: 'attempt',
          attempt: 1,
          answers: 1,
          suggest: true,
          hint_level: 3,
        },
      ],
    },
    messages: [],
  }
  vi.spyOn(apiClient, 'get').mockResolvedValue(data)
  const post = vi.spyOn(apiClient, 'postSse').mockImplementation(async function* () {
    yield { event: 'teach_back', rawData: '', data: { type: 'snapshot', value: data } }
  })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeachBackRail workspaceId="ws" session={{ id: 'practice', status: 'active' } as Session} />
    </QueryClientProvider>,
  )
  expect(await screen.findByText('想听听我的评价吗？')).toBeVisible()
  expect(screen.getByRole('button', { name: /给点提示/ })).toBeDisabled()
  expect(post).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '我讲完了' }))
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
  expect(post.mock.calls[0][1]).toEqual({
    topic_id: 'topic',
    action: 'finish',
    revision: 3,
    model_id: 'test',
    request_id: expect.any(String),
  })
})

it('anchors annotations by Unicode characters and skips mismatched quotes', () => {
  const mark = { type: 'correct' as const, start: 1, end: 3, quote: '加权', explanation: '解释', message_id: '1' }
  render(<Annotations text="𠮷加权求和" marks={[mark, { ...mark, start: 3, end: 5 }]} />)
  fireEvent.click(screen.getByRole('button', { name: /加权/ }))
  expect(screen.getByText('正确 · 解释')).toBeVisible()
})
