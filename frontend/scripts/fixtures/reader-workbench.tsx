import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Toaster } from 'sonner'
import type { FileRecord } from '@/types/files'
import '@/index.css'
import '@/features/resources/file-library.css'

const params = new URLSearchParams(location.search)
const fileId = 'reader-marks-demo'
const workspaceId = 'reader-preview'
const sourceKey = 'lg:pdf-marks:' + JSON.stringify(['local', workspaceId, fileId])
const rect = { x: 0.11, y: 0.22, width: 0.7, height: 0.025 }
const seedMarks = [
  { id: 'intro', page: 1, kind: 'highlight', text: 'Evidence should remain connected to its source.', rects: [rect] },
  { id: 'method', page: 3, kind: 'note', text: 'A learner checks the original passage before accepting a claim.', note: '方法：先查看原文证据，再判断解释是否成立。', rects: [{ ...rect, y: 0.3 }] },
  { id: 'bookmark', page: 5, kind: 'bookmark', text: '', rects: [] },
  { id: 'limits', page: 6, kind: 'note', text: 'The scope of this demonstration is limited.', note: '限制条件需要结合实验范围一起阅读。', rects: [{ ...rect, y: 0.45 }] },
  { id: 'method-top', page: 3, kind: 'highlight', text: 'Retrieval connects a question to relevant evidence.', rects: [{ ...rect, y: 0.12 }] },
]
if (!localStorage.getItem(sourceKey) || params.has('reset')) localStorage.setItem(sourceKey, JSON.stringify(seedMarks))

function makePdf() {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R 10 0 R 12 0 R 14 0 R] /Count 6 >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  for (let page = 1; page <= 6; page++) {
    const lines = ['SYNTHETIC PAPER - INTERFACE VERIFICATION ONLY', '', `Page ${page}: ${['Introduction', 'Background', 'Method', 'Evaluation', 'Discussion', 'Limitations'][page - 1]}`, '',
      ...Array.from({ length: 26 }, (_, index) => `${index + 1}. Evidence should remain connected to its source. The learner` + '\n' + '    checks the original passage before accepting a claim.')]
    const stream = `BT /F1 10 Tf 66 740 Td 13 TL ${lines.map((line, index) => `${index ? 'T* ' : ''}(${line.replace(/[()\\]/g, '\\$&')}) Tj`).join('\n')} ET`
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + (page - 1) * 2} 0 R >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  }
  let result = '%PDF-1.4\n'
  const offsets = [0]
  objects.forEach((object, index) => { offsets.push(result.length); result += `${index + 1} 0 obj\n${object}\nendobj\n` })
  const xref = result.length
  result += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  return new TextEncoder().encode(result)
}
const pdf = makePdf()
const file: FileRecord = { id: fileId, workspace_id: workspaceId, original_name: 'Evidence and Learning (Demo).pdf', mime_type: 'application/pdf', size_bytes: pdf.length, sha256: 'demo', created_at: '2026-12-11T00:00:00Z', storage_status: 'stored', parse_status: 'pending', parse_capability: 'indexed_qa', parser_name: null, parser_version: null }
const nativeFetch = globalThis.fetch.bind(globalThis)
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.origin)
  if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init)
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
  if (!['GET', 'HEAD'].includes(method)) {
    const mutations = JSON.parse(document.documentElement.dataset.readerPreviewMutations ?? '[]')
    document.documentElement.dataset.readerPreviewMutations = JSON.stringify([...mutations, { path: url.pathname, method }])
  }
  if (url.pathname.endsWith(`/${fileId}/content`)) {
    const range = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('Range')?.match(/bytes=(\d+)-(\d+)/)
    const start = range ? Number(range[1]) : 0
    const end = Math.min(pdf.length, range ? Number(range[2]) + 1 : pdf.length)
    return new Response(pdf.slice(start, end), { status: range ? 206 : 200, headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(end - start), 'Content-Range': `bytes ${start}-${end - 1}/${pdf.length}` } })
  }
  let data: unknown = []
  if (url.pathname.endsWith('/files')) data = [file]
  else if (url.pathname.endsWith(`/files/${fileId}`)) data = file
  else if (url.pathname.endsWith('/reading-state')) data = { state: { last_location: { page: 1, total_pages: 6 }, visited_locations: ['page:1'], total_units: 6 } }
  else if (url.pathname.endsWith('/auth/me')) data = { id: 'preview', username: 'preview', is_system_admin: false }
  else if (url.pathname.includes('/user-preferences/')) data = { value: {}, revision: 1 }
  else if (init?.method && !['GET', 'HEAD'].includes(init.method)) return new Response('{}', { status: 501, headers: { 'Content-Type': 'application/json' } })
  return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })
}
const { DocumentLearningPage } = await import('@/features/resources/document-learning-page')
const { FileWorkspace } = await import('@/features/resources/file-workspace')
const { AuthProvider } = await import('@/features/auth/auth-context')
const noop = () => {}
export function Preview() {
  const [quick, setQuick] = useState(params.has('quick'))
  const [dark, setDark] = useState(params.has('dark'))
  document.documentElement.classList.toggle('dark', dark)
  return <>
    <header className="flex h-10 shrink-0 items-center gap-4 overflow-hidden border-b px-3 text-xs text-muted-foreground"><strong>LearnGraph / PDF 精读</strong><span className="hidden sm:inline">真实组件 · 合成 PDF · 未部署</span><label className="flex shrink-0 items-center gap-1"><input type="checkbox" checked={quick} onChange={event => setQuick(event.target.checked)} />快速预览</label><label className="flex shrink-0 items-center gap-1"><input type="checkbox" checked={dark} onChange={event => setDark(event.target.checked)} />深色</label></header>
    <main className="reader-demo-content flex min-h-0 flex-1 flex-col overflow-hidden">
      {quick ? <FileWorkspace workspaceId={workspaceId} inspectedFile={file} allFiles={[file]} chatFiles={[]} chatOpen={false} activeView="preview" chatSessionId="" chatWidth={320} downloadPending={false} dragType="demo" onActiveViewChange={noop} onBack={noop} onClosePreview={noop} onCloseChat={noop} onOpenChatForFile={noop} onSessionChange={noop} onPickSession={noop} onAddFilesToChat={noop} onRemoveChatFile={noop} onDropLibraryFiles={noop} onIndexFile={noop} onOpenFullReader={() => setQuick(false)} onShowInfo={noop} onDownload={noop} onChatWidthChange={noop} />
        : <Routes><Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" /></Routes>}
    </main>
  </>
}
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
const root = createRoot(document.getElementById('root')!)
root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[`/w/${workspaceId}/documents/${fileId}`]}><TooltipProvider><AuthProvider><style>{`html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}.reader-demo-content>.document-learning-page{height:100%;min-height:0;flex:1}`}</style><Preview /><Toaster /></AuthProvider></TooltipProvider></MemoryRouter></QueryClientProvider>)
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount())
