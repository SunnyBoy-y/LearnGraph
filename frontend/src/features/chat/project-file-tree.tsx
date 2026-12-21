import { useQueryClient } from '@tanstack/react-query'
import { Download, FolderInput, FolderPlus, LoaderCircle, Pencil, Upload } from 'lucide-react'
import { useRef, useState, type ComponentProps } from 'react'
import { apiClient } from '@/api/client'
import { uploadFile } from '@/api/files'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { tx } from '@/lib/i18n'
import { toast } from '@/lib/notifications'
import { sessionFilePath, workspaceFilesPath } from '@/lib/session-files'
import type { SessionFile } from '@/types/files'
import { downloadSessionFile } from './session-file-preview'
import { SessionFileTree } from './session-file-tree'

interface Tree {
  folders: string[]
  files: SessionFile[]
  can_write: boolean
}

type Edit = { kind: 'folder' } | { kind: 'move' | 'rename', file: SessionFile }

function endpoint(sessionId: string) {
  return `${workspaceFilesPath(sessionId)}/project-tree`
}

export function getProjectTree(sessionId: string) {
  return apiClient.get<Tree>(endpoint(sessionId))
}

function join(folder: string, name: string) {
  return folder ? `${folder}/${name}` : name
}

export function ProjectFileTree({ workspaceId, sessionId, files, tree, renderFile, sort }: ComponentProps<typeof SessionFileTree> & {
  workspaceId: string
  sessionId: string
  tree?: Tree
}) {
  const client = useQueryClient()
  const picker = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [edit, setEdit] = useState<Edit | null>(null)
  const [name, setName] = useState('')
  const [destination, setDestination] = useState('')
  const [error, setError] = useState('')
  if (!tree?.can_write) return <SessionFileTree files={files} folders={tree?.folders} sort={sort} renderFile={renderFile}/>

  const root = tx('项目根目录', 'Project root')
  const upload = tx('上传文件', 'Upload files')
  const mkdir = tx('新建文件夹', 'New folder')
  const rename = tx('重命名', 'Rename')
  const move = tx('移动到', 'Move to')
  const title = edit?.kind === 'folder' ? mkdir : edit?.kind === 'move' ? move : rename
  const oldPath = edit && edit.kind !== 'folder' ? sessionFilePath(edit.file) : ''
  const invalid = !name.trim() || /[\\/:]/.test(name) || ['.', '..'].includes(name.trim())

  function start(action: Edit, folder: string) {
    setDestination(folder)
    setName(action.kind === 'folder' ? '' : action.file.filename)
    setError('')
    setEdit(action)
  }

  async function change(run: () => Promise<unknown>) {
    setBusy(true)
    setError('')
    try {
      await run()
      setEdit(null)
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : tx('操作失败', 'Action failed')
      if (edit) setError(message)
      else toast.error(message)
    } finally {
      await client.invalidateQueries({ queryKey: ['workspaces', workspaceId, 'sessions'],
        predicate: query => query.queryKey[4] === 'files' })
      setBusy(false)
    }
  }

  function controls(folder: string) {
    return <div className={folder ? 'float-right flex pl-1 pt-1' : 'mb-2 flex items-center gap-1 border-b pb-2'}>
      <Button variant="ghost" size={folder ? 'icon-xs' : 'sm'} title={upload} aria-label={folder ? `${upload} · ${folder}` : upload}
        disabled={busy} onClick={() => { setDestination(folder); picker.current?.click() }}>
        <Upload/>{!folder && upload}
      </Button>
      <Button variant="ghost" size={folder ? 'icon-xs' : 'sm'} title={mkdir} aria-label={folder ? `${mkdir} · ${folder}` : mkdir}
        disabled={busy} onClick={() => start({ kind: 'folder' }, folder)}>
        <FolderPlus/>{!folder && mkdir}
      </Button>
      {!folder && busy && <LoaderCircle className="size-4 animate-spin"/>}
    </div>
  }

  return <>
    {controls('')}
    <input ref={picker} hidden type="file" multiple onChange={event => {
      const selected = Array.from(event.target.files ?? [])
      event.target.value = ''
      void change(async () => {
        const failures: string[] = []
        for (const file of selected) {
          try {
            const record = await uploadFile(file, { source: 'chat_attachment' })
            await apiClient.post(endpoint(sessionId), { operation: 'attach', file_id: record.id, path: join(destination, file.name) })
          } catch (reason) {
            failures.push(`${file.name} · ${reason instanceof Error ? reason.message : tx('上传失败', 'Upload failed')}`)
          }
        }
        if (failures.length) throw new Error(failures.join('\n'))
      })
    }}/>
    <SessionFileTree files={files} folders={tree.folders} sort={sort} renderFolderActions={controls} renderFile={(file, filename) => {
      const path = sessionFilePath(file)
      const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')))
      return <div className="flex min-w-0 items-center rounded-md hover:bg-muted">
        <div className="min-w-0 flex-1">{renderFile(file, filename)}</div>
        <Button variant="ghost" size="icon-xs" aria-label={`${tx('下载', 'Download')} ${path}`} title={tx('下载', 'Download')}
          onClick={() => void downloadSessionFile(sessionId, file).catch(reason => toast.error(reason))}><Download/></Button>
        <Button variant="ghost" size="icon-xs" disabled={busy} aria-label={`${rename} ${path}`} title={rename}
          onClick={() => start({ kind: 'rename', file }, parent)}><Pencil/></Button>
        <Button variant="ghost" size="icon-xs" disabled={busy} aria-label={`${move} ${path}`} title={move}
          onClick={() => start({ kind: 'move', file }, parent)}><FolderInput/></Button>
      </div>
    }}/>
    {!files.length && !tree.folders.length && <p className="py-8 text-center text-sm text-muted-foreground">{tx('项目中还没有文件', 'No files in this project yet')}</p>}
    <Dialog open={Boolean(edit)} onOpenChange={open => { if (!open && !busy) setEdit(null) }}>
      <DialogContent className="sm:max-w-sm" aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <form className="grid min-w-0 gap-4" onSubmit={event => {
          event.preventDefault()
          if (!edit || busy || invalid) return
          const path = join(destination, name.trim())
          void change(() => apiClient.post(endpoint(sessionId), edit.kind === 'folder'
            ? { operation: 'mkdir', path }
            : { operation: 'move', file_id: edit.file.file_id, previous_path: oldPath, path }))
        }}>
          <p className="truncate text-sm text-muted-foreground">{edit?.kind === 'move' ? name : destination || root}</p>
          {edit?.kind === 'move' ? <select aria-label={move} className="h-9 w-full min-w-0 rounded-md border bg-background px-2 text-sm"
            value={destination} onChange={event => setDestination(event.target.value)}>
            <option value="">{root}</option>
            {tree.folders.map(folder => <option key={folder} value={folder}>{folder}</option>)}
          </select> : <Input autoFocus aria-label={title} value={name} onChange={event => setName(event.target.value)} maxLength={255}/>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setEdit(null)}>{tx('取消', 'Cancel')}</Button>
            <Button type="submit" disabled={busy || invalid || join(destination, name.trim()) === oldPath}>{tx('确定', 'Confirm')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </>
}
