import { prefersReducedMotion } from './motion-preferences'
import type { FormEvent } from 'react'

const launches = new WeakMap<Event, () => void>()

/** PromptInput replaces the arrow with a spinner while preflight checks are pending. */
export function captureWinterSend({ currentTarget: form, nativeEvent }: FormEvent<HTMLFormElement>) {
  if (!document.documentElement.hasAttribute('data-winter') ||
      prefersReducedMotion() || document.hidden || !Element.prototype.animate) return
  const button = form.querySelector('.chat-composer__submit:not(.chat-composer__submit--stop):not(:disabled)')
  const icon = button?.querySelector('svg')
  if (!button || !icon) return
  const { left, top, width, height } = button.getBoundingClientRect()
  if (!width || !height) return
  const arrow = icon.cloneNode(true)
  launches.set(nativeEvent, () => {
    if (!form.isConnected || document.hidden || prefersReducedMotion() ||
        !document.documentElement.hasAttribute('data-winter')) return
    animateWinterSend(arrow, left + width / 2, top + height / 2)
  })
}

export function launchWinterSend(event: unknown) {
  if (!event || typeof event !== 'object' || !('nativeEvent' in event) || !(event.nativeEvent instanceof Event)) return
  const launch = launches.get(event.nativeEvent)
  launches.delete(event.nativeEvent)
  launch?.()
}

function animateWinterSend(icon: Node, x: number, y: number) {
  const launch = document.createElement('div')
  launch.className = 'winter-launch'
  launch.setAttribute('aria-hidden', 'true')
  launch.style.left = `${x}px`
  launch.style.top = `${y}px`
  const arrow = document.createElement('span')
  arrow.append(icon)
  launch.append(arrow)
  document.body.append(launch)

  const rise = Math.min(185, y * 0.62)
  const trail = Array.from({ length: 16 }, (_, i) => {
    const t = i / 15
    const x = -Math.sin(t * Math.PI) * 40 - 14 * t
    const y = -rise * t
    const flake = document.createElement('i')
    launch.append(flake)
    flake.animate([
      { transform: `translate(${x}px, ${y}px)`, opacity: 1 },
      { transform: `translate(${x + (i % 2 ? 20 : -20)}px, ${y + 16}px) scale(.3)`, opacity: 0 },
    ], { delay: t * 490, duration: 340, fill: 'forwards' })
    return { transform: `translate(${x}px, ${y}px) rotate(${-30 * Math.cos(t * Math.PI)}deg) scale(${1 - t * .3})`, opacity: Math.min(1, 5 * (1 - t)) }
  })
  const flight = arrow.animate(trail, { duration: 560, endDelay: 300, fill: 'forwards' })
  flight.onfinish = flight.oncancel = () => launch.remove()
}
