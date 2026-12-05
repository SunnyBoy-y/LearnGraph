import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessagePart } from '@/types/sessions'
import type { NativeRendererBridge, NativeThinkingChainPayload } from './protocol'
import { installRendererDrawer } from './drawer'
import { NativeProcessChain } from './process-chain'

const reasoning = (content = '先明确问题\n最新的思路', status: MessagePart['status'] = 'streaming'): MessagePart => ({
  id: 'reason', type: 'reasoning_content', status, content,
})
const state: NativeThinkingChainPayload = {
  messageStatus: 'streaming', startedAt: '2026-10-18T12:00:00Z', finalAnswerStarted: false, defaultOpen: true,
}
const renderPart = (part: MessagePart) => <div key={part.id} data-testid={part.id}>{part.content}</div>

describe('native process uses the same ThinkingChain and ReasoningSummaryRow as Web', () => {
  it('keeps a collapsed live fold manually expandable without reopening it on deltas', () => {
    const initial = reasoning();
    const collapsed = {...state, defaultOpen: false};
    const view = render(<NativeProcessChain parts={[initial]} siblingParts={[initial]} state={collapsed} renderPart={renderPart} />);
    expect(screen.getByRole('button', {name: '展开思维链条'})).toHaveAttribute('data-state', 'closed');
    const delta = reasoning('先明确问题\n继续分析');
    view.rerender(<NativeProcessChain parts={[delta]} siblingParts={[delta]} state={collapsed} renderPart={renderPart} />);
    expect(screen.getByRole('button', {name: '展开思维链条'})).toHaveAttribute('data-state', 'closed');
    fireEvent.click(screen.getByRole('button', {name: '展开思维链条'}));
    expect(screen.getByRole('button', {name: '收起思维链条'})).toHaveAttribute('data-state', 'open');
    fireEvent.click(screen.getByRole('button', {name: '收起思维链条'}));
    expect(screen.getByRole('button', {name: '展开思维链条'})).toHaveAttribute('data-state', 'closed');
  });
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-18T12:00:20Z')) })
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

  it('loads history collapsed and uses persisted thinking time plus settled tool count', () => {
    const parts: MessagePart[] = [reasoning('完整历史过程', 'completed'),
      { id: 'tool-ok', type: 'tool_call', status: 'completed' },
      { id: 'tool-fail', type: 'tool_call', status: 'failed' },
      { id: 'tool-active', type: 'tool_call', status: 'streaming' }]
    render(<NativeProcessChain parts={parts} siblingParts={parts} state={{ ...state, messageStatus: 'completed' }}
      providerTrace={{ thinking_duration_ms: 65_900, generation_duration_ms: 99_000 }} renderPart={renderPart} />)
    expect(screen.getByRole('button', { name: '展开思维链条' })).toHaveAttribute('data-state', 'closed')
    expect(screen.getByText('思考了 1 分 5 秒')).toBeInTheDocument()
    expect(screen.queryByText('2 次工具调用')).not.toBeInTheDocument()
    expect(screen.queryByText('完整历史过程')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '展开思维链条' }))
    expect(screen.getByText('2 次工具调用')).toBeInTheDocument()
    const row = document.querySelector('.reasoning-summary-row')!
    expect(row).not.toHaveAttribute('data-expanded')
    fireEvent.click(row.querySelector('button')!)
    expect(row.querySelector('.reasoning-summary-row__body')).toHaveTextContent('完整历史过程')
  })

  it('keeps expanded reasoning through real deltas and collapses only once at the answer boundary', () => {
    const initial = reasoning()
    const view = render(<NativeProcessChain parts={[initial]} siblingParts={[initial]} state={state} renderPart={renderPart} />)
    expect(screen.getByText('正在思考 20 秒')).toBeInTheDocument()
    expect(document.querySelector('.reasoning-summary-row__summary')).toHaveTextContent('最新的思路')
    const row = document.querySelector('.reasoning-summary-row')!
    fireEvent.click(row.querySelector('button')!)
    const delta = reasoning('先明确问题\n最新的思路\n继续分析，保留完整内容')
    view.rerender(<NativeProcessChain parts={[delta]} siblingParts={[delta]} state={state} renderPart={renderPart} />)
    expect(document.querySelector('.reasoning-summary-row')).toBe(row)
    expect(row).toHaveAttribute('data-expanded', 'true')
    expect(row.querySelector('.reasoning-summary-row__body')).toHaveTextContent('继续分析，保留完整内容')

    const answered = { ...state, finalAnswerStarted: true, thinkingDurationMs: 12_700 }
    view.rerender(<NativeProcessChain parts={[delta]} siblingParts={[delta]} state={answered} renderPart={renderPart} />)
    expect(screen.getByRole('button', { name: '展开思维链条' })).toBeInTheDocument()
    expect(screen.getByText('正在生成回答')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '展开思维链条' }))
    const next = reasoning(delta.content + '\n最后一段')
    view.rerender(<NativeProcessChain parts={[next]} siblingParts={[next]} state={{ ...answered }} renderPart={renderPart} />)
    expect(screen.getByRole('button', { name: '收起思维链条' })).toBeInTheDocument()
    expect(screen.getByText('正在生成回答')).toBeInTheDocument()
    view.rerender(<NativeProcessChain parts={[next]} siblingParts={[next]} state={{ ...answered, messageStatus: 'completed' }}
      providerTrace={{ generation_duration_ms: 45_000 }} renderPart={renderPart} />)
    expect(screen.getByText('思考了 12 秒')).toBeInTheDocument()
  })

  it('shows one collapsed status and includes tool time when the stopwatch returns', () => {
    const base = [reasoning()]
    const search: MessagePart = { id: 'search', type: 'tool_call', status: 'streaming', data: { tool_name: 'search_web', input: { query: '真实查询' } } }
    const internal: MessagePart = { id: 'other', type: 'tool_call', status: 'streaming', data: { title: '内部步骤' } }
    const collapsed = { ...state, defaultOpen: false }
    const chain = (parts: MessagePart[]) => <NativeProcessChain parts={parts} siblingParts={parts} state={collapsed} renderPart={renderPart} />
    const view = render(chain([...base, internal]))
    const trigger = screen.getByRole('button', { name: '展开思维链条' })
    expect(trigger).toHaveTextContent(/^正在思考 20 秒$/)
    view.rerender(chain([...base, search, internal]))
    expect(trigger).toHaveTextContent(/^正在搜索网页$/)
    act(() => vi.advanceTimersByTime(4_000))
    expect(trigger).toHaveTextContent(/^正在搜索网页$/)
    view.rerender(chain([...base, { ...search, status: 'completed' }, internal]))
    expect(trigger).toHaveTextContent(/^继续思考 24 秒$/)
  })

  it('uses the original 400ms terminal fold and server timestamp fallback', () => {
    const part = reasoning()
    const view = render(<NativeProcessChain parts={[part]} siblingParts={[part]} state={state} renderPart={renderPart} />)
    view.rerender(<NativeProcessChain parts={[part]} siblingParts={[part]} state={{ ...state, messageStatus: 'completed' }}
      providerTrace={{ generation_started_at: '2026-10-18T12:00:00Z', generation_completed_at: '2026-10-18T12:00:09.900Z' }} renderPart={renderPart} />)
    expect(screen.getByText('思考了 9 秒')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '收起思维链条' })).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(399))
    expect(screen.getByRole('button', { name: '收起思维链条' })).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(1))
    expect(screen.getByRole('button', { name: '展开思维链条' })).toBeInTheDocument()
  })

  it.each([['failed', '处理失败'], ['cancelled', '已取消']])('keeps the original %s status label', (messageStatus, label) => {
    const part = reasoning('已保存的过程', 'completed')
    render(<NativeProcessChain parts={[part]} siblingParts={[part]} state={{ ...state, messageStatus }}
      providerTrace={{ thinking_duration_ms: 2_999 }} renderPart={renderPart} />)
    expect(screen.getByText(`${label} 用时 2 秒`)).toBeInTheDocument()
  })

  it('lets process controls own horizontal touches instead of forwarding a drawer gesture', () => {
    const part = reasoning()
    render(<NativeProcessChain parts={[part]} siblingParts={[part]} state={state} renderPart={renderPart} />)
    const drawer = vi.fn()
    const remove = installRendererDrawer({ drawer } as unknown as NativeRendererBridge, () => false)
    const target = document.querySelector('.reasoning-summary-row__trigger')!
    const touch = (type: string, x: number, y: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'touches', { value: [{ identifier: 1, clientX: x, clientY: y }] })
      target.dispatchEvent(event)
    }
    try {
      touch('touchstart', 100, 100)
      touch('touchmove', 160, 101)
      expect(drawer).not.toHaveBeenCalled()
    } finally { remove() }
  })
})
