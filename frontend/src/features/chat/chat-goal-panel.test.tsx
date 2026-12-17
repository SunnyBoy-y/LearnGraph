import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/api/client'
import type { ChatGoal } from '@/api/chat-goals'
import { renderWithProviders } from '@/test/render'
import { toast } from '@/lib/notifications'
import { deferred } from '@/test/async'
import { ChatGoalPanel, chatGoalElapsed, useChatGoal } from './chat-goal-panel'

const running: ChatGoal = {
  id: 'goal-1', objective: 'Produce a report', status: 'running',
  rounds_used: 7, max_rounds: null, summary: 'Draft saved', last_message_id: 'm-1',
  created_at: '2026-12-11T12:00:00Z', updated_at: '2026-12-11T12:00:20Z',
}

afterEach(() => vi.useRealTimers())

function SessionGoals() {
  const goal = useChatGoal('workspace-1', 'session-1')
  return goal.data ? <ChatGoalPanel workspaceId="workspace-1" sessionId="session-1" goal={goal.data} readOnly={false} /> : null
}

describe('chat goal panel', () => {
  it('reads the persisted status and updates it with session-scoped controls', async () => {
    const get = vi.spyOn(apiClient, 'get').mockResolvedValue(running)
    const post = vi.spyOn(apiClient, 'post')
      .mockResolvedValueOnce({ ...running, status: 'paused' })
      .mockResolvedValueOnce(null)
    renderWithProviders(<SessionGoals />)
    expect(await screen.findByText('Produce a report')).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent('进行中的目标')
    expect(screen.queryByText(/已推进|\/6 轮|GOAL/)).not.toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: '长程任务' })).getAllByRole('button').map(button => button.getAttribute('aria-label')))
      .toEqual(['清除长程任务', '暂停长程任务', '展开长程任务详情'])
    expect(get).toHaveBeenCalledWith('/sessions/session-1/goal', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    fireEvent.click(screen.getByRole('button', { name: '暂停长程任务' }))
    expect(await screen.findByText('已暂停的目标')).toBeVisible()
    expect(screen.getByRole('button', { name: '继续长程任务' })).toBeVisible()
    expect(post).toHaveBeenNthCalledWith(1, '/sessions/session-1/goal/control', { goal_id: 'goal-1', action: 'pause' })
    fireEvent.click(screen.getByRole('button', { name: '清除长程任务' }))
    await waitFor(() => expect(screen.queryByLabelText('长程任务')).not.toBeInTheDocument())
    expect(post).toHaveBeenNthCalledWith(2, '/sessions/session-1/goal/control', { goal_id: 'goal-1', action: 'clear' })
  })

  it.each(['paused', 'blocked', 'failed', 'budget_exhausted'] as const)('offers resume for %s past the retired limit', (status) => {
    renderWithProviders(<ChatGoalPanel workspaceId="workspace-1" sessionId="session-1"
      goal={{ ...running, status, max_rounds: 6 }} readOnly={false} />)
    expect(screen.getByRole('button', { name: '继续长程任务' })).toBeVisible()
  })

  it('opens full details in a dialog while keeping the bar to one line', () => {
    renderWithProviders(<ChatGoalPanel workspaceId="workspace-1" sessionId="session-1" goal={running} readOnly={false} />)
    const open = screen.getByRole('button', { name: '展开长程任务详情' })
    expect(open).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Draft saved')).not.toBeInTheDocument()
    fireEvent.click(open)
    const dialog = screen.getByRole('dialog', { name: '任务目标' })
    expect(within(dialog).getByText('Produce a report')).toBeVisible()
    expect(within(dialog).getByText('Draft saved')).toBeVisible()
    expect(within(dialog).getByText('已推进 7 轮')).toBeVisible()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps read-only details accessible without mutation controls', () => {
    renderWithProviders(<ChatGoalPanel workspaceId="workspace-1" sessionId="session-1" goal={running} readOnly />)
    expect(screen.getAllByRole('button')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '展开长程任务详情' }))
    expect(screen.getByRole('heading', { name: '最近进展' })).toBeVisible()
  })

  it('disables controls while pending and preserves running state on error', async () => {
    const request = deferred<ChatGoal | null>()
    vi.spyOn(apiClient, 'post').mockReturnValue(request.promise)
    const error = vi.spyOn(toast, 'error').mockImplementation(() => 'notice')
    renderWithProviders(<ChatGoalPanel workspaceId="workspace-1" sessionId="session-1" goal={running} readOnly={false} />)
    fireEvent.click(screen.getByRole('button', { name: '暂停长程任务' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '清除长程任务' })).toBeDisabled())
    request.reject(new Error('暂停失败'))
    await waitFor(() => expect(error).toHaveBeenCalledWith(new Error('暂停失败')))
    expect(screen.getByRole('status')).toHaveTextContent('进行中的目标')
  })

  it.each(['pausing', 'clearing', 'completed'] as const)('prevents execution controls while %s', (status) => {
    renderWithProviders(<ChatGoalPanel workspaceId="workspace-1" sessionId="session-1" goal={{ ...running, status }} readOnly={false} />)
    expect(screen.queryByRole('button', { name: '继续长程任务' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '暂停长程任务' })).not.toBeInTheDocument()
    if (status === 'clearing') expect(screen.queryByRole('button', { name: '清除长程任务' })).not.toBeInTheDocument()
  })

  it('ticks from persisted creation time and stops at a paused checkpoint', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-11T12:00:05Z'))
    const view = renderWithProviders(<ChatGoalPanel workspaceId="workspace-1" sessionId="session-1" goal={running} readOnly={false} />)
    expect(screen.getByText('5s')).toBeVisible()
    act(() => vi.advanceTimersByTime(2000))
    expect(screen.getByText('7s')).toBeVisible()
    view.rerender(<ChatGoalPanel workspaceId="workspace-1" sessionId="session-1" goal={{ ...running, status: 'paused' }} readOnly={false} />)
    expect(screen.getByText('20s')).toBeVisible()
    act(() => vi.advanceTimersByTime(5000))
    expect(screen.getByText('20s')).toBeVisible()
    view.unmount()
  })

  it('does not invent a timer when the server lacks creation time', () => {
    renderWithProviders(<ChatGoalPanel workspaceId="workspace-1" sessionId="session-1" goal={{ ...running, created_at: undefined }} readOnly={false} />)
    expect(screen.queryByTitle('自目标创建起的经过时间')).not.toBeInTheDocument()
  })
})

describe('chat goal elapsed time', () => {
  it.each([[0, '0s'], [65, '1m 5s'], [3661, '1h 1m']] as const)('formats %s seconds', (seconds, expected) => {
    expect(chatGoalElapsed(running, Date.parse(running.created_at!) + seconds * 1000)).toBe(expected)
  })
  it('treats SQLite timestamps as UTC and ignores invalid dates', () => {
    expect(chatGoalElapsed({ ...running, created_at: '2026-12-11T12:00:00' }, Date.parse('2026-12-11T12:00:05Z'))).toBe('5s')
    expect(chatGoalElapsed({ ...running, created_at: 'invalid' }, Date.now())).toBeNull()
  })
})
