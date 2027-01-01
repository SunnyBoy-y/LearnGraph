import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Moon, Sun } from 'lucide-react'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { apiClient } from '@/api/client'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value'
import { ChatCanvasPage } from '@/features/chat/chat-pages'
import { workspaceQueryKey } from '@/lib/query-keys'
import type { SessionCompaction } from '@/types/sessions'
import '@/index.css'

const workspaceId = 'compaction-preview'
const sessionId = 'study'
const session = { id: sessionId, workspace_id: workspaceId, title: '数据库复习计划', status: 'active', memory_enabled: true, model_snapshot: {}, context_capsule: {} }
const provider = { id: 'preview', provider_type: 'openai_compatible_chat', display_name: '预览模型', enabled: true, remote_capability: true, capabilities: { default_model: 'demo' } }
const turns = [
  '周末我没时间，复习都放在工作日吧。',
  '那就定在**周一、周三、周五**，每次 25 分钟。周末留空，不安排补课。',
  '那周五没做完的题怎么办？',
  '留到下周一。先用 10 分钟补完外连接的题，再用 15 分钟学事务隔离，总共还是 25 分钟。',
]
const messages = turns.map((content, i) => ({
  id: `m${i + 35}`, session_id: sessionId, workspace_id: workspaceId, parent_message_id: i ? `m${i + 34}` : null,
  version: 1, role: i % 2 ? 'assistant' : 'user', status: 'completed', content,
  created_at: `2026-12-28T09:0${i}:00Z`, provider_trace: {},
  parts: i % 2 ? [{ id: `p${i}`, type: 'text', content, sequence: 1, status: 'completed' }] : [],
}))
const compaction: SessionCompaction = {
  id: 'summary-18', session_id: sessionId, last_message_id: 'm36', turn_count: 18, message_count: 36,
  summary: `学习目标
用四周复习数据库原理，重点是事务、索引和 SQL 查询。目标是能根据实际场景解释原理，并独立写出查询语句。

时间安排
用户已将复习时间改为每周一、三、五，每次最多 25 分钟。周六、周日不排任务，原先的周日集中复习已取消。

当前进度
已完成主键、外键和表连接的练习。用户能写出内连接，但还会混淆左连接中把条件放在 ON 和 WHERE 里的区别。

讲解偏好
先用选课表、成绩表等熟悉的例子出题，让用户先尝试。答错后只给一个提示，第二次尝试后再给完整解法。

待确认
本周五练习外连接，下周一开始事务隔离。若当次练习未完成，剩余题目的安排尚未确定。`,
}
const params = new URLSearchParams(location.search)
let showSummary = !params.has('before')
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
const auth = { authenticated: true, workspaceId, userId: 'preview', effectivePermissions: [] } as unknown as AuthContextValue
apiClient.get = (async (path: string) => {
  if (path.startsWith('/acp/sessions/') || path.endsWith('/goal')) return null
  if (path === '/providers') return [provider]
  if (path === '/providers/preview/models') return { models: [{ id: 'demo', roles: ['llm'], enabled: true, remote: true, streaming: true }] }
  if (path === '/settings') return [
    { key: 'chat.context_usage', value: { enabled: !params.has('noStats') } },
    { key: 'chat.suggested_prompts', value: { enabled: false } },
    { key: 'chat.default_response_mode', value: { response_mode: 'fast' } },
  ]
  if (path === '/sessions') return [session]
  if (path === `/sessions/${sessionId}`) return session
  if (path.endsWith('/context-summary')) return showSummary ? compaction : null
  if (path.endsWith('/context-usage')) return {
    session_id: sessionId, estimated_tokens: 12000, input_budget_tokens: 100000, compaction_threshold_tokens: 90000,
    remaining_tokens: 78000, used_ratio: 0.133, context_window_tokens: 100000, compaction_ratio: 0.9, message_count: 38,
    compacted_message_count: 36, compaction: showSummary ? compaction : null,
  }
  if (path.endsWith('/messages')) return { items: messages, total_count: 38, has_more_before: false }
  return []
}) as typeof apiClient.get
apiClient.getConditional = (async (path: string) => ({ notModified: false, etag: null, data: await apiClient.get(path) })) as typeof apiClient.getConditional
apiClient.post = (async () => null) as typeof apiClient.post
apiClient.postSse = (() => { throw new Error('仅预览，不发送消息') }) as typeof apiClient.postSse

export function Preview() {
  const [after, setAfter] = useState(showSummary)
  const [dark, setDark] = useState(false)
  return <div className="flex h-dvh flex-col bg-background text-foreground">
    <header className="flex flex-none items-center justify-between gap-2 border-b px-3 py-2 text-xs text-muted-foreground">
      <span>聊天画布 · 示例数据</span>
      <div className="flex items-center gap-1">
        {[false, true].map(value => <button type="button" key={String(value)} aria-pressed={after === value}
          className="rounded-md px-3 py-2 aria-pressed:bg-muted aria-pressed:text-foreground" onClick={() => {
            showSummary = value
            setAfter(value)
            void client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'context-usage', sessionId) })
          }}>{value ? '改后' : '改前'}</button>)}
        <button type="button" className="p-2" aria-label="切换深浅色" onClick={() => setDark(document.documentElement.classList.toggle('dark'))}>
          {dark ? <Sun size={16} /> : <Moon size={16} />}
        </button>
      </div>
    </header>
    <div className="min-h-0 flex-1"><ChatCanvasPage /></div>
  </div>
}

createRoot(document.getElementById('root')!).render(
  <AuthContext.Provider value={auth}><QueryClientProvider client={client}><TooltipProvider>
    <MemoryRouter initialEntries={[`/w/${workspaceId}/chat/${sessionId}`]}>
      <Routes><Route path="/w/:workspaceId/chat/:sessionId" element={<Preview />} /></Routes>
    </MemoryRouter>
  </TooltipProvider></QueryClientProvider></AuthContext.Provider>,
)
