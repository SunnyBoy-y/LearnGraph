import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value'
import { ChatCanvasPage } from '@/features/chat/chat-pages'
import { TooltipProvider } from '@/components/ui/tooltip'
import { apiClient } from '@/api/client'
import { registerSessionStream } from '@/lib/session-streams'
import { setSessionComposerPrefs } from '@/lib/session-composer-prefs'
import { writeComposerField } from '@/features/chat/composer-session-state'
import type { QueuedTurnRecord } from '@/api/queued-turns'
import type { Message, Session } from '@/types/sessions'
import '@/index.css'

// Product components with synthetic API/stream state; never connects to a live account.
const params = new URLSearchParams(location.search)
document.documentElement.classList.toggle('dark', params.has('dark'))
const before = params.has('before') && params.get('baseline')
const PageComponent = before
  ? (await import(/* @vite-ignore */ '/@fs/' + params.get('baseline'))).ChatCanvasPage as typeof ChatCanvasPage
  : ChatCanvasPage
const workspace = 'queue-edit-preview'
const sessions = ['A', 'B'].map(id => ({ id, workspace_id: workspace, title: `会话 ${id}`, status: 'active',
  memory_enabled: true, model_snapshot: {}, context_capsule: {} } as Session))
const now = new Date().toISOString()
const messages = [
  { id: 'preview-user', session_id: 'A', role: 'user', status: 'completed', content: '请帮我整理下周的学习计划。', parts: [], provider_trace: {}, created_at: now },
  { id: 'preview-answer', session_id: 'A', role: 'assistant', status: 'streaming',
    content: '正在整理各科的学习重点和复习顺序…',
    parts: [{ id: 'preview-text', type: 'text', status: 'streaming', sequence: 1, content: '正在整理各科的学习重点和复习顺序…' }], provider_trace: {}, created_at: now },
] as Message[]
let queue: QueuedTurnRecord[] = ['请把每天的安排控制在两个小时以内。', '另外加上周末的复盘和错题整理。'].map((content, index) => ({
  id: `preview-queue-${index}`, workspace_id: workspace, session_id: 'A', created_by: 'preview', client_request_id: `preview-client-${index}`,
  position: index, status: 'queued', content, payload: {}, dispatched_message_id: null, created_at: now, updated_at: now,
}))
for (const session of sessions) {
  setSessionComposerPrefs(session.id, { responseMode: 'fast', thinkingMode: 'off', providerId: 'preview', modelId: 'preview-model' })
  writeComposerField(`${workspace}:${session.id}`, 'text', session.id === 'A' ? '这是我还没写完的下一条草稿。' : '', '')
  writeComposerField(`${workspace}:${session.id}`, 'queueEdit', { itemId: '', text: '' }, { itemId: '', text: '' })
  writeComposerField(`${workspace}:${session.id}`, 'queue', [], [])
}
registerSessionStream('A', new AbortController(), 'preview-answer')
apiClient.get = (async (path: string) => {
  if (path.startsWith('/acp/sessions/')) return null
  if (path === '/sessions') return sessions
  if (path === '/settings') return []
  if (path.endsWith('/context-usage')) return { estimated_tokens: 200, input_budget_tokens: 100000, compaction_threshold_tokens: 80000,
    remaining_tokens: 99800, used_ratio: 0.002, context_window_tokens: 128000, compaction_ratio: 0.8, message_count: 2 }
  if (path === '/providers') return [{ id: 'preview', provider_type: 'openai_compatible_chat', display_name: '本地验证模型', enabled: true, remote_capability: true, capabilities: { default_model: 'preview-model' } }]
  if (path === '/providers/preview/models') return { models: [{ id: 'preview-model', roles: ['llm'], enabled: true, remote: true, streaming: true }] }
  if (path.endsWith('/queued-turns')) return { items: path.includes('/A/') ? queue : [] }
  if (path.endsWith('/messages')) return { items: path.includes('/A/') ? messages : [], total_count: 2, has_more_before: false }
  if (path.endsWith('/events')) return []
  if (path.includes('/messages/preview-answer')) return messages[1]
  return []
}) as typeof apiClient.get
apiClient.getConditional = (async (path: string) => ({ notModified: false, etag: null, data: await apiClient.get(path) })) as typeof apiClient.getConditional
apiClient.patch = (async (path: string, body: { content: string }) => {
  const item = queue.find(item => path.endsWith('/' + item.id))
  if (!item) throw new Error('Unknown preview queue item')
  if (window.__queueEditFailNext) { window.__queueEditFailNext = false; throw new Error('模拟网络失败') }
  await new Promise(resolve => setTimeout(resolve, 120))
  queue = queue.map(entry => entry.id === item.id ? { ...entry, content: body.content } : entry)
  return queue.find(entry => entry.id === item.id)!
}) as typeof apiClient.patch
let translations = 0
apiClient.post = (async (path: string, body?: { text: string; provider_id: string; model_id: string }) => {
  if (path === '/sessions/translate-selection') {
    if (body?.text !== messages[0].content || body.provider_id !== 'preview' || body.model_id !== 'preview-model') {
      throw new Error('Unexpected translation input')
    }
    if (++translations === 1) throw new Error('Offline preview')
    return { translated_text: 'Please organize my study plan for next week.' }
  }
  if (path.endsWith('/auto-title')) return sessions[0]
  if (path === '/sessions/opening-prompts') return { prompts: [] }
  throw new Error('Preview does not implement ' + path)
}) as typeof apiClient.post
declare global { interface Window { __queueEditFailNext?: boolean } }
export function Preview() {
  const navigate = useNavigate()
  return <main style={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}>
    <aside style={{ padding: '10px 16px', fontSize: 12, borderBottom: '1px solid var(--border)', display: 'flex', gap: 12, flexWrap: 'wrap' }}>
      <span>{before ? '修改前' : '修改后'} · 真实聊天组件 · 模拟接口与生成状态</span>
      <button onClick={() => navigate(`/w/${workspace}/chat/A`)}>会话A</button>
      <button onClick={() => navigate(`/w/${workspace}/chat/B`)}>会话B</button>
      <button onClick={() => { window.__queueEditFailNext = true }}>模拟下一次保存失败</button>
      <button onClick={() => document.documentElement.classList.toggle('dark')}>切换浅色 / 深色</button>
    </aside>
    <div style={{ flex: 1, minHeight: 0 }}><PageComponent /></div>
  </main>
}
const user = { authenticated: true, workspaceId: workspace, userId: 'preview', username: 'preview', effectivePermissions: [] } as unknown as AuthContextValue
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false }, mutations: { retry: false } } })
createRoot(document.getElementById('root')!).render(<AuthContext.Provider value={user}><QueryClientProvider client={client}><TooltipProvider><MemoryRouter initialEntries={[`/w/${workspace}/chat/A`]}><Routes><Route path="/w/:workspaceId/chat/:sessionId" element={<Preview />} /></Routes></MemoryRouter></TooltipProvider></QueryClientProvider></AuthContext.Provider>)
