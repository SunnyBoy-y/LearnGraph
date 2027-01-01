import { useEffect, type RefObject } from 'react'
import type { FileTextChunk } from '@/types/files'

// PDF text layers split a sentence across spans; never rewrite the reader's DOM.
export function sourceRange(root: HTMLElement, quote: string) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const spans: Array<{ node: Node; start: number; end: number }> = []
  let text = ''
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest('style,script,button')) continue
    const start = text.length
    text += node.nodeValue?.replace(/\s/g, '') ?? ''
    if (text.length > start) spans.push({node, start, end:text.length})
  }
  const needle = quote.replace(/\s/g, '')
  const start = text.indexOf(needle)
  if (!needle || start < 0 || text.indexOf(needle, start + 1) >= 0) return
  const end = start + needle.length
  const first = spans.find(s => s.end > start)
  const last = spans.find(s => s.end >= end)
  if (!first || !last) return
  function offset(node: Node, index: number) {
    const raw = node.nodeValue || ''
    let i = 0
    while (i < raw.length && index > 0) if (!/\s/.test(raw[i++])) index--
    return i
  }
  const range = document.createRange()
  range.setStart(first.node, offset(first.node, start - first.start))
  range.setEnd(last.node, offset(last.node, end - last.start))
  return range
}

export function sourceExcerpt(content: string, start: number, length: number) {
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 1 || length > 1200) return
  // Offsets arrive as Unicode code points from Python, not UTF-16 offsets.
  const points = Array.from(content)
  if (start + length <= points.length) return points.slice(start, start + length).join('')
}

export function useSourceHighlight(ref: RefObject<HTMLElement | null>, chunk: FileTextChunk | undefined, params: URLSearchParams) {
  const start = Number(params.get('offset') ?? NaN)
  const length = Number(params.get('length'))
  useEffect(() => {
    const root = ref.current
    if (!root || !chunk) return
    const quote = sourceExcerpt(chunk.content, start, length)
    if (!quote) return
    const locator = chunk.locator.match(/^(page|slide):(\d+)/)
    let positioned = false
    const locate = () => {
      const section = document.getElementById(`chunk-${chunk.id}`)
      const target = section && root.contains(section) ? section : locator?.[1] === 'slide'
        ? root.querySelectorAll<HTMLElement>('.pptx-preview-slide-wrapper')[Number(locator[2])-1]
        : locator ? root.querySelector<HTMLElement>(`.document-pdf-page[aria-label="PDF 第 ${locator[2]} 页"] .document-pdf-text-layer`) : root
      if (!target) return
      const range = sourceRange(target, quote)
      if (range && typeof Highlight !== 'undefined' && CSS.highlights) CSS.highlights.set('learning-source', new Highlight(range))
      if (!positioned && (range || locator?.[1] === 'slide')) {
        (range?.startContainer.parentElement ?? target).scrollIntoView?.({block:'center',inline:'nearest'})
        positioned = true
      }
    }
    let frame = requestAnimationFrame(locate)
    const observer = new MutationObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(locate) })
    observer.observe(root, {childList:true, subtree:true})
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      if (typeof CSS !== 'undefined') CSS.highlights?.delete('learning-source')
    }
  }, [ref, chunk, start, length])
}
