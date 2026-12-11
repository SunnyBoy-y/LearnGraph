import { useState, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider, useInfiniteQuery } from '@tanstack/react-query'
import { SessionProjects } from '@/components/layout/session-projects'
import { useSessionNavigator } from '@/components/layout/use-session-navigator'
import { TooltipProvider } from '@/components/ui/tooltip'
import { apiClient } from '@/api/client'
import { listProjectPage } from '@/api/workflow'
import '@/index.css'
import '@/components/layout/sidebar-navigation.css'

type Props = ComponentProps<typeof SessionProjects>
const noop = () => {}
const titles = ['计算机操作系统', '浙江科技大学课程', 'IT 服务管理', 'CET-6 复习计划', '简历与面试', '大学英语六级', '操作系统原理', '计算机网络', '数据库系统', 'Java 微服务', 'SQL 查询与实践', '软件工程', '数据结构']
const projects = titles.map((title, index) => ({ id: `project-${index}`, title, status: 'active', sessions: [] }))
const sessions = titles.map((title, index) => ({ id: `recent-${index}`, title: `${title}学习讨论`, pinned: false, status: 'active', has_children: false }))
const control = { requests: [] as { path: string; offset: number; limit: number }[], failProject: false, failRecent: false }
Object.assign(window, { sidebarPreview: control })
apiClient.get = (async (path: string, options?: { query?: Record<string, unknown> }) => {
  const query = options?.query ?? {}
  const offset = Number(query.offset ?? query.cursor ?? 0), limit = Number(query.limit ?? 20)
  control.requests.push({ path, offset, limit })
  await new Promise(resolve => setTimeout(resolve, 180))
  if (path === '/projects') {
    if (control.failProject) { control.failProject = false; throw new Error('Preview project failure') }
    return projects.slice(offset, offset + limit)
  }
  if (path === '/sessions/page') {
    if (control.failRecent) { control.failRecent = false; throw new Error('Preview recent failure') }
    const next = offset + limit
    return { items: sessions.slice(offset, next), has_more: next < sessions.length, has_previous: false, next_cursor: next < sessions.length ? String(next) : null, previous_cursor: null }
  }
  throw new Error(`Unexpected preview request: ${path}`)
}) as typeof apiClient.get

function Preview() {
  const [before, setBefore] = useState(new URLSearchParams(location.search).has('before'))
  const [folders, setFolders] = useState({})
  const pages = useInfiniteQuery({ queryKey: ['preview-projects'], initialPageParam: 0,
    queryFn: ({ pageParam }) => listProjectPage('recent_activity', pageParam),
    getNextPageParam: (page, all) => page.length === 5 ? all.flat().length : undefined, retry: false })
  const navigator = useSessionNavigator('pagination-preview')
  const props: Props = {
    navigator, projects: before ? projects : (pages.data?.pages.flat() ?? []).map(project => ({ ...project, sessions: [] })),
    ungroupedSessions: before ? sessions : navigator.data,
    projectPaging: before ? undefined : { hasMore: Boolean(pages.hasNextPage), pending: pages.isFetching, failed: pages.isError, load: () => { if (!pages.isFetching) void pages.fetchNextPage() } },
    workspaceId: 'pagination-preview', activeSessionId: '', creatingConversation: false, folderState: folders,
    onToggleFolder: (kind, id, open) => setFolders(current => ({ ...current, [`${kind}:${id}`]: open })), onToggleFolders: noop,
    onCreateProject: async () => '', onSelectProject: noop, onSelectSession: noop, onCreateConversation: async () => {}, onRequestProjectDeletion: noop,
    onRenameProject: noop, onToggleProjectArchive: noop, onMoveSession: noop, onRequestSessionBatchDeletion: noop,
    onRequestMixedBatchDeletion: noop, onRequestSessionDeletion: noop, onRenameSession: async () => true,
    onToggleSessionPin: noop, onToggleSessionArchive: noop, onShareSession: noop,
  }
  return <TooltipProvider><main style={{ height: '100dvh', display: 'grid', gridTemplateRows: 'auto minmax(0,1fr)', color: 'var(--foreground)', background: 'var(--background)' }}>
    <header className="flex flex-wrap items-center gap-4 border-b p-3 text-sm"><strong>LearnGraph 侧栏分批展开预览</strong><label><input type="checkbox" checked={before} onChange={event => setBefore(event.target.checked)} /> 修改前（全量状态重建）</label><label><input type="checkbox" onChange={event => document.documentElement.classList.toggle('dark', event.target.checked)} /> 深色</label><span>真实组件 / 模拟分页数据</span></header>
    <div className="flex min-h-0"><aside className={`sidebar-nav${innerWidth <= 1024 ? ' is-mobile' : ''}`} style={{ width: 320, maxWidth: '100%', borderRight: '1px solid var(--border)', display: 'flex', flexDirection: 'column' }}>
      <h1 className="p-5 text-xl font-semibold">LearnGraph</h1><nav className="grid gap-3 px-5 pb-5 text-sm"><span>新对话</span><span>图谱</span><span>资料</span><span>产物</span></nav>
      <div className="sidebar-nav__scroll min-h-0 flex-1 overflow-y-auto px-3"><SessionProjects {...props} /></div>
      <footer className="border-t p-4 text-sm">学习空间</footer>
    </aside><section className="hidden flex-1 items-center justify-center text-sm text-muted-foreground sm:flex">学习工作区</section></div>
  </main></TooltipProvider>
}

createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })}><Preview /></QueryClientProvider>)
