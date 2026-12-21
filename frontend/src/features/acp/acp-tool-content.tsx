import { FileCode2, Terminal } from 'lucide-react'

interface ACPLocation {
  path: string
  line?: number
}

interface ACPDiffBlock {
  type: 'diff'
  path: string
  oldText?: string
  newText?: string
}

interface ACPTextContentBlock {
  type: 'content'
  text: string
}

interface ACPTerminalBlock {
  type: 'terminal'
  terminalId: string
  output?: string
}

type ACPContentItem = ACPDiffBlock | ACPTextContentBlock | ACPTerminalBlock

const MAX_DIFF_LINES = 60

function parseLocations(raw: unknown): ACPLocation[] {
  if (!Array.isArray(raw)) return []
  const result: ACPLocation[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec.path !== 'string' || !rec.path.trim()) continue
    result.push({
      path: rec.path.trim(),
      line: typeof rec.line === 'number' && Number.isFinite(rec.line) ? rec.line : undefined,
    })
  }
  return result
}

function parseContentItems(raw: unknown): ACPContentItem[] {
  if (!Array.isArray(raw)) return []
  const result: ACPContentItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (rec.type === 'diff') {
      const path = typeof rec.path === 'string' ? rec.path.trim() : ''
      const oldText = typeof rec.oldText === 'string' ? rec.oldText : undefined
      const newText = typeof rec.newText === 'string' ? rec.newText : undefined
      if (path || oldText !== undefined || newText !== undefined) {
        result.push({ type: 'diff', path, oldText, newText })
      }
      continue
    }
    if (rec.type === 'content') {
      const nested =
        rec.content && typeof rec.content === 'object'
          ? (rec.content as Record<string, unknown>)
          : null
      const text =
        typeof nested?.text === 'string'
          ? nested.text
          : typeof rec.text === 'string'
            ? rec.text
            : ''
      if (text) {
        result.push({ type: 'content', text })
      }
      continue
    }
    if (rec.type === 'terminal') {
      const terminalId =
        typeof rec.terminalId === 'string'
          ? rec.terminalId
          : typeof rec.terminal_id === 'string'
            ? rec.terminal_id
            : ''
      const output = typeof rec.output === 'string' ? rec.output : undefined
      if (terminalId || output) {
        result.push({ type: 'terminal', terminalId, output })
      }
    }
  }
  return result
}

export function hasACPToolContent(data?: Record<string, unknown> | null): boolean {
  if (!data) return false
  return parseLocations(data.locations).length > 0 || parseContentItems(data.content).length > 0
}

function splitBoundedLines(text: string): { lines: string[]; truncated: boolean } {
  const all = text.split('\n')
  if (all.length <= MAX_DIFF_LINES) {
    return { lines: all, truncated: false }
  }
  return { lines: all.slice(0, MAX_DIFF_LINES), truncated: true }
}

export function ACPToolContent({ data }: { data?: Record<string, unknown> | null }) {
  if (!data) return null
  const locations = parseLocations(data.locations)
  const items = parseContentItems(data.content)
  if (locations.length === 0 && items.length === 0) return null

  return (
    <div className="space-y-2 text-xs" data-acp-tool-content="true">
      {locations.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {locations.map((loc, idx) => (
            <span
              key={`${loc.path}:${loc.line ?? ''}:${idx}`}
              className="inline-flex max-w-full items-center gap-1 rounded border border-border/80 bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] text-foreground/85"
            >
              <FileCode2 className="size-3 shrink-0 text-muted-foreground" />
              <span className="truncate">
                {loc.path}
                {loc.line !== undefined ? `:${loc.line}` : ''}
              </span>
            </span>
          ))}
        </div>
      ) : null}

      {items.map((item, idx) => {
        if (item.type === 'diff') {
          const oldPart = item.oldText ? splitBoundedLines(item.oldText) : null
          const newPart = item.newText ? splitBoundedLines(item.newText) : null
          return (
            <div key={`diff-${idx}`} className="overflow-hidden rounded-md border border-border/80 bg-background">
              {item.path ? (
                <div className="border-b border-border/70 bg-muted/40 px-2 py-1 font-mono text-[11px] text-muted-foreground">
                  {item.path}
                </div>
              ) : null}
              <pre className="max-h-60 overflow-auto p-1.5 font-mono text-[11px] leading-4">
                {oldPart?.lines.map((line, i) => (
                  <div key={`o-${i}`} className="bg-red-50 px-1.5 text-red-900">
                    -{line}
                  </div>
                ))}
                {oldPart?.truncated ? (
                  <div className="px-1.5 text-muted-foreground">…</div>
                ) : null}
                {newPart?.lines.map((line, i) => (
                  <div key={`n-${i}`} className="bg-emerald-50 px-1.5 text-emerald-900">
                    +{line}
                  </div>
                ))}
                {newPart?.truncated ? (
                  <div className="px-1.5 text-muted-foreground">…</div>
                ) : null}
              </pre>
            </div>
          )
        }
        if (item.type === 'terminal') {
          return (
            <div key={`term-${idx}`} className="rounded-md border border-border/80 bg-muted/30 p-2">
              <div className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
                <Terminal className="size-3 shrink-0" />
                <span>{item.terminalId || 'terminal'}</span>
              </div>
              {item.output ? (
                <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-4 text-foreground/90">
                  {item.output}
                </pre>
              ) : null}
            </div>
          )
        }
        return (
          <pre
            key={`content-${idx}`}
            className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/80 bg-muted/30 p-2 font-mono text-[11px] leading-4 text-foreground/90"
          >
            {item.text}
          </pre>
        )
      })}
    </div>
  )
}
