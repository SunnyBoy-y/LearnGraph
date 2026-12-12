import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { ResponseModeSelector } from './response-mode-selector'

afterEach(cleanup)

it.each(['fast', 'thinking'] as const)('crosses out sandbox and other tool capabilities in %s mode', mode => {
  const { container } = render(<ResponseModeSelector variant="inline" value={mode} onChange={vi.fn()} supportsAgent hasThinkingModes />)
  const sandbox = container.querySelector('[data-capability="sandbox"]')!
  expect(sandbox).toHaveAttribute('data-supported', 'false')
  expect(sandbox.querySelectorAll('svg')).toHaveLength(2)
  expect(container.querySelector('p')).toBeNull()
  expect(screen.getByRole('group', { name: '当前模式能力' })).toBeVisible()
})

it('shows unslashed capability icons in Agent mode', () => {
  const { container } = render(<ResponseModeSelector variant="inline" value="agentic" onChange={vi.fn()} supportsAgent hasThinkingModes />)
  const sandbox = container.querySelector('[data-capability="sandbox"]')!
  expect(sandbox).toHaveAttribute('data-supported', 'true')
  expect(sandbox.querySelectorAll('svg')).toHaveLength(1)
})

it('unavailable modes cannot trigger a selection', async () => {
  const onChange = vi.fn()
  render(<ResponseModeSelector variant="inline" value="thinking" onChange={onChange} supportsAgent={false} hasThinkingModes thinkingRequired />)
  const user = userEvent.setup()
  await user.click(screen.getByRole('radio', { name: '极速' }))
  await user.click(screen.getByRole('radio', { name: '智能体' }))
  expect(onChange).not.toHaveBeenCalled()
  expect(screen.getByRole('radio', { name: '极速' })).toBeDisabled()
  expect(screen.getByRole('radio', { name: '智能体' })).toBeDisabled()
})
