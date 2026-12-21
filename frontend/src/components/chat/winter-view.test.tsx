import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { applyAppearance } from '@/lib/appearance'
import { WinterView } from './winter-view'

const { start, stop } = vi.hoisted(() => {
  const stop = vi.fn()
  return { stop, start: vi.fn(() => stop) }
})
vi.mock('@/lib/winter-weather', () => ({ startSnow: start }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  applyAppearance({}, false)
})

it('keeps one snow canvas across the first reply and removes it on switch off', async () => {
  applyAppearance({}, false)
  const view = render(<WinterView welcome />)
  expect(view.container).toBeEmptyDOMElement()
  applyAppearance({ winterTheme: true }, false)
  await waitFor(() => expect(start).toHaveBeenCalledOnce())
  const canvas = view.container.querySelector('canvas')
  expect(canvas?.parentElement).toHaveAttribute('data-welcome')
  view.rerender(<WinterView welcome={false} />)
  expect(view.container.querySelector('canvas')).toBe(canvas)
  expect(canvas?.parentElement).not.toHaveAttribute('data-welcome')
  expect(start).toHaveBeenCalledOnce()
  applyAppearance({ winterTheme: false }, false)
  await waitFor(() => expect(stop).toHaveBeenCalledOnce())
  expect(view.container).toBeEmptyDOMElement()
})

it('retains static scenery without WebGL in reduced motion mode', () => {
  vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList)
  applyAppearance({ winterTheme: true }, false)
  const view = render(<WinterView welcome={false} />)
  expect(view.container.querySelector('.winter-trim')).toBeInTheDocument()
  expect(view.container.querySelector('canvas')).toBeNull()
  expect(start).not.toHaveBeenCalled()
})
