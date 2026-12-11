import { useState, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { SessionProjects } from '@/components/layout/session-projects'
import { TooltipProvider } from '@/components/ui/tooltip'
import '@/index.css'
import '@/components/layout/sidebar-navigation.css'

type Props = ComponentProps<typeof SessionProjects>
const noop = () => {}
const projects: Props['projects'] = ['计算机操作系统', '计算机网络', 'Java 微服务'].map((title, index) => ({
  id: `p${index}`, title, status: 'active', sessions: ['课程学习计划', '重点概念梳理', '课后练习'].map((name, child) => ({
    id: `s${index}-${child}`, title: name, pinned: false, status: 'active', project_id: `p${index}`,
  })),
}))

function Preview() {
  const [before, setBefore] = useState(false)
  const [folders, setFolders] = useState({})
  const [selected, setSelected] = useState<string>()
  const props: Props = {
    navigator: { scopes: new Map(), retainScopes: noop, load: noop, activate: noop } as unknown as Props['navigator'],
    workspaceId: 'expand-preview', activeSessionId: '', creatingConversation: false, folderState: folders,
    projects, ungroupedSessions: [], selectedProjectId: selected,
    onToggleFolder: (kind, id, open) => setFolders(current => ({ ...current, [`${kind}:${id}`]: open })),
    onToggleFolders: noop, onSelectProject: setSelected, onSelectSession: noop,
    onCreateProject: async () => '', onCreateConversation: async () => {}, onRequestProjectDeletion: noop,
    onRenameProject: noop, onToggleProjectArchive: noop, onMoveSession: noop, onRequestSessionBatchDeletion: noop,
    onRequestMixedBatchDeletion: noop, onRequestSessionDeletion: noop, onRenameSession: async () => true,
    onToggleSessionPin: noop, onToggleSessionArchive: noop, onShareSession: noop,
  }
  return <TooltipProvider><main className="flex h-dvh flex-col">
    <header className="flex flex-wrap items-center gap-4 border-b p-3 text-sm">
      <strong>LearnGraph 项目展开预览</strong>
      <label><input type="checkbox" checked={before} onChange={event => { setBefore(event.target.checked); setFolders({}) }} /> 修改前（交互重建）</label>
      <label><input type="checkbox" onChange={event => document.documentElement.classList.toggle('dark', event.target.checked)} /> 深色</label>
    </header>
    <aside className="sidebar-nav flex min-h-0 flex-1 flex-col border-r" style={{ width: 288, maxWidth: '100%' }}>
      <h1 className="p-5 text-xl font-semibold">LearnGraph</h1>
      <div className="sidebar-nav__scroll min-h-0 flex-1 overflow-auto p-3" onClickCapture={event => {
        if (!before) return
        const button = (event.target as HTMLElement).closest('.sidebar-project__header')
        if (button) { event.stopPropagation(); setSelected(projects.find(project => button.textContent === project.title)?.id) }
      }}><SessionProjects {...props} /></div>
    </aside>
  </main></TooltipProvider>
}
createRoot(document.getElementById('root')!).render(<Preview />)
