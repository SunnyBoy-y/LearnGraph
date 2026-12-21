import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { FileText, Image, Quote, X } from 'lucide-react'
import { apiClient } from '@/api/client'
import { LazyStreamdown } from '@/components/ai-elements/lazy-streamdown'
import { PreviewableMarkdownPre } from '@/components/chat/html-code-preview'
import { tx } from '@/lib/i18n'
import { workspaceQueryKey } from '@/lib/query-keys'
import type { Citation } from './use-teach-back'

type Fragment = { excerpt: string; before: string; after: string; line: number }
type Box = [number, number, number, number]

function Excerpt({ data, c }: { data: Fragment; c: Citation }) {
  if (c.effect === 'mask')
    return (
      <blockquote>
        {data.before}
        <b> ＿＿＿ </b>
        {data.after}
      </blockquote>
    )
  if (c.kind === 'code')
    return (
      <pre>
        <code>{data.excerpt}</code>
      </pre>
    )
  if (c.kind === 'table') {
    const rows = data.excerpt.split('\n').filter((row) => !/^[-| :]+$/.test(row))
    return (
      <div className="tb-table">
        <table>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>
                {row
                  .replace(/^\||\|$/g, '')
                  .split(/\t|\|/)
                  .map((cell, j) => (
                    <td key={j}>{cell}</td>
                  ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }
  if (c.kind === 'formula' && !/[<>`]|!\[/.test(data.excerpt))
    return <LazyStreamdown>{'$$\n' + data.excerpt.replace(/^\$+|\$+$/g, '') + '\n$$'}</LazyStreamdown>
  return <blockquote>{data.excerpt}</blockquote>
}

function annotate(canvas: HTMLCanvasElement, box: Box, effect: string) {
  const ctx = canvas.getContext('2d')!
  const [x, y, w, h] = box
  const pad = Math.max(4, canvas.width / 150)
  ctx.strokeStyle = '#dc4535'
  ctx.lineWidth = Math.max(2, pad / 2)
  ctx.fillStyle = effect === 'mask' ? '#495365' : 'rgba(255,199,28,.4)'
  if (effect === 'crop') {
    const copy = document.createElement('canvas')
    copy.width = w
    copy.height = h
    copy.getContext('2d')!.drawImage(canvas, x, y, w, h, 0, 0, w, h)
    canvas.width = w
    canvas.height = h
    ctx.drawImage(copy, 0, 0)
  } else if (effect === 'circle') {
    ctx.beginPath()
    ctx.ellipse(x + w / 2, y + h / 2, w / 2 + pad, h / 2 + pad, 0, 0, Math.PI * 2)
    ctx.stroke()
  } else if (effect === 'arrow') {
    const dir = x < canvas.width / 2 ? 1 : -1
    const tip = dir > 0 ? x + w : x
    ctx.beginPath()
    ctx.moveTo(tip + dir * pad * 6, y + h / 2)
    ctx.lineTo(tip, y + h / 2)
    ctx.lineTo(tip + dir * pad * 2, y + h / 2 - pad)
    ctx.moveTo(tip, y + h / 2)
    ctx.lineTo(tip + dir * pad * 2, y + h / 2 + pad)
    ctx.stroke()
  } else if (effect !== 'none') ctx.fillRect(x, y, w, h)
}

async function screenshot(c: Citation, excerpt: string, signal: AbortSignal) {
  const office = c.kind === 'page' && !c.label.split(' · ')[0].toLowerCase().endsWith('.pdf')
  const blob = await apiClient.getBlob(
    '/files/' + encodeURIComponent(c.file_id!) + '/' + (office ? 'preview.pdf' : 'content'),
    { signal },
    64 * 1024 * 1024,
  )
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')!
  let box: Box | undefined
  if (c.kind === 'image') {
    const bitmap = await createImageBitmap(blob)
    const scale = Math.min(1, 1800 / Math.max(bitmap.width, bitmap.height))
    canvas.width = bitmap.width * scale
    canvas.height = bitmap.height * scale
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close()
    if (c.region) box = c.region.map((n, i) => n * (i % 2 ? canvas.height : canvas.width)) as Box
  } else {
    const { loadPdfjs } = await import('@/components/resources/document-previewers')
    const pdfjs = await loadPdfjs()
    const task = pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) })
    try {
      const page = await (await task.promise).getPage(c.page!)
      const size = page.getViewport({ scale: 1 })
      const viewport = page.getViewport({ scale: 1600 / Math.max(size.width, size.height) })
      canvas.width = viewport.width
      canvas.height = viewport.height
      await page.render({ canvas, viewport }).promise
      if (c.effect && c.effect !== 'none') {
        // Only mark a uniquely located extract. For masks cover the entire text run.
        const text = await page.getTextContent()
        const runs = text.items.filter((item) => 'str' in item)
        const compact = (s: string) => s.replace(/\s/g, '')
        const joint = runs.map((r) => compact(r.str)).join('')
        const quote = compact(excerpt),
          start = joint.indexOf(quote)
        if (!quote || start < 0 || joint.lastIndexOf(quote) !== start || viewport.rotation) throw Error('location')
        let offset = 0
        const rects = runs.flatMap((run) => {
          const at = offset
          offset += compact(run.str).length
          if (offset <= start || at >= start + quote.length) return []
          if (run.transform[1] || run.transform[2]) throw Error('rotation')
          const [x, y] = viewport.convertToViewportPoint(run.transform[4], run.transform[5])
          const h = run.height * viewport.scale
          return [[x - 5, y - h * 1.2, x + run.width * viewport.scale + 5, y + h * 0.45]]
        })
        const left = Math.min(...rects.map((r) => r[0])),
          top = Math.min(...rects.map((r) => r[1]))
        box = [left, top, Math.max(...rects.map((r) => r[2])) - left, Math.max(...rects.map((r) => r[3])) - top]
      }
    } finally {
      await task.destroy()
    }
  }
  if (box) annotate(canvas, box, c.effect ?? 'none')
  else if (c.effect === 'mask') throw Error('location')
  return canvas.toDataURL('image/png')
}

type Props = {
  citations?: Citation[]
  sessionId: string
  messageId: string
  workspaceId: string
  diagram?: string
}
export function References({ citations, sessionId, messageId, workspaceId, diagram }: Props) {
  const [index, setIndex] = useState(-1)
  const modal = useRef<HTMLDialogElement>(null)
  const c = citations?.[index]
  const fragment = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'teach-material', sessionId, messageId, index),
    enabled: !!c?.key,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const data = await apiClient.get<Fragment>(
        `/sessions/${sessionId}/teach-back/material/${messageId}/${index}`,
        { signal },
      )
      let image = ''
      if (c?.file_id && (c.kind === 'image' || c.kind === 'page')) {
        image = await screenshot(c, data.excerpt, signal).catch(() => '')
      }
      return { ...data, image }
    },
  })
  const hasDiagram =
    diagram &&
    /^(flowchart|graph)\s/.test(diagram) &&
    !/(click|%%|[<>`]|https?:)/i.test(diagram.replaceAll('-->', ''))
  if (!hasDiagram && !citations?.some((item) => item.key || item.file_id)) return null
  const data = fragment.data
  return (
    <div className="tb-refs">
      {citations?.map((item, i) => {
        if (!item.key && !item.file_id) return null
        const Icon = item.kind === 'image' || item.kind === 'page' ? Image : item.file_id ? FileText : Quote
        return (
          <button
            key={i}
            aria-label={item.label}
            aria-expanded={index === i}
            title={item.label}
            onClick={() => setIndex(index === i ? -1 : i)}
          >
            <Icon size={12} />
            {i + 1}
          </button>
        )
      })}
      {hasDiagram && (
        <button
          title={tx('AI 绘制', 'AI diagram')}
          aria-expanded={index === -2}
          onClick={() => setIndex(index === -2 ? -1 : -2)}
        >
          <Image size={12} />
          AI
        </button>
      )}
      {hasDiagram && index === -2 && (
        <div className="tb-excerpt">
          <small>{tx('AI 绘制', 'AI diagram')}</small>
          <LazyStreamdown codeHighlight="plain" components={{ pre: PreviewableMarkdownPre }}>
            {'```mermaid\n' + diagram + '\n```'}
          </LazyStreamdown>
        </div>
      )}
      {c && (
        <div className="tb-excerpt">
          {c.file_id && c.effect !== 'mask' ? (
            <a
              href={`/w/${workspaceId}/documents/${c.file_id}${c.chunk_id ? '?chunk=' + c.chunk_id : ''}`}
              target="_blank"
              rel="noreferrer"
            >
              {c.label}
            </a>
          ) : (
            <small>{c.session_id ? tx('原对话摘录', 'Excerpt') : c.label}</small>
          )}
          {fragment.isLoading ? (
            <p>{tx('读取原文…', 'Loading…')}</p>
          ) : fragment.isError ? (
            <p>{tx('原文已不可用', 'Source unavailable')}</p>
          ) : data?.image ? (
            <>
              <button className="tb-picture" onClick={() => modal.current?.showModal()}>
                <img src={data.image} alt={c.label} />
              </button>
              <dialog ref={modal} onClick={() => modal.current?.close()}>
                <button title={tx('关闭', 'Close')}>
                  <X />
                </button>
                <img alt={c.label} src={data.image} />
              </dialog>
            </>
          ) : (
            data && (
              <>
                {c.kind === 'page' && <small>{tx('页面预览不可用，显示原文', 'Showing original text')}</small>}
                {c.kind === 'image' ? (
                  <p>{tx('图片暂不可用', 'Image unavailable')}</p>
                ) : (
                  <Excerpt data={data} c={c} />
                )}
              </>
            )
          )}
        </div>
      )}
    </div>
  )
}
