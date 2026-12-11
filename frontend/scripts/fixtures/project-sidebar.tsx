import { useState, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { Folder, Plus } from 'lucide-react'
import { SessionProjects } from '@/components/layout/session-projects'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { apiClient } from '@/api/client'
import '@/index.css'
import '@/components/layout/sidebar-navigation.css'

type Props = ComponentProps<typeof SessionProjects>
apiClient.upload = async () => ({ id: crypto.randomUUID() }) as never
apiClient.post = async () => ({ id: crypto.randomUUID() }) as never
const noop = () => {}

function Preview() {
  const [before, setBefore] = useState(new URLSearchParams(location.search).has('before'))
  const [inline, setInline] = useState(false)
  const [folders, setFolders] = useState({})
  const [projects, setProjects] = useState<Props['projects']>([{ id: 'network', title: '计算机网络', status: 'active', sessions: [{ id: 'tcp', title: 'TCP 三次握手', pinned: false, status: 'active' }] }])
  const [selected, setSelected] = useState<string>()
  const props: Props = {
    navigator: { scopes: new Map(), activate: noop, retainScopes: noop, load: noop } as unknown as Props['navigator'],
    workspaceId: 'project-preview', activeSessionId: 'tcp', creatingConversation: false, folderState: folders,
    projects, ungroupedSessions: [{ id: 'recent', title: '课程期末考核方式说明', pinned: false, status: 'active' }], selectedProjectId: selected,
    onToggleFolder: (kind, id, open) => setFolders(current => ({ ...current, [`${kind}:${id}`]: open })), onToggleFolders: noop,
    onCreateProject: async title => { const id = crypto.randomUUID(); setProjects(current => [...current, { id, title, status: 'active', sessions: [] }]); return id },
    onSelectProject: setSelected, onSelectSession: noop, onCreateConversation: async () => {}, onRequestProjectDeletion: noop,
    onRenameProject: noop, onToggleProjectArchive: noop, onMoveSession: noop, onRequestSessionBatchDeletion: noop,
    onRequestMixedBatchDeletion: noop, onRequestSessionDeletion: noop, onRenameSession: async () => true,
    onToggleSessionPin: noop, onToggleSessionArchive: noop, onShareSession: noop,
  }
  return <TooltipProvider><main style={{ height: '100dvh', display: 'grid', gridTemplateRows: 'auto minmax(0,1fr)' }}>
    <header className="flex flex-wrap items-center gap-4 border-b p-3 text-sm"><strong>LearnGraph 项目栏预览</strong><label><input type="checkbox" checked={before} onChange={event => setBefore(event.target.checked)} /> 修改前（重建）</label><label><input type="checkbox" onChange={event => document.documentElement.classList.toggle('dark', event.target.checked)} /> 深色</label><span className="text-muted-foreground">真实组件；文件上传模拟，不写入账户</span></header>
    <div className="flex min-h-0"><aside style={{ width: 288, maxWidth: '100%', borderRight: '1px solid var(--border)', display: 'flex', flexDirection: 'column' }}><h1 className="p-5 text-xl font-semibold">LearnGraph</h1><nav className="grid gap-3 p-5 text-sm"><span>新对话</span><span>图谱</span><span>资料</span><span>产物</span></nav><div className="sidebar-nav__scroll min-h-0 flex-1 overflow-y-auto px-3">
      {before ? <section><header className="flex items-center justify-between px-2 py-3 text-sm text-muted-foreground"><strong>项目</strong><Button size="icon-xs" variant="ghost" aria-label="新建项目" onClick={() => setInline(!inline)}><Plus /></Button></header>{inline && <div className="flex gap-1"><Input placeholder="项目名称" /><Button size="icon-xs"><Plus /></Button></div>}<div className="flex items-center gap-2 p-2 text-sm"><Folder className="size-4" />计算机网络</div><header className="px-2 py-5 text-sm font-semibold">最近</header><div className="p-2 text-sm">课程期末考核方式说明</div></section> : <SessionProjects {...props} />}
    </div></aside><section className="hidden flex-1 items-center justify-center text-muted-foreground sm:flex">项目工作空间</section></div>
  </main></TooltipProvider>
}

createRoot(document.getElementById('root')!).render(<Preview />)
