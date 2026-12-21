import { memo, useEffect, useRef, useSyncExternalStore } from 'react'
import { useReducedMotionPreference } from '@/lib/motion-preferences'

function subscribeWinter(update: () => void) {
  const observer = new MutationObserver(update)
  observer.observe(document.documentElement, { attributeFilter: ['data-winter'] })
  return () => observer.disconnect()
}

const enabled = () => document.documentElement.hasAttribute('data-winter')

export const WinterView = memo(function WinterView({ welcome }: { welcome: boolean }) {
  const winter = useSyncExternalStore(subscribeWinter, enabled, () => false)
  const reduced = useReducedMotionPreference()
  const canvas = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const target = canvas.current
    if (!winter || reduced || !target) return
    let disposed = false
    let stop: (() => void) | undefined
    void import('@/lib/winter-weather').then(({ startSnow }) => {
      if (!disposed) stop = startSnow(target)
    }).catch(() => {
      // Keep the static landscape if the optional GPU layer cannot start.
    })
    return () => {
      disposed = true
      stop?.()
    }
  }, [winter, reduced])

  if (!winter) return null
  return <div className="winter-view" aria-hidden="true" data-welcome={welcome || undefined}>
    <div className="winter-landscape" />
    {!reduced && <canvas ref={canvas} />}
    <div className="winter-trim" />
  </div>
})
