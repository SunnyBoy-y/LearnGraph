import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { apiClient } from '@/api/client'
import { TooltipProvider } from '@/components/ui/tooltip'
import { createTestQueryClient } from '@/test/render'
import { ChatCanvasPage } from './chat-pages'

vi.mock('@/features/auth/auth-context-value', () => ({
  useAuth: () => ({ workspaceId: 'test-workspace', effectivePermissions: [] }),
}))
vi.mock('@/api/acp', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/acp')>(),
  getACPSessionBinding: vi.fn(async () => null),
}))

afterEach(() => vi.restoreAllMocks())

it('applies once and keeps the active proposal keyboard history after refreshing the message', async () => {
  const session = { id: crypto.randomUUID(), workspace_id: 'test-workspace', title: '力学', status: 'active',
    memory_enabled: true, model_snapshot: {}, context_capsule: {} }
  const path = `/sessions/${session.id}`
  const proposal = `${path}/graph-change-sets/d`
  const counts = { nodes: 1, edges: 0, materials: 0 }
  const base = { workspace_id: session.workspace_id, session_id: session.id, status: 'completed',
    version: 1, provider_trace: {}, created_at: '2026-12-22T01:00:00Z' }
  const request = { ...base, id: 'ask', role: 'user', content: '修改图谱',
    parts: [{ id: 'ask-text', type: 'text', status: 'completed', content: '修改图谱' }] }
  let status = 'proposed', revision = 9
  function messages() {
    const component = { component_type: 'graph_update_proposal', schema_version: '1.0',
      allowed_events: status === 'proposed' ? ['confirm', 'reject'] : [status === 'confirmed' ? 'undo' : 'redo'],
      props: { proposal_id: 'd', session_id: session.id, mode: 'update', goal_id: 'goal', graph_id: 'g', title: '力学',
        summary: '修订定义', nodes: [], edges: [], status, confirmation_required: status === 'proposed' } }
    const answer = { ...base, id: 'answer', role: 'assistant', parent_message_id: request.id, content: '',
      parts: [{ id: 'proposal', type: 'component', status: 'completed', data: component }] }
    return { items: [request, answer], has_more_before: false, total_count: 2, oldest_id: request.id, newest_id: answer.id }
  }
  vi.spyOn(apiClient, 'get').mockImplementation(async url => {
    if (url === '/sessions') return [session]
    if (url === path) return session
    if (url === `${path}/messages`) return messages()
    if (url.startsWith(`${proposal}/review?`)) return {
      id: 'd', session_id: session.id, graph_id: 'g', mode: 'update', title: '力学', summary: '修订定义', status, version: 3,
      batches: 1, ignored: [], excluded: [], base_revision: 9, current_revision: revision, active: counts, total: counts,
      conflicts: {}, can_undo: status === 'confirmed', can_redo: status === 'undone', start: 0, rows: [],
    }
    return []
  })
  vi.spyOn(apiClient, 'getConditional').mockImplementation((async (url: string) => ({
    notModified: false, etag: null, data: await apiClient.get(url),
  })) as typeof apiClient.getConditional)
  const post = vi.spyOn(apiClient, 'post').mockImplementation(async url => {
    if (!url.startsWith(proposal)) throw new Error(`Unexpected write: ${url}`)
    status = url.includes('/undo?') ? 'undone' : 'confirmed'
    revision++
    return { id: 'd', graph_id: 'g', mode: 'update', status, confirmed_revision: status === 'confirmed' ? revision : null }
  })
  const router = createMemoryRouter([{ path: '/w/:workspaceId/chat/:sessionId', element: <ChatCanvasPage /> }],
    { initialEntries: [`/w/test-workspace/chat/${session.id}`] })
  render(<QueryClientProvider client={createTestQueryClient()}><TooltipProvider><RouterProvider router={router} /></TooltipProvider></QueryClientProvider>)
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '确认全部 1 项' }))
  const ready = (name: string) => waitFor(() => expect(screen.getByRole('button', { name })).toBeEnabled())
  await ready('撤销')
  await user.keyboard('{Control>}z{/Control}')
  await ready('重做')
  await user.keyboard('{Control>}y{/Control}')
  await ready('撤销')
  expect(post.mock.calls.map(([url]) => url)).toEqual([
    `${proposal}/confirm?version=3`, `${proposal}/undo?revision=10`, `${proposal}/redo?revision=11`,
  ])
})
