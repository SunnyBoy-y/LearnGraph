import { useRef, useState } from 'react'
import { FileText, LoaderCircle, Upload, X } from 'lucide-react'
import { uploadFile, linkFileToProject } from '@/api/files'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'

export function CreateProjectDialog({ onCreate, onCreated, onClose }: {
  onCreate: (title: string) => Promise<string>
  onCreated: (id: string) => void
  onClose: () => void
}) {
  const [name, setName] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [progress, setProgress] = useState('')
  const projectId = useRef<string | null>(null)
  const uploaded = useRef(new Map<File, string>())
  const inFlight = useRef(false)
  const input = useRef<HTMLInputElement>(null)

  async function submit() {
    if (inFlight.current || !name.trim()) return
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      projectId.current ??= await onCreate(name.trim())
      for (const file of files) {
        setProgress(`正在导入 ${file.name}`)
        let fileId = uploaded.current.get(file)
        if (!fileId) {
          fileId = (await uploadFile(file, { source: 'library_upload' })).id
          uploaded.current.set(file, fileId)
        }
        await linkFileToProject(fileId, projectId.current)
        setFiles(current => current.filter(item => item !== file))
      }
      onCreated(projectId.current)
      onClose()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '请稍后重试'
      setError(`${projectId.current ? '项目已创建，部分文件未导入。重试将继续导入，不会重复创建项目。' : '新建项目失败。'} ${message}`)
    } finally {
      inFlight.current = false
      setBusy(false)
      setProgress('')
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !inFlight.current) onClose() }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto" showCloseButton={!busy} onEscapeKeyDown={event => { if (busy) event.preventDefault() }} onInteractOutside={event => { if (busy) event.preventDefault() }}>
      <DialogHeader><DialogTitle>新建项目</DialogTitle><DialogDescription>设置项目名称，并添加项目资料（可选）。</DialogDescription></DialogHeader>
      <form className="grid min-w-0 gap-4" onSubmit={event => { event.preventDefault(); void submit() }}>
        <div className="grid gap-2"><label htmlFor="new-project-name">项目名称</label><Input id="new-project-name" autoFocus maxLength={240} placeholder="项目名称" value={name} disabled={busy || Boolean(projectId.current)} onChange={event => setName(event.target.value)} /></div>
        <div className="grid min-w-0 gap-2">
          <span>项目文件 <span className="text-muted-foreground">（可选）</span></span>
          <input ref={input} type="file" multiple className="sr-only" aria-label="导入项目文件" disabled={busy} onChange={event => {
            const added = Array.from(event.target.files ?? [])
            setFiles(current => [...current, ...added.filter(file => !current.some(item => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified))])
            event.target.value = ''
          }} />
          <Button type="button" variant="outline" className="w-full" disabled={busy} onClick={() => input.current?.click()}><Upload className="size-4" />选择文件</Button>
          {files.length > 0 && <ul className="max-h-48 space-y-1 overflow-y-auto">{files.map((file, index) => <li key={index} className="flex min-w-0 items-center gap-2 py-1">
            <FileText className="size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 truncate" title={file.name}>{file.name}</span>
            <Button type="button" size="icon-xs" variant="ghost" aria-label={`移除文件 ${file.name}`} disabled={busy} onClick={() => setFiles(current => current.filter(item => item !== file))}><X className="size-3.5" /></Button>
          </li>)}</ul>}
        </div>
        {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
        {busy && <p role="status" className="break-all text-sm text-muted-foreground">{progress || '正在创建项目'}</p>}
        <DialogFooter><Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button><Button type="submit" aria-label="确认新建项目" disabled={busy || !name.trim()}>{busy && <LoaderCircle className="size-4 animate-spin" />}{projectId.current ? '继续导入' : '创建项目'}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
