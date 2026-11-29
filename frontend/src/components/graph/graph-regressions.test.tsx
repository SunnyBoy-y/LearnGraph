import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { buildKnowledgeTreeHierarchy, buildKnowledgeTreeLayout, buildSpatialLayout, getKnowledgeGraphTreeDepths, FREE_NODE_W, FREE_NODE_H } from './knowledge-graph-layout'
import { KnowledgeGraph, type KnowledgeNode } from './knowledge-graph'
import type { Edge } from '@xyflow/react'

const capture = vi.hoisted(() => ({props: null as any}))
vi.mock('@xyflow/react', () => ({
  ReactFlow: (props: any) => {capture.props = props; return <div data-testid="flow" />},
  Background: () => null, Controls: () => null, MiniMap: () => null, Handle: () => null, BaseEdge: () => null,
  Position: {Top: 'top', Bottom: 'bottom', Left: 'left', Right: 'right'},
  BackgroundVariant: {Dots: 'dots'}, applyNodeChanges: (_changes: unknown, nodes: unknown) => nodes,
}))
function graph(count: number, chain = false) {
  const nodes = Array.from({length: count}, (_, index) => ({id: String(index), type: 'knowledge', position: {x: 0, y: 0}, data: {label: `节点${index}`, root: index === 0}})) as KnowledgeNode[]
  const edges: Edge[] = nodes.slice(1).map((node, index) => ({id: `edge-${node.id}`, source: chain ? String(index) : '0', target: node.id, data: {relation: 'contains'}}))
  return {nodes, edges}
}

describe('graph layout regression', () => {
  it.each([12, 24, 60])('keeps %i sibling cards non-overlapping', count => {
    const g = graph(count + 1); const positions = buildSpatialLayout(g.nodes, g.edges)
    for (let i = 0; i <= count; i++) for (let j = i + 1; j <= count; j++) {
      const a = positions[String(i)]!, b = positions[String(j)]!
      expect(Math.abs(a.x - b.x) >= FREE_NODE_W || Math.abs(a.y - b.y) >= FREE_NODE_H).toBe(true)
    }
  })
  it('keeps adjacent dense depth rings separated', () => {
    const g = graph(61); g.edges.forEach((edge, index) => {if (index >= 30) edge.source = '1'})
    const positions = buildSpatialLayout(g.nodes, g.edges)
    for (let i = 0; i < 61; i++) for (let j = i + 1; j < 61; j++) {
      const a = positions[String(i)]!, b = positions[String(j)]!
      expect(Math.abs(a.x - b.x) >= FREE_NODE_W || Math.abs(a.y - b.y) >= FREE_NODE_H).toBe(true)
    }
  })
  it('computes a deep chain without calling recursive geometry', () => {
    const g = graph(10_000, true); const depths = getKnowledgeGraphTreeDepths(g.nodes, g.edges)
    expect(depths.size).toBe(10_000); expect(depths.get('9999')).toBe(9999)
  })
  it('matches existing tree depths including disconnected nodes', () => {
    const g = graph(20, true); g.edges = g.edges.filter(edge => edge.target !== '15')
    expect(Object.fromEntries(getKnowledgeGraphTreeDepths(g.nodes, g.edges))).toEqual(buildKnowledgeTreeLayout(g.nodes, g.edges).depths)
  })
  it('still rejects cycles and multiple parents after hierarchy optimization', () => {
    const g = graph(4, true); g.nodes[0]!.data.root = false
    g.edges.push({id: 'cycle', source: '3', target: '0'}, {id: 'duplicate', source: '0', target: '2'})
    const h = buildKnowledgeTreeHierarchy(g.nodes, g.edges)
    for (const node of g.nodes) {const seen = new Set<string>(); let id: string | undefined = node.id; while (id) {expect(seen.has(id)).toBe(false); seen.add(id); id = h.parentByChild.get(id)}}
  })
})

