import { useRef, useState } from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useComposerDictation } from '@/hooks/use-composer-dictation'
import { renderWithProviders } from '@/test/render'
import { MemoryReportComposer } from './memory-report-composer'

vi.mock('@/features/auth/auth-context-value', () => ({ useAuth: () => ({ workspaceId: 'memory-test' }) }))
vi.mock('@/components/shared/feature-model-select', () => ({
  FEATURE_MODEL_DEFAULT: 'default',
  useFeatureModelChoices: () => ({ providers: [], choices: [
    { value: 'provider-1::model-a', providerId: 'provider-1', modelId: 'model-a', label: '模型 A' },
    { value: 'provider-1::model-b', providerId: 'provider-1', modelId: 'model-b', label: '模型 B' },
  ] }),
  withConfiguredModelChoice: (choices: unknown) => choices,
}))
vi.mock('@/hooks/use-composer-dictation', () => ({ useComposerDictation: vi.fn() }))

beforeEach(() => {
  vi.mocked(useComposerDictation).mockReturnValue({ active: false, isListening: false, finalizing: false, level: 0,
    cancelDictation: vi.fn(), sendDictation: vi.fn(), stopDictation: vi.fn(), toggleDictation: vi.fn(),
  } as unknown as ReturnType<typeof useComposerDictation>)
})

function renderComposer({ busy = false, selection = false, draft = '', onSubmit = vi.fn(async () => false) } = {}) {
  const onClearSelection = vi.fn()
  const onModelChange = vi.fn()
  function Harness() {
    const [value, setValue] = useState(draft)
    return <TooltipProvider><MemoryReportComposer busy={busy} draft={value} inputRef={useRef(null)}
      providerId="provider-1" modelId="model-a" onDraftChange={setValue} onSubmit={onSubmit}
      onClearSelection={onClearSelection} onModelChange={onModelChange}
      selection={selection ? { text: '需要纠正的原文', atomIds: ['memory-1'] } : null} /></TooltipProvider>
  }
  renderWithProviders(<Harness />)
  return { input: screen.getByRole('textbox', { name: '告诉 AI 导师需要记住、修改或忘记什么' }), onSubmit, onClearSelection, onModelChange }
}

describe('memory report shared composer', () => {
  it('uses the chat input primitives without a report-specific character limit', () => {
    const { input } = renderComposer()
    expect(input.closest('form')).toHaveClass('chat-composer')
    expect(input).not.toHaveAttribute('maxlength')
    expect(screen.getByRole('button', { name: '选择记忆整理模型' }).closest('.chat-composer__end')).not.toBeNull()
    expect(screen.getByRole('button', { name: '提交记忆' })).toBeDisabled()
    fireEvent.change(input, { target: { value: '第一行\n第二行' } })
    expect(input).toHaveValue('第一行\n第二行')
    fireEvent.change(input, { target: { value: '' } })
    expect(input).toHaveValue('')
  })

  it.each([2001, 5000, 50_000])('submits %i characters without truncating the draft', async (length) => {
    const content = '学'.repeat(length)
    const { input, onSubmit } = renderComposer()
    fireEvent.paste(input, { clipboardData: { files: [], items: [], getData: () => content } })
    fireEvent.change(input, { target: { value: content } })
    expect(input).toHaveValue(content)
    await userEvent.click(screen.getByRole('button', { name: '提交记忆' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(content))
  })

  it('submits on Enter, preserves failed drafts and does not submit IME or Shift+Enter', async () => {
    const { input, onSubmit } = renderComposer({ draft: '请记住我正在学习算法' })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('请记住我正在学习算法'))
    expect(input).toHaveValue('请记住我正在学习算法')
  })

  it('keeps correction context and its cancel action', async () => {
    const { onClearSelection } = renderComposer({ selection: true })
    expect(screen.getByText('正在纠正：“需要纠正的原文”')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onClearSelection).toHaveBeenCalledTimes(1)
  })

  it('preserves model search and selection', async () => {
    const { onModelChange } = renderComposer()
    await userEvent.click(screen.getByRole('button', { name: '选择记忆整理模型' }))
    await userEvent.type(screen.getByRole('textbox', { name: '搜索记忆模型' }), 'model-b')
    expect(screen.queryByRole('menuitemradio', { name: /model-a/ })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('menuitemradio', { name: /model-b/ }))
    expect(onModelChange).toHaveBeenCalledWith({ providerId: 'provider-1', modelId: 'model-b' })
  })

  it('shows a disabled loading button, not an unsupported stop action, while busy', () => {
    const { input, onSubmit } = renderComposer({ busy: true, draft: '正在更新' })
    expect(input).toBeDisabled()
    expect(screen.getByRole('button', { name: '正在整理记忆' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '选择记忆整理模型' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '开始语音输入' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: '停止生成' })).not.toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('forwards final dictation text rather than a stale draft', async () => {
    const { onSubmit } = renderComposer({ draft: '原草稿' })
    const options = vi.mocked(useComposerDictation).mock.calls.at(-1)![0]
    await act(async () => { options.onSendRequest?.('完整的语音输入') })
    expect(onSubmit).toHaveBeenCalledWith('完整的语音输入')
  })
})
