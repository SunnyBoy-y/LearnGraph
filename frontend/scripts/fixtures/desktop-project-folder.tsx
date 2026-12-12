import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { CreateProjectDialog } from '@/components/layout/create-project-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ChevronDown, FolderClosed, FolderPlus, Upload } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { apiClient } from '@/api/client'
import '@/index.css'
import './desktop-project-folder-before.css'

const params = new URLSearchParams(location.search)
const before = params.has('before')
const web = params.has('web')
document.title = web ? 'LearnGraph Web Project Preview' : 'LearnGraph EXE Project Folder Preview'
document.documentElement.classList.toggle('dark', params.has('dark'))
apiClient.get = async () => ({ deployment_profile: 'personal_desktop', native_project_directories: !web }) as never
apiClient.post = async () => ({ path: 'D:\\Projects\\网络复习', id: 'preview-file' }) as never

function PreviousDialog({ onClose }: { onClose: () => void }) {
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="project-dialog-before">
      <DialogHeader><DialogTitle>创建项目</DialogTitle><DialogDescription className="sr-only">本机项目目录</DialogDescription></DialogHeader>
      <form className="project-dialog-before__form" onSubmit={event => { event.preventDefault(); onClose() }}>
        <div className="project-dialog-before__name"><FolderClosed aria-hidden="true" /><label className="sr-only" htmlFor="previous-project-name">项目名称</label><Input id="previous-project-name" autoFocus defaultValue="网络复习" /></div>
        <div className="project-dialog-before__source"><label htmlFor="previous-project-directory">源文件夹</label><div className="project-dialog-before__folder"><div className="project-dialog-before__directory"><Input id="previous-project-directory" aria-label="项目目录" defaultValue={'D:\\Projects\\网络复习'} /><Button type="button" size="icon-sm" variant="ghost" aria-label="浏览文件夹"><ChevronDown /></Button></div><Button type="button" variant="secondary" className="project-dialog-before__add"><FolderPlus className="size-5" />更换</Button></div></div>
        <DialogFooter className="project-dialog-before__footer"><Button type="button" variant="ghost" onClick={onClose}>取消</Button><Button type="submit" aria-label="确认新建项目">创建项目</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}

function PreviousWebDialog({ onClose }: { onClose: () => void }) {
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent>
      <DialogHeader><DialogTitle>新建项目</DialogTitle><DialogDescription>设置项目名称，并添加项目资料（可选）。</DialogDescription></DialogHeader>
      <form className="grid min-w-0 gap-4" onSubmit={event => { event.preventDefault(); onClose() }}>
        <div className="grid gap-2"><label htmlFor="previous-web-project-name">项目名称</label><Input id="previous-web-project-name" autoFocus defaultValue="网络复习" /></div>
        <div className="grid min-w-0 gap-2"><span>项目文件 <span className="text-muted-foreground">（可选）</span></span><Button type="button" variant="outline" className="w-full"><Upload className="size-4" />选择文件</Button></div>
        <DialogFooter><Button type="button" variant="outline" onClick={onClose}>取消</Button><Button type="submit" aria-label="确认新建项目">创建项目</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}

function Preview() {
  const [open, setOpen] = useState(true)
  const [created, setCreated] = useState<{ title: string; path: string } | null>(null)
  return <main className="min-h-dvh bg-background text-foreground">
    <header className="flex flex-wrap gap-3 border-b p-4 text-sm">
      <strong>{web ? 'LearnGraph Web 项目' : 'LearnGraph EXE 项目目录'}</strong>
      <span>{before ? '修改前（重建）' : '修改后（真实组件）'}</span>
      <span className="text-muted-foreground">预览数据；项目创建和目录选择为模拟，不写入真实账户</span>
    </header>
    <section className="grid gap-4 p-6">
      <h1 className="text-xl font-semibold">项目</h1>
      <Button className="w-fit" onClick={() => setOpen(true)}>新建项目</Button>
      {created && <output className="grid min-w-0 gap-2 break-all" aria-label="创建结果"><strong>{created.title}</strong>{created.path && <span>{created.path}</span>}</output>}
    </section>
    {open && (before ? (web ? <PreviousWebDialog onClose={() => setOpen(false)} /> : <PreviousDialog onClose={() => setOpen(false)} />) : <CreateProjectDialog onCreate={async (title, path) => {
      setCreated({ title, path: path ?? '' })
      return 'preview-project'
    }} onCreated={() => {}} onClose={() => setOpen(false)} />)}
  </main>
}

const root = createRoot(document.getElementById('root')!)
root.render(<Preview />)
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount())
