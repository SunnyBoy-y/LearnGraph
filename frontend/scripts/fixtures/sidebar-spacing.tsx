import { useState, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { SessionProjects } from '@/components/layout/session-projects'
import { TooltipProvider } from '@/components/ui/tooltip'
import '@/index.css'
import '@/components/layout/sidebar-navigation.css'

type Props = ComponentProps<typeof SessionProjects>
const noop = () => {}
const titles = ['优化ER图布局布线', '优化图布局算法', '分支 · 讨论本体建模', '每日调研 LearnGraph体验', '整理考点', '论文可行性评审', '讨论本体建模', '本地决策模型大小', '缓存命中原理解析']
const baseline = `@media(min-width:1025px){
 .sidebar-nav:not(.is-mobile) .sidebar-project__session{min-height:32px;font-size:13px;line-height:1.35}
 .dark .sidebar-nav:not(.is-mobile) .sidebar-project__session{font-size:14px;line-height:1.5}
 .sidebar-nav:not(.is-mobile) .sidebar-project__session-title{padding-block:6px}
 .sidebar-nav:not(.is-mobile) .sidebar-project__session--ungrouped{padding-left:10px}
 .sidebar-nav:not(.is-mobile) .sidebar-section__heading{padding-left:10px}
 .sidebar-nav:not(.is-mobile) .sidebar-section__toggle{font-size:12px;font-weight:600}
 html:not(.dark) .sidebar-nav:not(.is-mobile) .sidebar-project__session:not(.is-active){color:var(--foreground)}
}`

function Preview() {
  const [before, setBefore] = useState(new URLSearchParams(location.search).has('before'))
  const [folders, setFolders] = useState({})
  const [active, setActive] = useState('recent-0')
  const props: Props = {
    navigator: { scopes: new Map(), activate: noop, retainScopes: noop, load: noop } as unknown as Props['navigator'],
    workspaceId: 'spacing-preview', activeSessionId: active, creatingConversation: false, folderState: folders,
    projects: [], ungroupedSessions: titles.map((title, index) => ({ id: `recent-${index}`, title, pinned: index === 0, status: 'active' })),
    onToggleFolder: (kind, id, open) => setFolders(current => ({ ...current, [`${kind}:${id}`]: open })), onToggleFolders: noop,
    onCreateProject: async () => '', onSelectProject: noop, onSelectSession: setActive, onCreateConversation: async () => {}, onRequestProjectDeletion: noop,
    onRenameProject: noop, onToggleProjectArchive: noop, onMoveSession: noop, onRequestSessionBatchDeletion: noop,
    onRequestMixedBatchDeletion: noop, onRequestSessionDeletion: noop, onRenameSession: async () => true,
    onToggleSessionPin: noop, onToggleSessionArchive: noop, onShareSession: noop,
  }
  return <TooltipProvider>
    {before && <style>{baseline}</style>}
    <main style={{ height: '100dvh', display: 'flex', flexDirection: 'column', background: 'var(--background)', color: 'var(--foreground)' }}>
      <header className="flex flex-wrap items-center gap-4 border-b p-3 text-sm">
        <strong>LearnGraph 侧栏间距预览</strong>
        <label><input type="checkbox" checked={before} onChange={event => setBefore(event.target.checked)} /> 修改前</label>
        <label><input type="checkbox" onChange={event => document.documentElement.classList.toggle('dark', event.target.checked)} /> 深色</label>
        <span>真实组件 / 示例会话；修改前样式重建</span>
      </header>
      <div className="flex min-h-0 flex-1">
        <aside className={`sidebar-nav${innerWidth <= 1024 ? ' is-mobile' : ''}`} style={{ width: 240, maxWidth: '100%', display: 'flex', flexDirection: 'column', borderRight: '1px solid var(--border)' }}>
          <h1 className="p-4 text-xl font-semibold">LearnGraph</h1>
          <div className="sidebar-nav__scroll min-h-0 flex-1 overflow-y-auto px-3"><SessionProjects {...props} /></div>
        </aside>
      </div>
    </main>
  </TooltipProvider>
}

createRoot(document.getElementById('root')!).render(<Preview />)
