import { afterEach, expect, it, vi } from 'vitest'
import type { FormEvent } from 'react'
import { captureWinterSend, launchWinterSend } from './winter-send'

afterEach(() => {
  document.documentElement.removeAttribute('data-winter')
  document.querySelectorAll('.winter-launch').forEach(node => node.remove())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('launches only for enabled sends and cleans up after a flight', () => {
  const canvas = document.createElement('form')
  const event = { currentTarget: canvas, nativeEvent: new Event('submit') } as FormEvent<HTMLFormElement>
  canvas.innerHTML = '<button class="chat-composer__submit"><svg class="arrow"></svg></button>'
  document.body.append(canvas)
  const button = canvas.querySelector('button')!
  vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(25, 260, 36, 36))
  const animation = { onfinish: () => {} }
  const animate = vi.fn(() => animation)
  const original = Object.getOwnPropertyDescriptor(Element.prototype, 'animate')
  Object.defineProperty(Element.prototype, 'animate', { configurable: true, value: animate })
  try {
    captureWinterSend(event)
    launchWinterSend(event)
    document.documentElement.setAttribute('data-winter', '')
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    captureWinterSend(event)
    launchWinterSend(event)
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    button.classList.add('chat-composer__submit--stop')
    captureWinterSend(event)
    launchWinterSend(event)
    expect(animate).not.toHaveBeenCalled()
    button.classList.remove('chat-composer__submit--stop')
    captureWinterSend(event)
    button.disabled = true
    button.innerHTML = '<svg class="spinner"></svg>'
    expect(animate).not.toHaveBeenCalled()
    launchWinterSend({ nativeEvent: new Event('submit') })
    expect(animate).not.toHaveBeenCalled()
    launchWinterSend(event)
    expect(document.querySelector('.winter-launch svg.arrow')).not.toBeNull()
    animation.onfinish()
    expect(document.querySelector('.winter-launch')).toBeNull()
  } finally {
    canvas.remove()
    if (original) Object.defineProperty(Element.prototype, 'animate', original)
    else Reflect.deleteProperty(Element.prototype, 'animate')
  }
})
