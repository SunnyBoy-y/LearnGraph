import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value'
import { Toaster } from 'sonner'
import type { Paper, PaperImportResponse } from '@/types/papers'
import type { FileRecord } from '@/types/files'
import type { SourceRecord } from '@/types/workflow'
import '@/index.css'

const params = new URLSearchParams(location.search)
const workspaceId = 'paper-import-preview'
const paper: Paper = {
  provider: 'arxiv', paper_id: '2401.12345v1', title: 'Evidence and Learning: A Paper Reader Demonstration',
  authors: ['Example Researcher'], year: 2024, published_at: '2024-01-22', venue: 'Synthetic example', doi: null,
  url: 'https://example.org/papers/demo', abstract: 'Synthetic metadata for interface verification. Saving the PDF is separate from reading excerpts, indexing, and asking questions.',
  pdf_url: 'https://example.org/papers/demo.pdf', open_access: true, publication_type: 'preprint', cited_by_count: null,
  fetched_at: '2026-12-12T00:00:00Z', evidence_kind: 'abstract', page_read: false,
}
const source: SourceRecord = { id: 'paper-source-demo', workspace_id: workspaceId, provider_id: 'papers:arxiv', source_url: paper.url,
  final_url: paper.url, title: paper.title, content: paper.abstract, content_hash: 'example-metadata-hash', content_type: 'text/plain',
  authorized_domain: 'example.org', cache_status: 'abstract', created_at: '2026-12-12T00:00:00Z',
  metadata_json: { kind: 'paper', paper, page_read: false, evidence_kind: 'abstract', bibtex: '@misc{demo,title={Synthetic paper}}' } }
function makePdf() {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  for (let page = 1; page <= 2; page++) {
    const lines = ['SYNTHETIC PAPER - INTERFACE VERIFICATION ONLY', '', `Page ${page}: Evidence and Learning`, '',
      ...Array.from({ length: 24 }, (_, index) => `${index + 1}. Evidence should remain connected to its source.`)]
    const stream = `BT /F1 12 Tf 60 740 Td 20 TL ${lines.map((line, index) => `${index ? 'T* ' : ''}(${line}) Tj`).join('\n')} ET`
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + (page - 1) * 2} 0 R >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  }
  let data = '%PDF-1.4\n'
  const offsets = [0]
  objects.forEach((object, index) => { offsets.push(data.length); data += `${index + 1} 0 obj\n${object}\nendobj\n` })
  const xref = data.length
  data += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  return new TextEncoder().encode(data)
}
const pdf = makePdf()
const file: FileRecord = { id: 'paper-file-demo', workspace_id: workspaceId, original_name: 'Evidence and Learning [arxiv-2401.12345v1].pdf',
  mime_type: 'application/pdf', size_bytes: pdf.length, sha256: 'b'.repeat(64), created_at: '2026-12-12T00:00:00Z', storage_status: 'stored',
  parse_status: 'not_requested', parse_capability: 'built_in_document', parser_name: null, parser_version: null, source: 'library_upload' }
const original = { file, source_id: source.id, provider: paper.provider, paper_id: paper.paper_id,
  original_url: 'https://cdn.example.org/paper.pdf', document_sha256: file.sha256 }
