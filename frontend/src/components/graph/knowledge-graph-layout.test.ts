// 图谱布局纯函数补测（git 旁路：*.test.* 被 .gitignore 忽略，永不入库）
// 覆盖审计发现 F5.1/F5.3 相关：层级构建、环检测、祖先链、深度计算
import { describe, it, expect } from 'vitest'
import {
  buildKnowledgeTreeHierarchy,
  buildKnowledgeTreeLayout,
  getKnowledgeGraphTreeDepths,
  getTreeActivePath,
  countTreeDescendants,
  TREE_MAIN_GAP,
  TREE_NODE_H,
} from './knowledge-graph-layout'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function node(id: string, opts: { root?: boolean } = {}): any {
  return { id, data: { label: id, root: opts.root ?? false } }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function edge(source: string, target: string, relation = 'relates'): any {
  return { id: `${source}-${target}`, source, target, data: { relation } }
}

describe('buildKnowledgeTreeHierarchy', () => {
  it('过滤无效边（不存在的节点/自环）', () => {
    const nodes = [node('a'), node('b')]
    const edges = [edge('a', 'b'), edge('a', 'missing'), edge('a', 'a')]
    const h = buildKnowledgeTreeHierarchy(nodes, edges)
    expect(h.parentByChild.get('b')).toBe('a')
    expect(h.parentByChild.get('missing')).toBeUndefined()
  })

  it('单节点单父：多边时第一个有效父胜出，不重复挂载', () => {
    const nodes = [node('a'), node('b'), node('c')]
    const edges = [edge('a', 'b'), edge('c', 'b')]
    const h = buildKnowledgeTreeHierarchy(nodes, edges)
    expect(h.parentByChild.get('b')).toBe('a')
  })

  it('环检测：父子反向边不会造成环', () => {
    const nodes = [node('a'), node('b')]
    const edges = [edge('a', 'b'), edge('b', 'a')]
    const h = buildKnowledgeTreeHierarchy(nodes, edges)
    // b 只能有一个父；反向边 a<-b 若再挂 a 会成环，应被跳过
    expect(h.parentByChild.get('b')).toBe('a')
    expect(h.parentByChild.get('a')).toBeUndefined()
  })

  it('contains 关系优先于普通关系构成层级', () => {
    const nodes = [node('root'), node('a'), node('b')]
    const edges = [edge('a', 'b'), edge('root', 'a', 'contains')]
    const h = buildKnowledgeTreeHierarchy(nodes, edges)
    expect(h.parentByChild.get('a')).toBe('root')
  })

  it('显式 root 节点不被挂为子节点', () => {
    const nodes = [node('r', { root: true }), node('a')]
    const edges = [edge('a', 'r')]
    const h = buildKnowledgeTreeHierarchy(nodes, edges)
    expect(h.parentByChild.get('r')).toBeUndefined()
  })
})

describe('getKnowledgeGraphTreeDepths / getTreeActivePath / countTreeDescendants', () => {
  it('深度计算：树层级正确', () => {
    const nodes = [node('a'), node('b'), node('c')]
    const edges = [edge('a', 'b'), edge('b', 'c')]
    const depths = getKnowledgeGraphTreeDepths(nodes, edges)
    expect(depths.get('a')).toBe(0)
    expect(depths.get('b')).toBe(1)
    expect(depths.get('c')).toBe(2)
  })

  it('active path：沿父链上溯', () => {
    const nodes = [node('a'), node('b'), node('c')]
    const edges = [edge('a', 'b'), edge('b', 'c')]
    const h = buildKnowledgeTreeHierarchy(nodes, edges)
    const path = getTreeActivePath('c', h.parentByChild)
    expect(path).toContain('a')
    expect(path).toContain('b')
    expect(path).toContain('c')
  })

  it('descendants 计数：子树规模', () => {
    const nodes = [node('a'), node('b'), node('c'), node('d')]
    const edges = [edge('a', 'b'), edge('b', 'c'), edge('b', 'd')]
    const h = buildKnowledgeTreeHierarchy(nodes, edges)
    expect(countTreeDescendants('b', h.children)).toBe(2)
    expect(countTreeDescendants('c', h.children)).toBe(0)
  })
})

describe('buildKnowledgeTreeLayout (compact contour packing)', () => {
  function assertNoOverlaps(layout: ReturnType<typeof buildKnowledgeTreeLayout>) {
    for (let i = 0; i < layout.items.length; i++) {
      for (let j = i + 1; j < layout.items.length; j++) {
        const a = layout.items[i]!
        const b = layout.items[j]!
        const overlapX = Math.abs(a.x - b.x) < (a.width + b.width) / 2
        const overlapY = Math.abs(a.y - b.y) < (a.height + b.height) / 2
        expect(overlapX && overlapY, `${a.id} overlaps ${b.id}`).toBe(false)
      }
    }
  }

  it('左右子树共享纵向空间，主干节点紧密排列且无任何节点重叠', () => {
    const nodes = [
      node('r', { root: true }),
      node('m1'), node('m2'), node('m3'),
      node('m1_a'), node('m1_b'),
      node('m2_a'), node('m2_b'),
      node('m3_a'), node('m3_b'),
    ]
    const edges = [
      edge('r', 'm1', 'contains'),
      edge('r', 'm2', 'contains'),
      edge('r', 'm3', 'contains'),
      edge('m1', 'm1_a', 'contains'),
      edge('m1', 'm1_b', 'contains'),
      edge('m2', 'm2_a', 'contains'),
      edge('m2', 'm2_b', 'contains'),
      edge('m3', 'm3_a', 'contains'),
      edge('m3', 'm3_b', 'contains'),
    ]
    const layout = buildKnowledgeTreeLayout(nodes, edges)
    assertNoOverlaps(layout)

    const m1 = layout.items.find(i => i.id === 'm1')!
    const m2 = layout.items.find(i => i.id === 'm2')!
    const m3 = layout.items.find(i => i.id === 'm3')!
    expect(m1.branchSide).toBe('right')
    expect(m2.branchSide).toBe('left')
    expect(m3.branchSide).toBe('right')

    // Adjacent main nodes on opposite sides sit at compact trunk spacing instead of
    // waiting for the full opposite-side subtree height.
    const m1ToM2CenterDist = Math.abs(m1.y - m2.y)
    expect(m1ToM2CenterDist).toBeLessThanOrEqual(TREE_NODE_H + TREE_MAIN_GAP + 4)

    // Verify left subtree of m2 actually shares vertical space with right subtree of m1.
    const m1RightTop = Math.min(
      layout.items.find(i => i.id === 'm1_a')!.y - TREE_NODE_H / 2,
      layout.items.find(i => i.id === 'm1_b')!.y - TREE_NODE_H / 2,
    )
    const m2LeftBottom = Math.max(
      layout.items.find(i => i.id === 'm2_a')!.y + TREE_NODE_H / 2,
      layout.items.find(i => i.id === 'm2_b')!.y + TREE_NODE_H / 2,
    )
    expect(m2LeftBottom).toBeGreaterThan(m1RightTop)
  })

  it('深层不均衡子树按层轮廓紧凑排布且零重叠', () => {
    const nodes = [
      node('r', { root: true }),
      node('m1'), node('m2'), node('m3'),
      node('a1'), node('a2'), node('a3'),
      node('a2_1'), node('a2_2'), node('a2_3'),
      node('b1'), node('b2'), node('b2_1'),
      node('c1'), node('c2'),
    ]
    const edges = [
      edge('r', 'm1', 'contains'), edge('r', 'm2', 'contains'), edge('r', 'm3', 'contains'),
      edge('m1', 'a1', 'contains'), edge('m1', 'a2', 'contains'), edge('m1', 'a3', 'contains'),
      edge('a2', 'a2_1', 'contains'), edge('a2', 'a2_2', 'contains'), edge('a2', 'a2_3', 'contains'),
      edge('m2', 'b1', 'contains'), edge('m2', 'b2', 'contains'), edge('b2', 'b2_1', 'contains'),
      edge('m3', 'c1', 'contains'), edge('m3', 'c2', 'contains'),
    ]
    const layout = buildKnowledgeTreeLayout(nodes, edges)
    assertNoOverlaps(layout)
  })
})
