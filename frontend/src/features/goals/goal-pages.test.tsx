import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

import { apiClient } from '@/api/client'
import { GoalConfirmPage, GraphReviewPage } from './goal-pages'

vi.mock('@/components/graph/knowledge-graph', () => ({ KnowledgeGraph: () => null }))

afterEach(() => vi.restoreAllMocks())

it('confirms a goal, builds the candidate and publishes the reviewed revision', async () => {
  const goal = {
    id: 'goal', title: '概率', status: 'draft', intent: '理解概率', time_limit: '',
    desired_outcome: '解释条件概率', constraints: {}, assumptions: [],
  }
  const graph = {
    id: 'graph', goal_id: goal.id, title: goal.title, status: 'candidate', revision: 4, edges: [],
    nodes: [{ id: 'root', label: '概率', description: '基础', node_type: 'root', target_weight: 50 }],
  }
  const roadmap = { id: 'plan', items: [], status: 'published' }
  const reads = new Map<string, unknown>([
    ['/goals', [goal]], ['/graphs', [graph]], ['/graphs/graph', graph], ['/goals/goal/roadmap', roadmap],
  ])
  vi.spyOn(apiClient, 'get').mockImplementation(async path => {
    if (!reads.has(path)) throw new Error(path)
    return reads.get(path)
  })
  const confirm = vi.spyOn(apiClient, 'put').mockResolvedValue(goal)
  const plan = vi.spyOn(apiClient, 'patch').mockResolvedValue(goal)
  const post = vi.spyOn(apiClient, 'post')
    .mockResolvedValueOnce(graph)
    .mockResolvedValueOnce(roadmap)
    .mockResolvedValueOnce({ status: 'published', graph_id: graph.id })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/w/ws/goals/goal/confirm']}>
        <Routes>
          <Route path="/w/:workspaceId/goals/:goalId/confirm" element={<GoalConfirmPage />} />
          <Route path="/w/:workspaceId/goals/:goalId/graph-review" element={<GraphReviewPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  fireEvent.click(await screen.findByRole('button', { name: /生成初始图谱与路线草稿/ }))
  const publish = await screen.findByRole('button', { name: /单独发布图谱/ })
  expect(confirm).toHaveBeenCalledWith('/goals/goal/confirm', expect.objectContaining({ title: goal.title }))
  expect(plan).toHaveBeenCalledWith('/goals/goal/planning', expect.objectContaining({ target_weight: 50 }))
  expect(confirm).toHaveBeenCalledBefore(plan)
  expect(plan).toHaveBeenCalledBefore(post)
  expect(post.mock.calls).toEqual([
    ['/goals/goal/candidate-graph', { seed_concepts: [] }],
    ['/goals/goal/roadmap/replan'],
  ])
  fireEvent.click(publish)
  await waitFor(() => expect(post).toHaveBeenLastCalledWith('/goals/goal/publish', {
    graph_id: graph.id, expected_revision: graph.revision,
  }))
})