describe('graph rendering regression', () => {
  it('fits the whole graph even with a selected learning node and keeps selection in overview', async () => {
    const g = graph(30, true)
    const flow = { getZoom: () => .12, getNode: (id: string) => capture.props.nodes.find((node: KnowledgeNode) => node.id === id), getNodes: () => capture.props.nodes, fitView: vi.fn(), setCenter: vi.fn(), fitBounds: vi.fn() }
    const ui = render(<KnowledgeGraph {...g} compact layout="tree" initialFit="view" selectedId="15" minimumZoom={.01} toolbarMode="minimal" />)
    act(() => capture.props.onInit(flow))
    await waitFor(() => expect(flow.fitView).toHaveBeenCalled())
    expect(flow.setCenter).not.toHaveBeenCalled()
    expect(capture.props.fitView).toBe(true)
    expect(capture.props.nodes).toHaveLength(30)
    ui.rerender(<KnowledgeGraph {...g} compact layout="tree" initialFit="view" selectedId="29" minimumZoom={.01} toolbarMode="minimal" />)
    await waitFor(() => expect(capture.props.nodes.find((node: KnowledgeNode) => node.id === '29')?.selected).toBe(true))
    expect(flow.setCenter).not.toHaveBeenCalled()
    const fits = flow.fitView.mock.calls.length
    act(() => capture.props.onMove({ type: 'wheel' }, { zoom: 1 }))
    fireEvent.click(ui.getByRole('button', { name: '适应完整图谱' }))
    expect(flow.fitView).toHaveBeenCalledTimes(fits + 1)
    expect(flow.setCenter).not.toHaveBeenCalled()
  })

  it('refits the full overview on resize instead of centering the selected node', () => {
    const observers: { callback: ResizeObserverCallback; active: boolean }[] = []
    vi.stubGlobal('ResizeObserver', class {
      entry: typeof observers[number]
      constructor(callback: ResizeObserverCallback) { this.entry = { callback, active: true }; observers.push(this.entry) }
      observe() {}
      disconnect() { this.entry.active = false }
    })
    vi.useFakeTimers()
    const frames = new Map<number, FrameRequestCallback>()
    let sequence = 0
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.set(++sequence, callback); return sequence })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id) })
    let ui: ReturnType<typeof render> | undefined
    try {
      const g = graph(20)
      const flow = { getZoom: () => .2, getNode: (id: string) => capture.props.nodes.find((node: KnowledgeNode) => node.id === id), getNodes: () => capture.props.nodes, fitView: vi.fn(), setCenter: vi.fn() }
      ui = render(<KnowledgeGraph {...g} compact layout="tree" initialFit="view" selectedId="1" minimumZoom={.01} />)
      act(() => capture.props.onInit(flow))
      act(() => vi.advanceTimersByTime(0))
      flow.fitView.mockClear()
      act(() => observers.filter(observer => observer.active).forEach(observer => observer.callback(
        [{ contentRect: { width: 360, height: 600 } } as ResizeObserverEntry], {} as ResizeObserver,
      )))
      act(() => vi.advanceTimersByTime(120))
      act(() => { frames.forEach(frame => frame(120)); frames.clear() })
      expect(flow.fitView).toHaveBeenCalledTimes(1)
      expect(flow.setCenter).not.toHaveBeenCalled()
    } finally {
      ui?.unmount()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it.each(['camera', 'node'])('cancels a queued resize frame when the learner moves the %s first', (target) => {
    const observers: { callback: ResizeObserverCallback; active: boolean }[] = []
    vi.stubGlobal('ResizeObserver', class {
      entry: typeof observers[number]
      constructor(callback: ResizeObserverCallback) { this.entry = { callback, active: true }; observers.push(this.entry) }
      observe() {}
      disconnect() { this.entry.active = false }
    })
    vi.useFakeTimers()
    const frames = new Map<number, FrameRequestCallback>()
    let sequence = 0
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { frames.set(++sequence, callback); return sequence })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id) })
    try {
      const g = graph(3)
      const flow = { getZoom: () => 1, getNodes: () => capture.props.nodes, fitView: vi.fn(), setCenter: vi.fn(), fitBounds: vi.fn() }
      const ui = render(<KnowledgeGraph {...g} layout="tree" interactive initialFit="focus" />)
      act(() => capture.props.onInit(flow))
      act(() => observers.filter(observer => observer.active).forEach(observer => observer.callback(
        [{ contentRect: { width: 640, height: 480 } } as ResizeObserverEntry], {} as ResizeObserver,
      )))
      act(() => vi.advanceTimersByTime(120))
      expect(frames.size).toBeGreaterThan(0)
      act(() => target === 'camera'
        ? capture.props.onMove({ type: 'wheel' }, { zoom: .8 })
        : capture.props.onNodeDragStart({ type: 'pointermove' }, g.nodes[1]))
      act(() => { frames.forEach(frame => frame(120)); frames.clear() })
      expect(flow.fitView).not.toHaveBeenCalled()
      expect(flow.setCenter).not.toHaveBeenCalled()
      ui.unmount()
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('reveals a new relation without reframing a viewport the learner moved', async () => {
    const g = graph(3)
    const flow = { getZoom: () => 1, getNodes: () => capture.props.nodes, fitView: vi.fn(), setCenter: vi.fn(), fitBounds: vi.fn() }
    const view = render(<KnowledgeGraph {...g} layout="tree" interactive initialFit="view" />)
    act(() => capture.props.onInit(flow))
    await waitFor(() => expect(flow.fitView).toHaveBeenCalled())
    act(() => capture.props.onMove({ type: 'pointermove' }, { zoom: .8 }))
    const previousFits = flow.fitView.mock.calls.length
    const nextNode = { id: 'new', type: 'knowledge', position: { x: 0, y: 0 }, data: { label: '新节点' } } as KnowledgeNode
    view.rerender(<KnowledgeGraph nodes={[...g.nodes, nextNode]} edges={[...g.edges, { id: 'new-edge', source: '1', target: 'new', data: { relation: 'contains' } }]} layout="tree" interactive initialFit="view" />)
    await waitFor(() => expect(capture.props.nodes.find((node: KnowledgeNode) => node.id === 'new')?.className).toContain('graph-relation-target'))
    expect(capture.props.edges.filter((edge: Edge) => edge.target === 'new').map((edge: Edge) => ({ source: edge.source, target: edge.target, feedback: edge.className?.includes('graph-relation-arrive') }))).toContainEqual({ source: '1', target: 'new', feedback: true })
    expect(flow.fitView).toHaveBeenCalledTimes(previousFits)
    expect(flow.setCenter).not.toHaveBeenCalled()
  })
  it('preserves non-root topology when switching to spatial layout', async () => {
    const g = graph(4, true)
    render(<KnowledgeGraph {...g} layout="spatial" interactive initialFit="focus" />)
    await waitFor(() => expect(capture.props.nodes.find((node: KnowledgeNode) => node.id === '3')?.data.depth).toBe(3))
  })
  it('updates actual zoom percentage within the same LOD tier', async () => {
    const g = graph(4); const ui = render(<KnowledgeGraph {...g} layout="tree" interactive initialFit="focus" showZoomControls />)
    act(() => capture.props.onMove({}, {zoom: 1.8}))
    act(() => capture.props.onMove({}, {zoom: 1.2}))
    await waitFor(() => expect(ui.container.textContent).toContain('120%'))
  })
  it('keeps unchanged node references when selection moves between siblings', async () => {
    const g = graph(5); const ui = render(<KnowledgeGraph {...g} layout="tree" interactive initialFit="focus" selectedId="1" />)
    await waitFor(() => expect(capture.props.nodes.find((node: KnowledgeNode) => node.id === '1')?.selected).toBe(true))
    const previous = capture.props.nodes.find((node: KnowledgeNode) => node.id === '4')
    ui.rerender(<KnowledgeGraph {...g} layout="tree" interactive initialFit="focus" selectedId="2" />)
    await waitFor(() => expect(capture.props.nodes.find((node: KnowledgeNode) => node.id === '2')?.selected).toBe(true))
    expect(capture.props.nodes.find((node: KnowledgeNode) => node.id === '4')).toBe(previous)
  })
  it('previews a clicked node without starting a study or binding action', () => {
    const g = graph(3)
    const onSelect = vi.fn()
    const onStudy = vi.fn()
    render(<KnowledgeGraph {...g} layout="tree" interactive selectedId="1" onSelect={onSelect} onStudy={onStudy} />)
    act(() => capture.props.onNodeClick({}, capture.props.nodes.find((node: KnowledgeNode) => node.id === '2')))
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: '2' }))
    expect(onStudy).not.toHaveBeenCalled()
  })
  it('keeps the camera still when a learner selects another node', async () => {
    const g = graph(4)
    const flow = {
      getZoom: () => 1,
      getNode: (id: string) => capture.props.nodes.find((node: KnowledgeNode) => node.id === id),
      getNodes: () => capture.props.nodes,
      setCenter: vi.fn(),
      fitView: vi.fn(),
      fitBounds: vi.fn(),
    }
    render(<KnowledgeGraph {...g} layout="tree" interactive initialFit="focus" selectedId="1" />)
    act(() => capture.props.onInit(flow))
    await waitFor(() => expect(flow.setCenter).toHaveBeenCalledTimes(1))
    act(() => capture.props.onNodeClick({}, capture.props.nodes.find((node: KnowledgeNode) => node.id === '2')))
    await waitFor(() => expect(capture.props.nodes.find((node: KnowledgeNode) => node.id === '2')?.selected).toBe(true))
    expect(flow.setCenter).toHaveBeenCalledTimes(1)
  })
  it('reveals a collapsed descendant above the current depth limit before focusing', async () => {
    const g = graph(4, true); let api: any; const onCanvasApi = (value: unknown) => {api = value}
    const flow = {getZoom: () => 1, getViewport: () => ({x: 0, y: 0, zoom: 1}), getNode: (id: string) => capture.props.nodes.find((node: KnowledgeNode) => node.id === id), getNodes: () => capture.props.nodes, setCenter: vi.fn(), fitView: vi.fn(), fitBounds: vi.fn()}
    render(<KnowledgeGraph {...g} layout="tree" interactive initialFit="focus" collapsedIds={['0']} maxDepth={0} onCanvasApi={onCanvasApi} />)
    act(() => capture.props.onInit(flow))
    act(() => api.focusNode('3'))
    await waitFor(() => expect(capture.props.nodes.some((node: KnowledgeNode) => node.id === '3')).toBe(true))
    await waitFor(() => expect(flow.setCenter).toHaveBeenCalled())
  })

  it('surfaces cross-node relations on selection and on-demand toggle without extra views', async () => {
    const g = graph(4)
    g.edges.push({ id: 'cross-1-3', source: '1', target: '3', data: { relation: 'prerequisite' } })
    const ui = render(
      <KnowledgeGraph {...g} layout="tree" allowLayoutSwitch={false} interactive showZoomControls />,
    )
    // No separate layout switcher buttons in unified tree mode.
    expect(ui.queryByRole('button', { name: '空间布局' })).toBeNull()
    expect(ui.queryByRole('button', { name: '平铺布局' })).toBeNull()
    // Cross edge hidden by default when no node is selected.
    expect(capture.props.edges.some((edge: Edge) => edge.type === 'crossRelation')).toBe(false)

    // Selecting an incident node reveals its cross-node relation.
    ui.rerender(
      <KnowledgeGraph {...g} layout="tree" allowLayoutSwitch={false} interactive selectedId="1" showZoomControls />,
    )
    await waitFor(() =>
      expect(capture.props.edges.some((edge: Edge) => edge.id === 'cross-cross-1-3' && edge.type === 'crossRelation')).toBe(true),
    )

    // Deselecting hides it again; clicking the toolbar toggle shows all cross-node relations on demand.
    ui.rerender(
      <KnowledgeGraph {...g} layout="tree" allowLayoutSwitch={false} interactive showZoomControls />,
    )
    await waitFor(() => expect(capture.props.edges.some((edge: Edge) => edge.type === 'crossRelation')).toBe(false))
    fireEvent.click(ui.getByRole('button', { name: '显示全部跨节点关联' }))
    await waitFor(() => expect(capture.props.edges.some((edge: Edge) => edge.type === 'crossRelation')).toBe(true))
  })
})
