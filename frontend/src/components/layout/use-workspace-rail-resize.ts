import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'

export function useWorkspaceRailResize(options: {
  width: number; sidebarWidth: number; disabled: boolean
  setWidth: (width: number) => void
  onPreviewWidth?: (width: number) => void
  collapse: () => void
}) {
  const { width, sidebarWidth, disabled, setWidth, onPreviewWidth, collapse } = options
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    const resize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const maximum = Math.max(280, viewportWidth - sidebarWidth - 360)
  const resize = useWidthResize({
    width, minimum: 280, maximum, disabled, setWidth, onPreviewWidth, collapse,
    edge: 'rail',
  })
  return { ...resize, viewportWidth }
}

export function useWidthResize(options: {
  edge: 'rail' | 'sidebar' | 'chat-left' | 'chat-right'
  width: number
  minimum: number
  maximum: number
  disabled: boolean
  setWidth: (width: number) => void
  onPreviewWidth?: (width: number) => void
  collapse?: () => void
}) {
  const { edge, width, minimum, maximum, disabled, setWidth, onPreviewWidth, collapse } = options
  const direction = edge === 'rail' || edge === 'chat-left' ? -1 : 1
  const value = Math.min(maximum, Math.max(minimum, width))
  const cleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => cleanupRef.current?.(), [])
  useEffect(() => { if (disabled) cleanupRef.current?.() }, [disabled])
  const begin = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (disabled || document.body.classList.contains('is-resizing')) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    cleanupRef.current?.()
    event.preventDefault()
    const before = value
    const startX = event.clientX
    const target = event.currentTarget
    // The opposite edge of a centered conversation moves by the same distance.
    const scale = edge === 'chat-left' || edge === 'chat-right' ? 2 : 1
    target.setPointerCapture?.(event.pointerId)
    target.dataset.dragging = 'true'
    const pointerId = event.pointerId
    let rawWidth = before
    let clampedWidth = before
    let previewFrame = 0
    const previousUserSelect = document.body.style.userSelect
    document.body.style.userSelect = 'none'
    document.body.classList.add('is-resizing')
    const cleanup = () => {
      if (previewFrame) {
        window.cancelAnimationFrame(previewFrame)
        previewFrame = 0
      }
      delete target.dataset.dragging
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId)
      document.body.style.userSelect = previousUserSelect
      document.body.classList.remove('is-resizing')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', pointerCancel)
      window.removeEventListener('keydown', key)
      window.removeEventListener('blur', cancel)
      cleanupRef.current = null
    }
    const move = (native: globalThis.PointerEvent) => {
      if (native.pointerId !== pointerId) return
      rawWidth = edge === 'rail'
        ? window.innerWidth - native.clientX
        : before + direction * scale * (native.clientX - startX)
      clampedWidth = Math.min(maximum, Math.max(minimum, rawWidth))
      if (onPreviewWidth) {
        if (!previewFrame) {
          previewFrame = window.requestAnimationFrame(() => {
            previewFrame = 0
            onPreviewWidth(clampedWidth)
          })
        }
      } else {
        setWidth(clampedWidth)
      }
    }
    const end = (native: globalThis.PointerEvent) => {
      if (native.pointerId !== pointerId) return
      cleanup()
      if (collapse && rawWidth < minimum * 0.65) {
        onPreviewWidth?.(before)
        if (!onPreviewWidth) setWidth(before)
        collapse()
        return
      }
      onPreviewWidth?.(clampedWidth)
      if (clampedWidth !== before) setWidth(clampedWidth)
    }
    const cancel = () => {
      cleanup()
      if (onPreviewWidth) onPreviewWidth(before)
      else setWidth(before)
    }
    const pointerCancel = (native: globalThis.PointerEvent) => {
      if (native.pointerId === pointerId) cancel()
    }
    const key = (native: globalThis.KeyboardEvent) => {
      if (native.key === 'Escape') { native.preventDefault(); native.stopImmediatePropagation(); cancel() }
    }
    cleanupRef.current = cancel
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', pointerCancel)
    window.addEventListener('keydown', key)
    window.addEventListener('blur', cancel)
  }, [disabled, value, edge, direction, minimum, maximum, setWidth, onPreviewWidth, collapse])
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return
    let next = value
    const step = event.shiftKey ? 48 : 16
    if (event.key === 'ArrowLeft') next -= direction * step
    else if (event.key === 'ArrowRight') next += direction * step
    else if (event.key === 'Home') next = minimum
    else if (event.key === 'End') next = maximum
    else return
    event.preventDefault()
    setWidth(Math.max(minimum, Math.min(maximum, next)))
  }, [disabled, value, direction, minimum, maximum, setWidth])
  return { begin, onKeyDown, minimum, maximum, value }
}
