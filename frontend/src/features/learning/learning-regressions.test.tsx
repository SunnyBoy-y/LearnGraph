import { describe, expect, it } from 'vitest'
import { validateLearningPage } from './learning-response'
import type { LearningPageData } from './node-learning-api'

function page(id: string): LearningPageData {
  return {node: {id, label: `节点${id}`, description: '', graph_id: 'graph', node_type: 'concept', graph_status: 'published'},
    package: {id: `package-${id}`, created_at: '', manifest: {schema_version: 1, blueprint: {title: `教材${id}`, objectives: ['目标'], estimated_minutes: 10},
      lesson: {sections: [{id: `section-${id}`, title: `章节${id}`, body: '内容', takeaway: '小结'}], svg: '<svg />', caption: '', html: ''},
      activity: null, exam: {title: '测评', pass_score: 70, practical_points: 0, questions: []}, notes: [], provenance: '测试'}},
    build: null, stale: false, enrollment: null, achievement: null}
}

describe('learning response validation', () => {
  it('accepts a valid package and partial preview without requiring future stages', () => {
    expect(validateLearningPage(page('A')).node.id).toBe('A')
    const data = page('A'); data.package = null
    data.preview = {blueprint: null, lesson: null, activity: null, exam: null, notes: [], provenance: 'partial'}
    expect(validateLearningPage(data).preview?.lesson).toBeNull()
  })
  it('rejects HTML returned with HTTP success before rendering', () => {
    expect(() => validateLearningPage('<html>proxy error</html>')).toThrow(/数据格式不完整/)
  })
  it('rejects malformed arrays instead of crashing inside map', () => {
    const data = page('A') as unknown as {package: {manifest: {blueprint: {objectives: unknown}}}}
    data.package.manifest.blueprint.objectives = null
    expect(() => validateLearningPage(data)).toThrow(/数据格式不完整/)
  })
})
