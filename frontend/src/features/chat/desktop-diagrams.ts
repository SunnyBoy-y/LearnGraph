import { NATIVE_SVG_LIMITS, parseNativeSvg } from '@/lib/safe-illustration'
import type { MessagePart } from '@/types/sessions'

// Display-only compatibility with old replies using a bare :::svg and flat JSONL.
// Never inject model markup or convert Markdown code samples into diagrams.
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const name = /^[a-zA-Z][a-zA-Z0-9-]*$/

function diagram(lines: string[], id: string) {
  if (lines.length < 2 || lines.length > NATIVE_SVG_LIMITS.maxNodes + 1 ||
      lines.join('\n').length > NATIVE_SVG_LIMITS.maxBytes) return
  try {
    const [header, ...rows] = lines.map(line => JSON.parse(line))
    if (!Array.isArray(header.viewBox) || header.viewBox.length !== 4 || !header.viewBox.every(Number.isFinite)) return
    const viewBox = header.viewBox.join(' ')
    let markup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">`
    const nodes = []
    for (const row of rows) {
      if (typeof row.tag !== 'string' || !name.test(row.tag) || row.parent_id != null ||
          !row.attrs || typeof row.attrs !== 'object' || Array.isArray(row.attrs)) return
      const attrs: Record<string, string> = {}
      const entries = Object.entries(row.attrs)
      if (entries.length > 24) return
      markup += `<${row.tag}`
      for (const [key, value] of entries) {
        if (!name.test(key) || key === 'id' || key === 'xmlns' || (typeof value !== 'string' && !Number.isFinite(value))) return
        attrs[key] = String(value)
        markup += ` ${key}="${escape(String(value))}"`
      }
      const text = row.text ?? ''
      if (typeof text !== 'string') return
      markup += `>${escape(text)}</${row.tag}>`
      nodes.push({ id: `n${nodes.length}`, tag: row.tag, attrs, text })
    }
    markup += '</svg>'
    if (!parseNativeSvg(markup)) return
    return { block_id: id, title: typeof header.title === 'string' ? header.title.slice(0, 240) : '示意图',
      view_box: viewBox, nodes, svg_markup: markup, state: 'complete', display_mode: 'inline' }
  } catch { return }
}

export function recoverDesktopDiagrams(parts: MessagePart[]): MessagePart[] {
  if (!parts.some(p => p.type === 'text' && p.content?.includes(':::svg'))) return parts
  return parts.flatMap((p): MessagePart[] => {
    if (p.type !== 'text' || !p.content?.includes(':::svg')) return [p]
    const lines = p.content.split('\n')
    const result: MessagePart[] = []
    let fence = '', start = 0
    const prose = (end: number) => {
      const content = lines.slice(start, end).join('\n')
      if (content.trim()) result.push({ ...p, id: start ? `${p.id}:after:${start}` : p.id, content, content_delta: undefined })
    }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trimEnd()
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
      if (fence) {
        if (marker?.startsWith(fence) && marker === line.trim()) fence = ''
        continue
      }
      if (marker) { fence = marker; continue }
      if (!/^ {0,3}:::svg$/.test(line)) continue
      let end = i + 1
      while (end < lines.length && end - i <= NATIVE_SVG_LIMITS.maxNodes + 1 && /^\s*\{/.test(lines[end])) end++
      if (p.status === 'streaming' && (end === lines.length || (end === lines.length - 1 && /^:{0,2}$/.test(lines[end])))) {
        prose(i)
        return result
      }
      if (lines[end]?.trim() !== ':::') continue
      const id = `${p.id}:diagram:${i}`
      const data = diagram(lines.slice(i + 1, end), id)
      if (!data) continue
      prose(i)
      result.push({ id, type: 'svg', sequence: p.sequence, status: 'completed', content: '', data })
      start = end + 1
      i = end
    }
    if (!start) return [p]
    prose(lines.length)
    return result
  })
}
