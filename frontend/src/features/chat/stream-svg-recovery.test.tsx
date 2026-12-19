import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SVGBlock } from '@/components/chat/svg-block'
import { groupPartsForDisplay } from './chat-message-parts'
import type { MessagePart } from '@/types/sessions'

const header = '{"viewBox":[0,0,760,270],"title":"最小学习闭环示意"}'
const rect = '{"id":"b1","tag":"rect","attrs":{"x":25,"y":70,"width":150,"height":64,"rx":10,"fill":"#e0f2fe"}}'
const label = '{"id":"t1","tag":"text","attrs":{"x":100,"y":108,"font-size":18,"text-anchor":"middle"},"text":"读资料"}'
const source = (opening = ':::svg 学习闭环示意', rows = [rect, label]) =>
  ['图前正文', opening, header, ...rows, ':::', '图后正文'].join('\n')
const part = (content: string, status: MessagePart['status'] = 'completed'): MessagePart =>
  ({ id: 'historical-answer', type: 'text', sequence: 2, status, content, data: { kind: 'final_answer', answer_flow: 'ordinal' } })
const answer = (p: MessagePart) => groupPartsForDisplay([p]).flatMap(s => s.kind === 'parts' ? s.parts : [])

describe('legacy SVG replies in web and Docker builds', () => {
  it.each([':::svg', ':::svg flow', ':::svg 学习闭环示意'])('renders %s in the existing answer pipeline', opening => {
    const original = part(source(opening))
    const recovered = answer(original)
    expect(recovered.map(p => p.type)).toEqual(['text', 'svg', 'text'])
    expect(recovered[0].content).toBe('图前正文')
    expect(recovered[2].content).toBe('图后正文')
    expect(original.content).toBe(source(opening))
    const data = recovered[1].data!
    const { container } = render(<SVGBlock label={data.title as string} viewBox={data.view_box} nodes={data.nodes} />)
    expect(container.querySelector('rect')).toHaveAttribute('width', '150')
    expect(container.querySelector('text')).toHaveTextContent('读资料')
  })

  it('keeps groups, parent links, anonymous labels and escaped text', () => {
    const recovered = answer(part(source(':::svg 组图', [
      '{"id":"g1","tag":"g","attrs":{"transform":"translate(10 10)"}}',
      '{"tag":"rect","parent_id":"g1","attrs":{"width":80,"height":40}}',
      '{"tag":"text","parent_id":"g1","text":"A < B & C"}',
    ])))
    expect(recovered.map(p => p.type)).toEqual(['text', 'svg', 'text'])
    const data = recovered[1].data!
    const { container } = render(<SVGBlock label="组图" viewBox={data.view_box} nodes={data.nodes} />)
    expect(container.querySelector('rect')?.parentElement?.getAttribute('data-svg-node')).toBe('g1')
    expect(container.querySelector('text')).toHaveTextContent('A < B & C')
  })

  it.each(['```', '~~~'])('preserves fenced protocol examples (%s)', fence => {
    const original = part(`${fence}text\n${source()}\n${fence}`)
    expect(answer(original)).toEqual([original])
  })

  it.each([
    '{"tag":"rect","attrs":{"onclick":"run()"}}',
    '{"tag":"script","attrs":{},"text":"run()"}',
    '{"tag":"rect","parent_id":"missing","attrs":{}}',
    'null',
  ])('preserves invalid declarations without injecting markup: %s', row => {
    const original = part(source(':::svg 学习闭环示意', [row]))
    expect(answer(original)).toEqual([original])
  })

  it('keeps ordinary live text and already structured SVG replies intact', () => {
    const ordinary = part('普通回答', 'streaming')
    expect(answer(ordinary)).toEqual([ordinary])
    const structured: MessagePart = { id: 'native', type: 'svg', status: 'completed', data: { state: 'complete' } }
    expect(groupPartsForDisplay([structured]).flatMap(s => s.parts)).toEqual([structured])
  })
})
