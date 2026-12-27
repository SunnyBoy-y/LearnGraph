import { describe, expect, it } from 'vitest'
import { graphLayoutFixture } from '@/test/fixtures/graph-layout'
import { buildKnowledgeTreeLayout, buildSpatialLayout } from './knowledge-graph-layout'

describe('production graph acceptance fixtures', () => {
  it.each([7, 20, 50, 100])('lays out all %i nodes, including disconnected and cyclic input', count => {
    const { nodes, edges } = graphLayoutFixture(count)
    const tree = buildKnowledgeTreeLayout(nodes, edges)
    expect(tree.items.map(item => item.id).sort()).toEqual(nodes.map(node => node.id).sort())
    for (const item of tree.items) {
      expect(Number.isFinite(item.x) && Number.isFinite(item.y)).toBe(true)
      expect(item.width).toBeGreaterThan(0)
      expect(item.height).toBeGreaterThan(0)
    }
    for (let index = 0; index < tree.items.length; index++) {
      const left = tree.items[index]!
      for (const right of tree.items.slice(index + 1)) {
        const overlaps = Math.abs(left.x - right.x) < (left.width + right.width) / 2
          && Math.abs(left.y - right.y) < (left.height + right.height) / 2
        expect(overlaps, `${left.id} overlaps ${right.id}`).toBe(false)
      }
    }
    const spatial = buildSpatialLayout(nodes, edges)
    expect(Object.keys(spatial).sort()).toEqual(nodes.map(node => node.id).sort())
    for (const position of Object.values(spatial)) {
      expect(Number.isFinite(position.x) && Number.isFinite(position.y)).toBe(true)
    }
  })
})
