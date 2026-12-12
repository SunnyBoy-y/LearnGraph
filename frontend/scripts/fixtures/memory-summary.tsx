import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { TooltipProvider } from '@/components/ui/tooltip'
import '@/index.css'

const dimensions = [
  { key: 'current_state', title: '学习与职业', paragraphs: [{ text: '你正在学习软件工程，希望成为 AI 应用或 Agent 研发工程师，也关注后端方向。你已有编程基础，近期在系统梳理数据结构、操作系统与计算机网络，希望通过具体例子和练习理解概念。', atom_ids: ['study'] }] },
  { key: 'engineering_projects', title: '项目与工程实践', paragraphs: [{ text: '你持续参与 LearnGraph 的开发，关注对话式学习、长期记忆、资料阅读与工具编排。你倾向于把复杂方案整理成具体、可执行的改动，并在完成后检查真实页面和测试结果。', atom_ids: ['projects'] }] },
  { key: 'learning_style', title: '产品与表达偏好', paragraphs: [{ text: '你偏好简洁直接的阅读体验，希望内容本身成为重点。界面评审时，你通常提供截图作为参考，重视信息层级、留白和窄屏体验；涉及前端修改，希望看到可以直接打开的预览。', atom_ids: ['preferences'] }] },
  { key: 'research_topics', title: '持续关注', paragraphs: [{ text: '你持续关注 Agent 工程、记忆检索与上下文组织，也在探索如何通过 LearnGraph 支持课程复习和单个文档的深入学习。对新的产品方案，你更关注实际使用过程和可验证的结果。', atom_ids: ['topics'] }] },
]
const profile = {
  id: 'preview', workspace_id: 'preview', owner_subject_id: 'preview', version: 1,
  status: 'ready', scope: 'workspace', source_count: 12,
  overview: '你是一名软件工程专业的学习者，关注 AI 应用与 Agent 开发。你通过项目实践推进学习，重视清晰的产品体验，偏好把复杂问题转化为可执行的步骤。',
  dimensions, structured_sections: [], markdown: '', source_atom_ids: [], source_fingerprint: 'preview',
  generated_at: new Date().toISOString(), updated_at: new Date().toISOString(), stale_reason: '',
}
const nativeFetch = globalThis.fetch.bind(globalThis)
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.origin)
  if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init)
  if (url.pathname.endsWith('/memory/profile/refresh')) {
    document.documentElement.dataset.summaryRefreshes = String(Number(document.documentElement.dataset.summaryRefreshes || 0) + 1)
  }
  let data: unknown = []
  if (url.pathname.endsWith('/memory/profile') || url.pathname.endsWith('/memory/profile/refresh')) data = profile
  else if (url.pathname.endsWith('/memory/management/counts')) data = { total: 12, current: 12, archived: 0, legacy: 0, categories: { all: {}, current: {}, archive: {} }, pending: { drafts: 0, needs_confirmation: 0, disputed: 0, inferred: 0 } }
  else if (url.pathname.endsWith('/memory/enhancement')) data = { workspace_id: 'preview', extraction: {}, summarization: {}, embedding: {} }
  else if (url.pathname.endsWith('/memory/policy')) data = { workspace_enabled: true, workspace_recall_enabled: true }
  else if (url.pathname.endsWith('/auth/me')) data = { id: 'preview', username: 'preview', display_name: 'Preview', is_system_admin: false }
  else if (url.pathname.includes('/user-preferences/')) data = { value: {}, revision: 1 }
  else if (url.pathname.endsWith('/memory/management/page')) data = { items: [], total: 0, page: 1 }
  return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })
}
// Install fixtures before the API singleton captures fetch.
const { MemoryPage } = await import('@/features/memory/memory-page')
const { AuthProvider } = await import('@/features/auth/auth-context')
document.documentElement.classList.toggle('dark', new URLSearchParams(location.search).has('dark'))
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
const root = createRoot(document.getElementById('root')!)
root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/w/preview/memory']}><TooltipProvider><AuthProvider>
  <style>{`body{margin:0}.summary-preview-label{padding:8px 20px;border-bottom:1px solid var(--border);font-size:12px;color:var(--muted-foreground)}.summary-preview-main{min-height:calc(100dvh - 36px);background:var(--background)}`}</style>
  <div className="summary-preview-label">LearnGraph / 记忆摘要 / 示例数据预览，非真实用户记忆</div>
  <main className="summary-preview-main"><Routes><Route path="/w/:workspaceId/memory" element={<MemoryPage />} /></Routes></main>
</AuthProvider></TooltipProvider></MemoryRouter></QueryClientProvider>)
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount())
