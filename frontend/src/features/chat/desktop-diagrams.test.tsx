import { render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { UnifiedArtifactCard } from '@/components/chat/unified-artifact-card'
import type { MessagePart } from '@/types/sessions'
import { groupPartsForDisplay } from './chat-message-parts'

const source = `:::svg
{"viewBox":[0,0,740,285],"title":"当前 Harness 的测试闭环问题"}
{"tag":"rect","attrs":{"x":5,"y":5,"width":730,"height":275,"rx":15,"fill":"#f1f5f9"}}
{"tag":"path","attrs":{"d":"M172 54 H204","stroke":"#64748b","stroke-width":2,"fill":"none"}}
{"tag":"text","attrs":{"x":99,"y":60,"text-anchor":"middle","font-size":16,"fill":"#1e40af","font-weight":"600"},"text":"编写代码"}
:::`
function project(content: string, mode = 'desktop', streaming = false) {
  const p: MessagePart = { id: 'reply', sequence: 1, type: 'text', status: streaming ? 'streaming' : 'completed', data: { kind: 'final_answer' }, content }
  vi.stubEnv('MODE', mode)
  try { return groupPartsForDisplay([p], { live: streaming }).flatMap(s => s.parts) }
  finally { vi.unstubAllEnvs() }
}
it('recovers anonymous JSONL in desktop history and renders the safe SVG in place', () => {
  const parts = project(`图前\n${source}\n图后\n${source}`)
  expect(parts.map(p => p.type)).toEqual(['text', 'svg', 'text', 'svg'])
  expect(new Set(parts.map(p => p.id)).size).toBe(4)
  expect(parts[2].content).toBe('图后')
  const { container } = render(<UnifiedArtifactCard part={parts[1]} />)
  const label = container.querySelector('text')
  expect(label?.textContent, container.innerHTML.slice(-1200)).toBe('编写代码')
  expect(label?.closest('svg')).toHaveAttribute('viewBox', '0 0 740 285')
})
it('recovers anonymous SVG in web history too', () => {
  expect(project(source, 'production')).toMatchObject([
    { type: 'svg', data: { title: '当前 Harness 的测试闭环问题', view_box: '0 0 740 285' } },
  ])
})
it('leaves fenced examples and rejected diagrams untouched', () => {
  for (const value of ['```md\n' + source + '\n```', source.replace('"x":5', '"onload":"bad"'), source.replace('rect', 'script'), source.slice(0, -3)]) {
    expect(project(value)[0].content).toBe(value)
  }
})
it('does not flash anonymous JSON while streaming', () => {
  expect(project(`前文\n${source.slice(0, -14)}`, 'desktop', true)[0].content).toBe('前文')
  expect(project(source, 'desktop', true)[0].type).toBe('svg')
})
