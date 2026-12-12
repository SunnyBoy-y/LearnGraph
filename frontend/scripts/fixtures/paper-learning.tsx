import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Toaster } from 'sonner'
import type { Paper, PaperReadResponse } from '@/types/papers'
import type { SourceRecord } from '@/types/workflow'
import '@/index.css'

const paper: Paper = {
  provider: 'arxiv', paper_id: '2401.12345', title: 'Retrieval-Augmented Learning: Connecting Evidence and Understanding',
  authors: ['Demo Researcher', 'Example Author'], year: 2024, published_at: '2024-01-22', venue: 'Demonstration only',
  doi: null, url: 'https://example.org/papers/demo', abstract: 'This is a synthetic paper for interface verification. It examines how retrieval, citations, and guided reflection can support learning without treating a generated summary as original evidence.',
  pdf_url: 'https://example.org/papers/demo.pdf', open_access: true, publication_type: 'preprint', cited_by_count: null,
  fetched_at: '2026-12-11T10:00:00Z', evidence_kind: 'abstract', page_read: false,
}
const sections = ['Introduction', 'Related work', 'Method', 'Evidence retrieval', 'Learning workflow', 'Evaluation', 'Limitations', 'Conclusion']
const reading: PaperReadResponse = {
  paper, url: paper.pdf_url!, content_hash: 'a'.repeat(64), evidence_kind: 'full_text', page_read: true, truncated: true,
  notice: '演示正文，非真实论文；只展示返回的片段。',
  excerpts: sections.map((section, index) => ({ locator: `page:${index + 1 + (index > 2 ? 2 : 0)}`, content: `${index + 1}. ${section}\n\n${('A learning system should preserve the connection between a claim and its original evidence. Explicit citations let learners inspect the surrounding context and distinguish a source excerpt from an interpretation. ').repeat(4)}\n\n${index === 4 ? 'Reflection connects new observations to a learner\'s existing knowledge graph.' : 'Results describe this demonstration only; they do not establish a real research finding.'}` })),
}
const source: SourceRecord = {
  id: 'demo-paper', workspace_id: 'paper-preview', provider_id: 'papers:arxiv', source_url: paper.url,
  final_url: reading.url, title: paper.title, content: paper.abstract, content_hash: 'demo', content_type: 'text/plain',
  authorized_domain: 'example.org', cache_status: 'full_text', created_at: '2026-12-11T10:00:00Z',
  metadata_json: { kind: 'paper', page_read: true, excerpts: reading.excerpts, document_sha256: reading.content_hash, truncated: true },
}
const nativeFetch = globalThis.fetch.bind(globalThis)
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.origin)
  if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init)
  if (!url.pathname.startsWith('/api/v1/papers/')) return new Response(JSON.stringify({ error: { message: 'Unstubbed preview endpoint' } }), { status: 501, headers: { 'Content-Type': 'application/json' } })
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
  const data = url.pathname.endsWith('/search') ? { query: body.query, provider: body.provider, results: [{ ...paper, provider: body.provider }], notice: '示例结果，未请求真实学术服务。' }
    : url.pathname.endsWith('/read') ? reading : source
  return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })
}
// Install network stubs before importing the API singleton.
const { PaperSearchPanel, PaperSavedBody } = await import('@/features/resources/paper-panels')
const params = new URLSearchParams(location.search)
export function Preview() {
  const [dark, setDark] = useState(params.has('dark'))
  const [saved, setSaved] = useState(params.has('saved'))
  document.documentElement.classList.toggle('dark', dark)
  return <>
    <header className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b px-4 py-3 text-xs text-muted-foreground">
      <strong className="text-foreground">LearnGraph / 论文学习</strong><span>真实组件 · 隔离示例数据 · 未部署</span>
      <label className="flex items-center gap-1"><input type="checkbox" checked={dark} onChange={event => setDark(event.target.checked)} />深色</label>
      <label className="flex items-center gap-1"><input type="checkbox" checked={saved} onChange={event => setSaved(event.target.checked)} />已保存正文</label>
    </header>
    <main className="mx-auto w-full max-w-5xl p-4 sm:p-6">
      {saved ? <section aria-label="已保存论文" className="min-w-0 space-y-3"><h1 className="text-lg font-medium">{paper.title}</h1><PaperSavedBody key={source.id} source={source} /></section> : <PaperSearchPanel workspaceId="paper-preview" />}
    </main>
  </>
}
const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
const root = createRoot(document.getElementById('root')!)
root.render(<QueryClientProvider client={client}><MemoryRouter><TooltipProvider><Preview /><Toaster /></TooltipProvider></MemoryRouter></QueryClientProvider>)
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount())
