import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { DictationFinishing, DictationOptions } from './dictation-options'

afterEach(cleanup)

it('keeps vocabulary and language out of the default voice surface', async () => {
  const save = vi.fn()
  render(<DictationOptions languageLabel="语音 · 自动" onSaveVocabulary={save} />)
  expect(screen.queryByText('保存热词')).not.toBeInTheDocument()
  expect(screen.queryByText('语音 · 自动')).not.toBeInTheDocument()
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '语音输入选项' }))
  expect(screen.getByText('语音 · 自动')).toBeVisible()
  await user.click(screen.getByRole('menuitem', { name: '保存热词' }))
  expect(save).toHaveBeenCalledOnce()
})

it('shows one processing state and retains the skip action', async () => {
  const skip = vi.fn()
  render(<DictationFinishing onSkip={skip} />)
  expect(screen.getByRole('status')).toHaveTextContent('处理中')
  expect(screen.queryByText(/润色|热词|点击跳过/)).not.toBeInTheDocument()
  await userEvent.setup().click(screen.getByRole('button', { name: '跳过处理并保留原始转写' }))
  expect(skip).toHaveBeenCalledOnce()
})