const selectedPaper = (provider: Paper['provider']): Paper => provider === 'openalex' ? { ...paper, provider, paper_id: 'W1234567890' } : paper
const selectedSource = (value: Paper): SourceRecord => ({ ...source, provider_id: `papers:${value.provider}`, metadata_json: { ...source.metadata_json, paper: value } })
let storedOriginal = original
let storedSource = source
let imported = params.has('imported')
const nativeFetch = globalThis.fetch.bind(globalThis)
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.origin)
  if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init)
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
  const calls = JSON.parse(document.documentElement.dataset.paperImportCalls ?? '[]')
  const workspace = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('X-Workspace-ID')
  document.documentElement.dataset.paperImportCalls = JSON.stringify([...calls, { path: url.pathname, method, body, workspace }])
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
  if (url.pathname.endsWith('/papers/search')) return json({ query: body.query, provider: body.provider, results: [selectedPaper(body.provider)], notice: '示例元数据，未访问真实论文服务。' })
  if (url.pathname.endsWith('/papers/import')) {
    if (document.documentElement.dataset.paperPreviewReadOnly === 'true') return json({ error: { code: 'forbidden', message: '只读成员不能导入文件' } }, 403)
    if (!imported && !body.authorized_domains.includes('cdn.example.org')) return json({ error: { code: 'paper_redirect_authorization_required', message: 'PDF 跳转到了尚未授权的域名', details: { hostname: 'cdn.example.org' } } }, 403)
    const reused = imported
    imported = true
    const resolved = selectedPaper(body.provider)
    storedSource = selectedSource(resolved)
    storedOriginal = { ...original, provider: resolved.provider, paper_id: resolved.paper_id }
    return json({ ...storedOriginal, source: storedSource, reused } satisfies PaperImportResponse)
  }
  if (url.pathname.endsWith(`/papers/library/${source.id}/documents`)) return json(imported ? [storedOriginal] : [])
  if (url.pathname.endsWith('/papers/library')) return json([storedSource])
  if (url.pathname.endsWith('/papers/save')) return json(selectedSource(selectedPaper(body.provider)))
  if (url.pathname.endsWith('/papers/read')) return json({ paper: selectedPaper(body.provider), url: original.original_url, content_hash: file.sha256, excerpts: [{ locator: 'page:2', content: 'Synthetic excerpt, not an indexing result.' }], evidence_kind: 'full_text', page_read: true, truncated: false, notice: '只展示已返回的片段。' })
  if (url.pathname.endsWith(`/${file.id}/content`)) {
    const range = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('Range')?.match(/bytes=(\d+)-(\d+)/)
    const start = range ? Number(range[1]) : 0, end = Math.min(pdf.length, range ? Number(range[2]) + 1 : pdf.length)
    return new Response(pdf.slice(start, end), { status: range ? 206 : 200, headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(end - start), 'Content-Range': `bytes ${start}-${end - 1}/${pdf.length}` } })
  }
  if (url.pathname.endsWith('/files')) return json(imported ? [file] : [])
  if (url.pathname.endsWith(`/files/${file.id}`)) return json(file)
  if (url.pathname.endsWith('/sources')) return json([storedSource])
  if (url.pathname.endsWith(`/sources/${source.id}`)) return json(storedSource)
  if (url.pathname.endsWith('/reading-state')) return json({ state: { last_location: { page: 1, total_pages: 2 }, visited_locations: [], total_units: 2 } })
  if (method === 'GET') return json([])
  return json({ error: { code: 'preview_unstubbed', message: 'Unstubbed preview mutation' } }, 501)
}
const { PaperSearchPanel } = await import('@/features/resources/paper-panels')
const { SourceDetailDialog } = await import('@/components/resources/source-detail-dialog')
const { DocumentLearningPage } = await import('@/features/resources/document-learning-page')
const { SourcesPage } = await import('@/features/resources/resource-pages')
const noop = () => {}
export function Preview() {
  const location = useLocation()
  document.documentElement.dataset.paperPreviewLocation = location.pathname + location.search
  const [dark, setDark] = useState(params.has('dark'))
  const [saved, setSaved] = useState(params.has('saved'))
  const [readOnly, setReadOnly] = useState(params.has('readonly'))
  document.documentElement.classList.toggle('dark', dark)
  document.documentElement.dataset.paperPreviewReadOnly = String(readOnly)
  const auth: AuthContextValue = { authenticated: true, username: 'preview', userId: 'preview', workspaceId, workspaceName: 'Preview', avatarUrl: null,
    isSystemAdmin: false, mustChangePassword: false, effectivePermissions: readOnly ? ['workspace.read'] : ['workspace.read', 'workspace.write'],
    updateProfile: noop, setWorkspaceId: async () => {}, login: async () => ({ workspaceId, mustChangePassword: false }),
    demoLogin: async () => ({ workspaceId, mustChangePassword: false }), register: async () => ({ workspaceId, mustChangePassword: false }),
    changePassword: async () => {}, deleteAccount: async () => {}, logout: async () => {} }
  return <AuthContext.Provider value={auth}>
    <header className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b px-3 py-2 text-xs text-muted-foreground"><strong>LearnGraph / 论文到 PDF 精读</strong><span className="hidden sm:inline">真实组件 · 合成数据 · 未部署</span>
      <label><input type="checkbox" checked={dark} onChange={event => setDark(event.target.checked)} /> 深色</label>
      {!params.has('library') ? <label><input type="checkbox" checked={saved} onChange={event => setSaved(event.target.checked)} /> 已收藏来源</label> : null}
      <label><input type="checkbox" checked={readOnly} onChange={event => setReadOnly(event.target.checked)} /> 只读成员</label>
    </header>
    <main className="paper-import-main flex min-h-0 flex-1 flex-col overflow-auto"><Routes>
      <Route path="/w/:workspaceId/documents/:fileId" element={<DocumentLearningPage />} />
      <Route path="/w/:workspaceId/sources" element={<SourcesPage />} />
      <Route path="/w/:workspaceId/*" element={<div className="mx-auto w-full max-w-5xl p-4 sm:p-6"><PaperSearchPanel workspaceId={workspaceId} />{saved ? <SourceDetailDialog key={source.id} open source={source} onOpenChange={setSaved} onRequestDelete={noop} /> : null}</div>} />
    </Routes></main>
  </AuthContext.Provider>
}
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false }, mutations: { retry: false } } })
const root = createRoot(document.getElementById('root')!)
root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[params.has('library') ? `/w/${workspaceId}/sources?view=list&folder=unfiled` : `/w/${workspaceId}/search`]}><TooltipProvider><style>{`html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}.paper-import-main>.document-learning-page{height:100%;min-height:0;flex:1}`}</style><Preview /><Toaster /></TooltipProvider></MemoryRouter></QueryClientProvider>)
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount())
