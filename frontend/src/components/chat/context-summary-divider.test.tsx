import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'
import { ContextSummaryDivider } from './context-summary-divider'

it('copies the entire plain-text summary without toggling or rendering embedded markup', async () => {
  const user = userEvent.setup()
  const summary = '用户的约束\n\n<img src="never-load">\n' + '保留全文'.repeat(120)
  const compaction = { id: 'c1', session_id: 's', last_message_id: 'a', turn_count: 18, message_count: 37, summary }
  render(<ContextSummaryDivider compaction={compaction} />)
  const trigger = screen.getByRole('button', { name: /上下文已压缩.*18 轮对话/ })
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('button', { name: '复制摘要' })).not.toBeInTheDocument()
  await user.click(trigger)
  const body = screen.getByRole('region', { name: '上下文摘要' })
  expect(body.textContent).toBe(summary)
  expect(body.querySelector('img')).toBeNull()
  await user.click(screen.getByRole('button', { name: '复制摘要' }))
  expect(await navigator.clipboard.readText()).toBe(summary)
  expect(screen.getByRole('button', { name: /已复制/ })).toBeVisible()
  expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await user.keyboard('{Escape}')
  expect(trigger).toHaveFocus()
  expect(body).not.toBeVisible()
})
