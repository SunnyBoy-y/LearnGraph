import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { deferred } from '@/test/async'
import { PromptInput, PromptInputSubmit, PromptInputTextarea } from './prompt-input'

describe('prompt submission lifecycle', () => {
  it('locks immediately before asynchronous preparation and switches to stop after handoff', async () => {
    const gate = deferred<boolean>()
    const submit = vi.fn(() => gate.promise)
    const stop = vi.fn()
    const content = (streaming = false) => <PromptInput onSubmit={submit}>
      <PromptInputTextarea aria-label="Draft" defaultValue="Hello" />
      <PromptInputSubmit status={streaming ? 'streaming' : 'ready'} onStop={stop}>Send</PromptInputSubmit>
    </PromptInput>
    const view = render(content())
    const input = screen.getByRole('textbox', { name: 'Draft' })
    const form = input.closest('form')!
    act(() => { for (let i = 0; i < 8; i++) fireEvent.submit(form) })
    expect(screen.getByRole('button')).toBeDisabled()
    expect(screen.getByRole('button')).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    await act(async () => { gate.resolve(true); await gate.promise })
    view.rerender(content(true))
    const button = screen.getByRole('button', { name: 'Stop' })
    expect(button).toBeEnabled()
    expect(button).not.toHaveAttribute('aria-busy')
    fireEvent.click(button)
    expect(stop).toHaveBeenCalledOnce()
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it.each(['rejected', 'retained'])('unlocks and retains the draft when submission is %s', async result => {
    const gate = deferred<boolean>()
    const submit = vi.fn().mockImplementationOnce(() => gate.promise).mockResolvedValue(false)
    render(<PromptInput onSubmit={submit}>
      <PromptInputTextarea aria-label="Draft" defaultValue="Keep me" />
      <PromptInputSubmit />
    </PromptInput>)
    const input = screen.getByRole('textbox', { name: 'Draft' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(submit).toHaveBeenCalledOnce())
    await act(async () => {
      if (result === 'rejected') gate.reject(new Error('offline'))
      else gate.resolve(false)
      await gate.promise.catch(() => undefined)
    })
    expect(input).toHaveValue('Keep me')
    expect(screen.getByRole('button')).toBeEnabled()
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2))
  })
})
