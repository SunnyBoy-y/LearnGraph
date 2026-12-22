import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { useEffect } from 'react'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value'
import { ChatCanvasPage } from '@/features/chat/chat-pages'
import { TooltipProvider } from '@/components/ui/tooltip'
import { apiClient } from '@/api/client'
import type { Message, Session } from '@/types/sessions'
import '@/index.css'

// Real chat canvas and storage, synthetic API/model data. No live account is used.
const key = 'lg:qa:issue31:'
const workspace = 'issue31-preview'
const params = new URLSearchParams(location.search)
const sessionId = params.has('existing') ? 'existing' : 'created'
const session = { id: sessionId, workspace_id: workspace, title: '刷新验证', status: 'active', memory_enabled: true, model_snapshot: {}, context_capsule: {} } as Session
const messages = (): Message[] => JSON.parse(localStorage.getItem(key + 'messages') || '[]')
const provider = { id: 'preview', provider_type: 'openai_compatible_chat', display_name: '本地验证模型', enabled: true, remote_capability: true, capabilities: { default_model: 'preview-model' } }

apiClient.get = (async (path: string) => {
  if (path.startsWith('/acp/sessions/')) return null
  if (path === '/providers') return [provider]
  if (path === '/providers/preview/models') return { models: [{ id: 'preview-model', roles: ['llm'], enabled: true, remote: true, streaming: true }] }
  if (path === '/settings') return [{ key: 'chat.default_response_mode', value: { response_mode: 'fast' } }]
  if (path === '/sessions') return params.has('existing') || messages().length ? [session] : []
  if (path.endsWith('/context-usage')) return { session_id: sessionId, estimated_tokens: 200, input_budget_tokens: 100000, compaction_threshold_tokens: 80000, remaining_tokens: 99800, used_ratio: 0.002, context_window_tokens: 128000, compaction_ratio: 0.8, message_count: messages().length }
  if (path === `/sessions/${sessionId}/messages`) return { items: messages(), total_count: messages().length, has_more_before: false }
  if (path.startsWith(`/sessions/${sessionId}/messages/`)) {
    if (path.endsWith('/events')) return []
    return messages().find(message => path.endsWith('/' + message.id))
  }
  return []
}) as typeof apiClient.get
apiClient.getConditional = (async (path: string) => ({ notModified: false, etag: null, data: await apiClient.get(path) })) as typeof apiClient.getConditional
apiClient.post = (async (path: string) => {
  if (path === '/sessions') return session
  if (path === '/sessions/opening-prompts') return { prompts: [] }
  if (path.endsWith('/auto-title')) return session
  throw new Error('Preview does not implement ' + path)
}) as typeof apiClient.post
apiClient.postSse = ((_path: string, request: { content: string }) => (async function* () {
  const user = { id: 'preview-user', workspace_id: workspace, session_id: sessionId, role: 'user', status: 'completed', content: request.content, parts: [], provider_trace: {}, created_at: new Date().toISOString() } as Message
  const reply = '正在生成回答，刷新页面验证草稿。'
  const assistant = { ...user, id: 'preview-assistant', parent_message_id: user.id, role: 'assistant', status: 'streaming', content: reply,
    parts: [{ id: 'preview-text', type: 'text', status: 'streaming', content: reply, sequence: 1 }],
  } as Message
  localStorage.setItem(key + 'messages', JSON.stringify([user, assistant]))
  localStorage.setItem(key + 'sends', String(Number(localStorage.getItem(key + 'sends') || 0) + 1))
  yield { event: 'message.accepted', rawData: '', data: { type: 'message.accepted', message_id: assistant.id, payload: { user_message_id: user.id } } }
  yield { event: 'part.delta', rawData: '', data: { type: 'part.delta', part: { id: 'preview-text', type: 'text', status: 'streaming', sequence: 1, content_delta: assistant.content } } }
  await new Promise<void>(() => {})
})()) as typeof apiClient.postSse

export function Page() {
  const route = useLocation()
  useEffect(() => { sessionStorage.setItem(key + 'route', route.pathname) }, [route.pathname])
  return <><aside style={{ padding: '10px 16px', fontSize: 13, borderBottom: '1px solid #ddd' }}>Issue #31 交互预览 · 真实聊天组件与浏览器存储 · 模型和接口为测试数据 · 发送后可刷新页面</aside><ChatCanvasPage /></>
}
const user = { authenticated: true, workspaceId: workspace, userId: 'preview', username: 'preview', effectivePermissions: [] } as unknown as AuthContextValue
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false }, mutations: { retry: false } } })
createRoot(document.getElementById('root')!).render(<AuthContext.Provider value={user}><QueryClientProvider client={client}><TooltipProvider><MemoryRouter initialEntries={[sessionStorage.getItem(key + 'route') || `/w/${workspace}/chat/${params.has('existing') ? sessionId : 'new'}`]}><Routes><Route path="/w/:workspaceId/chat/:sessionId" element={<Page />} /></Routes></MemoryRouter></TooltipProvider></QueryClientProvider></AuthContext.Provider>)
