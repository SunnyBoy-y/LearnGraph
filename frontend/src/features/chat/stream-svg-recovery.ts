import { NATIVE_SVG_LIMITS, parseNativeSvg } from '@/lib/safe-illustration'
import type { MessagePart } from '@/types/sessions'

// Display-only compatibility with replies saved before the streaming parser fix.
// Never inject model markup or convert Markdown code samples into diagrams.
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll('\r', '&#13;').replaceAll('\n', '&#10;').replaceAll('\t', '&#09;')
const name = /^[a-zA-Z][a-zA-Z0-9-]*$/
const nodeId = /^[a-zA-Z0-9_-]{1,70}$/
const opening = /^ {0,3}:::svg(?:[ \t]+[\p{L}\p{N}_-]{0,70})?[ \t]*$/u
const encoder = new TextEncoder()
type Node = { id: string; parent_id: string | null; tag: string; attrs: Record<string, string>; text: string }
type Entry = { node: Node; children: Entry[]; depth: number }

function diagram(lines: string[], id: string) {
  if (lines.length < 2 || lines.length > NATIVE_SVG_LIMITS.maxNodes + 1 ||
      encoder.encode(lines.join('\n')).length > NATIVE_SVG_LIMITS.maxBytes) return
  try {
    const [header, ...rows] = lines.map(line => JSON.parse(line))
    if (!header || typeof header !== 'object' || !Array.isArray(header.viewBox) || header.viewBox.length !== 4 || !header.viewBox.every(Number.isFinite)) return
    const viewBox = header.viewBox.join(' ')
    const nodes: Node[] = []
    const entriesById = new Map<string, Entry>()
    const roots: Entry[] = []
    let textSize = 0
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          typeof row.tag !== 'string' || !name.test(row.tag) || row.tag === 'svg') return
      const rawAttrs = row.attrs ?? {}
      if (typeof rawAttrs !== 'object' || Array.isArray(rawAttrs)) return
      const attrs: Record<string, string> = {}
      const entries = Object.entries(rawAttrs)
      if (entries.length > 24) return
      for (const [key, value] of entries) {
        if (!name.test(key) || key === 'id' || key === 'xmlns' ||
            (typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value)))) return
        attrs[key] = String(value)
      }
      const text = row.text ?? ''
      if (typeof text !== 'string') return
      textSize += Array.from(text).length
      if (textSize > 4000) return
      let id = row.id
      if (id == null || id === '') {
        let index = nodes.length
        while (entriesById.has(`_auto${index}`)) index++
        id = `_auto${index}`
      }
      if (typeof id !== 'string' || !nodeId.test(id) || entriesById.has(id)) return
      const parentId = row.parent_id ?? null
      const parent = typeof parentId === 'string' ? entriesById.get(parentId) : undefined
      if (parentId !== null && (!parent || !['g', 'text', 'tspan'].includes(parent.node.tag) ||
          (parent.node.tag !== 'g' && row.tag !== 'tspan'))) return
      const depth = (parent?.depth ?? 0) + 1
      if (depth > 8) return
      const node: Node = { id, parent_id: parentId, tag: row.tag, attrs, text }
      const entry: Entry = { node, children: [], depth }
      entriesById.set(id, entry)
      ;(parent?.children ?? roots).push(entry)
      nodes.push(node)
    }
    const serialize = ({ node, children }: Entry): string => `<${node.tag}${Object.entries(node.attrs).map(([k, v]) => ` ${k}="${escape(v)}"`).join('')}>${escape(node.text)}${children.map(serialize).join('')}</${node.tag}>`
    const markup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${roots.map(serialize).join('')}</svg>`
    if (!parseNativeSvg(markup)) return
    return { block_id: id, title: typeof header.title === 'string' ? header.title.slice(0, 240) : '示意图',
      view_box: viewBox, nodes, svg_markup: markup, state: 'complete', display_mode: 'inline' }
  } catch { return }
}

export function recoverLegacySvgDiagrams(parts: MessagePart[]): MessagePart[] {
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
      if (!opening.test(line)) continue
      let end = i + 1
      while (end < lines.length && end - i <= NATIVE_SVG_LIMITS.maxNodes + 1 && /^\s*\{/.test(lines[end])) end++
      if (p.status === 'streaming' && (end === lines.length || (end === lines.length - 1 && /^:{0,2}$/.test(lines[end])))) {
        prose(i)
        return result
      }
      if (lines[end]?.trim() !== ':::') continue
      const id = `legacy_${p.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}_${i}`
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
