import type { PropsWithChildren } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import * as api from '@/api'
import * as knowledge from '@/api/knowledge'
import { createTestQueryClient } from '@/test/render'
import type { Graph } from '@/types/graphs'
import { DraftCard } from './draft-review'
import { BoundGraphRail } from '@/components/layout/workspace-graph-rails'
import '@/components/graph/knowledge-graph'

// JSDOM has no measured viewport. Keep the real draft overlay, comparison and row selection.
vi.mock('@xyflow/react', async importOriginal => ({
  ...await importOriginal<typeof import('@xyflow/react')>(),
  ReactFlow: ({ children }: PropsWithChildren) => <div>{children}</div>,
  ViewportPortal: ({ children }: PropsWithChildren) => <>{children}</>,
  Background: () => null,
}))

afterEach(() => vi.restoreAllMocks())

const graph: Graph = {
  id: 'g', goal_id: 'goal', workspace_id: 'w', title: '物理', status: 'published', revision: 9, published_at: null,
  nodes: ['振子', '回路'].map((label, i) => ({
    id: String(i), graph_id: 'g', workspace_id: 'w', node_type: i ? 'concept' : 'root', label, description: '',
    external_concept_id: null, target_weight: 1, mastery_stars: 0, retrieval_state: 'unlearned', evidence_state: 'none', attention_state: 'normal',
  })),
  edges: [{ id: 'old', graph_id: 'g', workspace_id: 'w', source_node_id: '0', target_node_id: '1', relation: 'prerequisite' }],
}
const counts = { nodes: 1, edges: 1, materials: 0 }
const draft: knowledge.DraftReview = {
  id: 'd', session_id: 's', graph_id: 'g', mode: 'update', title: '物理', summary: '跨章联系', status: 'proposed',
  version: 2, batches: 1, ignored: [], excluded: [], base_revision: 9, current_revision: 9,
  active: counts, total: counts, conflicts: {}, can_undo: false, start: 0,
  rows: [
    { group: 'nodes', index: 0, key: 'nodes:0', labels: ['回路'], change: { node_id: '1', label: 'LC 回路', rationale: '补充类型' }, sources: [] },
    { group: 'edges', index: 0, key: 'edges:0', labels: ['振子', '回路'], change: { relation: 'analogy', previous_relation: 'prerequisite', rationale: '方程对应' }, sources: [] },
  ],
  overlay: {
    nodes: [{ id: '1', key: 'nodes:0', label: 'LC 回路', added: false }],
    edges: [{ key: 'edges:0', source: '0', target: '1', relation: 'analogy', previous_relation: 'prerequisite', replace_edge_id: 'old' }],
  },
}

function Destination() {
  const { pathname, search } = useLocation()
  return <output>{pathname}{search}</output>
}

async function openDetails(revision = 9, session = 's') {
  const decide = vi.fn()
  vi.spyOn(api, 'getGraph').mockResolvedValue({ ...graph, revision })
  vi.spyOn(api, 'listNodeQuestions').mockResolvedValue([])
  vi.spyOn(knowledge, 'readRelations').mockResolvedValue([])
  render(<QueryClientProvider client={createTestQueryClient()}><MemoryRouter initialEntries={['/w/w/chat/s']}>
    <Routes><Route path="/w/:workspaceId/chat/:sessionId" element={<>
      <DraftCard session="s" id="d" onDecision={decide} allowed={['confirm', 'reject']} />
      <BoundGraphRail workspaceId="w" graphId="g" railVisible sessionId={session} title="物理" />
    </>} /><Route path="/w/:workspaceId/graphs/:graphId" element={<Destination />} /></Routes>
  </MemoryRouter></QueryClientProvider>)
  const canvas = await screen.findByRole('application')
  const trigger = await screen.findByText(/变更明细/)
  fireEvent.click(trigger)
  return { canvas, decide }
}

it('marks the existing graph without opening a second canvas or dialog and applies from the card once', async () => {
  vi.spyOn(knowledge, 'readReview').mockResolvedValue(draft)
  const { canvas, decide } = await openDetails()
  const details = within(screen.getByLabelText('物理 右侧图谱'))
  const removed = await details.findByLabelText('审阅删除先修')
  expect(screen.getByRole('application')).toBe(canvas)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(details.queryByRole('article')).toBeNull()
  fireEvent.click(removed)
  expect(details.getAllByRole('article')).toHaveLength(1)
  expect(details.getByText('方程对应')).toBeVisible()
  expect(details.getByLabelText('审阅新增结构类比')).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(details.getByLabelText('审阅修改节点 LC 回路'))
  expect(details.getByText('补充类型')).toBeVisible()
  expect(details.queryByText('方程对应')).toBeNull()
  fireEvent.click(details.getByLabelText('收起条目'))
  fireEvent.click(details.getByText('原图'))
  expect(details.queryByLabelText('审阅修改节点 LC 回路')).toBeNull()
  fireEvent.click(screen.getByRole('link', { name: '变更明细' }))
  expect(details.getByLabelText('审阅删除先修')).toBeVisible()
  expect(screen.getByRole('application')).toBe(canvas)
  fireEvent.click(details.getByText('采纳后'))
  expect(details.queryByLabelText('审阅删除先修')).toBeNull()
  expect(details.getByLabelText('审阅结构类比')).toBeVisible()
  fireEvent.click(screen.getByText('确认全部 2 项'))
  expect(decide).toHaveBeenCalledExactlyOnceWith('confirm', 2)
})

it('keeps the same graph mounted when a mark resolves to another page', async () => {
  const page = { ...draft, total: { ...counts, nodes: knowledge.reviewPageSize } }
  const read = vi.spyOn(knowledge, 'readReview').mockImplementation(async (_, __, start) =>
    ({ ...page, start, rows: [draft.rows[start ? 1 : 0]] }))
  await openDetails()
  const details = within(screen.getByLabelText('物理 右侧图谱'))
  const mark = await details.findByLabelText('审阅新增结构类比')
  fireEvent.click(mark)
  expect(await details.findByText('方程对应')).toBeVisible()
  expect(read).toHaveBeenLastCalledWith('s', 'd', knowledge.reviewPageSize)
  expect(details.getByLabelText('审阅新增结构类比')).toBe(mark)
  fireEvent.click(details.getByText('全部条目'))
  fireEvent.click(details.getByLabelText('上一页'))
  expect(await details.findByText('补充类型')).toBeVisible()
})

it('keeps restore accessible when all changes are excluded', async () => {
  const ignored = draft.rows.map(row => row.key)
  const read = vi.spyOn(knowledge, 'readReview').mockResolvedValueOnce({ ...draft, ignored, excluded: ignored,
    active: { nodes: 0, edges: 0, materials: 0 }, overlay: { nodes: [], edges: [] } }).mockResolvedValue(draft)
  await openDetails()
  const details = within(await screen.findByRole('dialog'))
  expect(details.queryByRole('application')).toBeNull()
  fireEvent.click(details.getAllByText('恢复')[0])
  expect(await details.findByText('补充类型')).toBeVisible()
  expect(read).toHaveBeenLastCalledWith('s', 'd', 0, { version: 2, group: 'nodes', index: 0, action: 'restore' })
})

it.each([[10, 's'], [9, 'different']] as const)('opens the correct original graph when revision %i or session %s differs', async (revision, session) => {
  vi.spyOn(knowledge, 'readReview').mockResolvedValue(draft)
  await openDetails(revision, session)
  expect(await screen.findByText('/w/w/graphs/g?review=d&session=s')).toBeVisible()
  expect(screen.queryByLabelText('审阅删除先修')).toBeNull()
})
