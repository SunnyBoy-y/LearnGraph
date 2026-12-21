import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ChevronDown, ChevronRight, ChevronsUp, ExternalLink, FolderPlus, Pencil, Trash2, FileText, Folder, FolderOpen, LoaderCircle, RefreshCw } from 'lucide-react'
import { useEffect, useState, type KeyboardEvent } from 'react'
import { ApiError } from '@/api/client'
import { useContextMenu } from '@/components/shared/context-menu'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { createNativeFolder, performNativeFileAction, type NativeFileAction, getDesktopAttachments, getNativeDirectory, openNativeDirectory, type NativeDirectory, type NativeFileEntry } from '@/api/desktop-files'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { getLocale as uiLocale, tx, useI18n } from '@/lib/i18n'
import { toast } from '@/lib/notifications'
import { compareNativeEntries, compareSessionFiles, nativeSessionFile, type SessionFileSort } from '@/lib/session-files'
import type { SessionFile } from '@/types/files'
import { SessionFilePreview } from './session-file-preview'
import { SessionFileSortMenu, useSessionFileSort } from './session-file-sort'
import './desktop-file-explorer.css'

function useDirectory(workspaceId:string,sessionId:string,path:string,hidden:boolean,enabled=true) {
  return useInfiniteQuery({
    queryKey:['workspaces',workspaceId,'sessions',sessionId,'native-directory',path,hidden],
    queryFn:({pageParam,signal}) => getNativeDirectory(sessionId,path,hidden,pageParam,{signal}),
    initialPageParam:0,getNextPageParam:page => page.next_offset??undefined,
    enabled:enabled&&Boolean(sessionId),staleTime:5000,retry:false,
    refetchInterval:query=>enabled&&query.state.status!=='error'?10000:false,
    refetchOnWindowFocus:query=>query.state.status!=='error',
    refetchOnReconnect:query=>query.state.status!=='error',
  })
}

type FileRequest =
  | { entry: NativeFileEntry; operation: NativeFileAction; newName?: string }
  | { operation: 'mkdir'; path: string; newName: string }

type NameDialog = {operation: 'rename'; entry: NativeFileEntry} | {operation: 'mkdir'; path: string}

function fileError(error: Error) {
  if (!(error instanceof ApiError)) return error.message
  switch (error.code) {
    case 'native_name_conflict': return tx('已有同名文件或文件夹，请换个名称。', 'That name is already in use.')
    case 'native_name_invalid': return tx('请输入有效的文件名。', 'Enter a valid file name.')
    case 'session_file_changed':
    case 'session_file_not_found': return tx('文件已变动，请刷新后重试。', 'The file changed. Refresh and try again.')
    case 'native_open_failed': return tx('无法打开文件，请检查系统默认程序。', 'Check the default application for this file.')
    case 'native_trash_unavailable':
    case 'native_trash_failed': return tx('无法移到回收站，请在所在文件夹中处理。', 'Unable to move to Trash. Open the containing folder to manage this file.')
    case 'native_action_failed': return tx('操作失败，请检查文件权限或文件是否被占用。', 'Check file permissions or whether the file is in use.')
    default: return error.message
  }
}

function displayFilePath(root: string, path: string) {
  const separator = root.includes('\\') ? '\\' : '/'
  return root.replace(/[\\/]$/, '') + separator + path.replaceAll('/', separator)
}

type TreeState = {
  workspaceId: string
  sessionId: string
  hidden: boolean
  expanded: Set<string>
  sort: SessionFileSort
  confirmDelete: (entry: NativeFileEntry) => React.ReactNode
  toggle: (path: string) => void
  choose: (entry: NativeFileEntry) => void
  bindEntry: (entry: NativeFileEntry) => ReturnType<ReturnType<typeof useContextMenu>['bind']>
}

function DirectoryRow({entry,depth,state}:{entry:NativeFileEntry;depth:number;state:TreeState}) {
  const open=state.expanded.has(entry.path)
  const query=useDirectory(state.workspaceId,state.sessionId,entry.path,state.hidden,open)
  return <li role="none">
    <button {...state.bindEntry(entry)} role="treeitem" aria-expanded={open} aria-label={entry.path} title={entry.path}
      className="desktop-tree-row" style={{paddingInlineStart:8+depth*16}} onClick={()=>state.toggle(entry.path)}>
      {open?<ChevronDown/>:<ChevronRight/>}{open?<FolderOpen/>:<Folder/>}<span>{entry.name}</span>
    </button>
    {open?<ul role="group">
      {query.isPending?<li role="none" className="desktop-tree-note"><LoaderCircle className="size-3 animate-spin"/>{tx('读取中…','Loading…')}</li>:null}
      {query.isError?<li role="none"><Button size="xs" variant="ghost" onClick={()=>void query.refetch()}>{tx('无法读取，重试','Unable to read. Retry')}</Button></li>:null}
      <DirectoryEntries pages={query.data?.pages??[]} state={state} depth={depth+1}/>
      {query.hasNextPage?<li role="none"><Button size="xs" variant="ghost" disabled={query.isFetchingNextPage} onClick={()=>void query.fetchNextPage()}>{tx('加载更多','Load more')}</Button></li>:null}
      {query.isSuccess&&!query.data.pages.some(page=>page.entries.length||page.scan_truncated)?<li role="none" className="desktop-tree-note">{tx('没有可见条目','No visible entries')}</li>:null}
      {query.data?.pages.some(page=>page.scan_truncated)?<li role="none" className="desktop-tree-note">{tx('部分条目未显示','Some entries are not shown')}</li>:null}
    </ul>:null}
  </li>
}
function DirectoryEntries({pages,state,depth}:{pages:NativeDirectory[];state:TreeState;depth:number}) {
  const locale=uiLocale()
  const entries=pages.flatMap(page=>page.entries).sort((a,b)=>compareNativeEntries(a,b,state.sort,locale))
  return <>{entries.map(entry=>entry.kind==='directory'
    ?<DirectoryRow key={entry.path} entry={entry} depth={depth} state={state}/>
    :<li role="none" key={entry.path}><button {...state.bindEntry(entry)} role="treeitem" aria-label={`${tx('预览','Preview')} ${entry.path}`}
      title={entry.path} className="desktop-tree-row" style={{paddingInlineStart:26+depth*16}} onClick={()=>state.choose(entry)}>
      <FileText/><span>{entry.name}</span><small>{entry.name.includes('.')?entry.name.split('.').at(-1):''}</small>
    </button>{state.confirmDelete(entry)}</li>)}</>
}

function treeKeys(event:KeyboardEvent<HTMLElement>) {
  const button=(event.target as HTMLElement).closest<HTMLElement>('[role="treeitem"]')
  if(!button)return
  const rows=Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]'))
  const index=rows.indexOf(button)
  let next:HTMLElement|undefined
  if(event.key==='ArrowDown')next=rows[index+1]
  if(event.key==='ArrowUp')next=rows[index-1]
  if(event.key==='Home')next=rows[0]
  if(event.key==='End')next=rows.at(-1)
  if(event.key==='ArrowRight') {
    if(button.getAttribute('aria-expanded')==='false')button.click()
    else if(button.getAttribute('aria-expanded')==='true')next=button.closest('li')?.querySelector<HTMLElement>(':scope > [role="group"] > li > [role="treeitem"]')??undefined
  }
  if(event.key==='ArrowLeft') {
    if(button.getAttribute('aria-expanded')==='true')button.click()
    else next=button.closest('li')?.parentElement?.closest('li')?.querySelector<HTMLElement>(':scope > [role="treeitem"]')??undefined
  }
  if(next)next.focus()
  if(['ArrowDown','ArrowUp','ArrowLeft','ArrowRight','Home','End'].includes(event.key))event.preventDefault()
}

export function DesktopFileExplorer({workspaceId, sessionId, draftProjectId, onOpenFile}: {
  workspaceId: string
  sessionId?: string
  draftProjectId?: string
  onOpenFile?: (sessionId: string, file: SessionFile) => void
}) {
  useI18n()
  const savedSessionId = sessionId && sessionId !== 'new' ? sessionId : ''
  const id = savedSessionId || (draftProjectId ? `project:${draftProjectId}` : '')
  const client=useQueryClient()
  const [hidden,setHidden]=useState(false)
  const [sort,setSort]=useSessionFileSort()
  const root=useDirectory(workspaceId,id,'',hidden,Boolean(id))
  const reveal=useMutation({mutationFn:(path:string)=>path ? openNativeDirectory(id, path) : openNativeDirectory(id),
    onError:(error:Error)=>toast.error(error)})
  const attachments=useQuery({queryKey:['workspaces',workspaceId,'sessions',savedSessionId,'files','attachments'],
    queryFn:({signal})=>getDesktopAttachments(savedSessionId,{signal}),enabled:Boolean(savedSessionId),staleTime:10000,refetchInterval:10000})
  const scope=root.data?.pages[0]?.scope_key??id
  const storageKey=`lg-native-tree:${workspaceId}:${scope}`
  const [saved,setSaved]=useState<{scope:string;paths:string[]}>({scope:'',paths:[]})
  const [selected,setSelected]=useState<SessionFile|null>(null)
  useEffect(()=>setSelected(null),[scope,id,workspaceId])
  useEffect(()=>{
    let paths:string[]=[]
    try {const value=JSON.parse(localStorage.getItem(storageKey)??'[]');if(Array.isArray(value))paths=value.filter((p):p is string=>typeof p==='string'&&p.length<=1024).slice(0,200)}catch{/* Optional UI state. */}
    setSaved({scope:storageKey,paths})
  },[storageKey])
  useEffect(()=>{if(saved.scope===storageKey)try{localStorage.setItem(storageKey,JSON.stringify(saved.paths))}catch{/* Optional UI state. */}},[saved,storageKey])
  const expanded=new Set(saved.scope===storageKey?saved.paths:[])
  const [dialog, setDialog] = useState<NameDialog | null>(null)
  const [deleting, setDeleting] = useState<NativeFileEntry | null>(null)
  const [name, setName] = useState('')
  const menu = useContextMenu()
  const action = useMutation({
    mutationFn: (request: FileRequest) => request.operation === 'mkdir'
      ? createNativeFolder(id, request.path, request.newName)
      : performNativeFileAction(id, request.entry, request.operation, request.newName),
    onSuccess: (_, request) => {
      if (request.operation === 'open') return
      setDialog(null)
      setDeleting(null)
      if (request.operation === 'mkdir') {
        const parent = request.path
        if (parent) setSaved(current => ({scope: storageKey, paths: Array.from(new Set([...current.paths, parent]))}))
        if (request.newName.startsWith('.')) setHidden(true)
        return
      }
      window.dispatchEvent(new CustomEvent('learngraph:native-file-changed', {
        detail: {workspaceId, scope: id, path: request.entry.path, newName: request.newName},
      }))
    },
    onError: (error: Error, request) => {
      if (request.operation === 'open') toast.error(fileError(error))
    },
    onSettled: (_, error, request) => {
      if (request.operation === 'open' && !error) return
      return client.invalidateQueries({queryKey: ['workspaces', workspaceId, 'sessions'],
        predicate: query => query.queryKey[4] === 'native-directory' ||
          (query.queryKey[3] === id && ['file-preview', 'archive'].includes(String(query.queryKey[4])))})
    },
  })
  function promptName(next: NameDialog) {
    action.reset()
    setDeleting(null)
    setName(next.operation === 'rename' ? next.entry.name : '')
    setDialog(next)
  }
  function confirmDelete(entry: NativeFileEntry) {
    if (deleting?.path !== entry.path) return null
    return <div className="desktop-tree-delete" role="group" aria-label={tx('确认删除', 'Confirm deletion')}
      onKeyDown={event => {
        if (event.key === 'Escape' && !action.isPending) {
          event.stopPropagation()
          setDeleting(null)
        }
      }}>
      <span>{tx('移到回收站？', 'Move to Trash?')}</span>
      <Button autoFocus size="xs" variant="ghost" disabled={action.isPending} onClick={() => setDeleting(null)}>{tx('取消', 'Cancel')}</Button>
      <Button size="xs" variant="destructive" disabled={action.isPending}
        onClick={() => action.mutate({operation: 'delete', entry: deleting})}>
        {action.isPending && <LoaderCircle className="animate-spin"/>}{tx('确认删除', 'Delete')}
      </Button>
      {action.error && <span role="alert" className="text-destructive">{fileError(action.error)}</span>}
    </div>
  }
  function folderAction(path: string) {
    return {id: 'mkdir', label: tx('新建文件夹', 'New folder'), icon: <FolderPlus/>, disabled: action.isPending,
      run: () => promptName({operation: 'mkdir', path})}
  }
  function bindEntry(entry: NativeFileEntry) {
    const folder = entry.kind === 'directory'
    const parent = folder ? entry.path : entry.path.split('/').slice(0, -1).join('/')
    const disabled = action.isPending || !entry.revision
    const directoryAction = {
      id: 'reveal', icon: <FolderOpen/>, disabled: reveal.isPending,
      label: folder ? tx('打开文件夹', 'Open folder') : tx('打开所在文件夹', 'Open containing folder'),
      run: () => reveal.mutate(parent),
    }
    return menu.bind({kind: 'file', id: entry.path, title: entry.name, actions: () => folder ? [folderAction(parent), directoryAction] : [
      {id: 'open', label: tx('用外部程序打开', 'Open in default app'), icon: <ExternalLink/>, disabled,
        run: () => action.mutate({entry, operation: 'open'})},
      directoryAction,
      {id: 'rename', label: tx('重命名', 'Rename'), icon: <Pencil/>, disabled, run: () => promptName({operation: 'rename', entry})},
      {id: 'delete', label: tx('删除', 'Delete'), icon: <Trash2/>, destructive: true, disabled, run: () => { action.reset(); setDeleting(entry) }},
    ]})
  }
  const renaming = dialog?.operation === 'rename'
  const invalidName = !name.trim() || /[<>:"/\\|?*]|[. ]$/.test(name)
  const nameUnchanged = dialog?.operation === 'rename' && name === dialog.entry.name
  const state:TreeState={confirmDelete,bindEntry,workspaceId,sessionId:id,hidden,expanded,sort,
    toggle:path=>setSaved(current=>{const paths=current.scope===storageKey?current.paths:[];return {scope:storageKey,paths:paths.includes(path)?paths.filter(p=>p!==path):[...paths,path].slice(-200)}}),
    choose:entry=>{const file=nativeSessionFile(entry);if(onOpenFile)onOpenFile(id,file);else setSelected(file)}}
  const metadata=root.data?.pages[0]
  return <section className="right-rail-panel desktop-file-explorer" aria-label={tx('本机文件树','Local file tree')}>
    {dialog && <Dialog open onOpenChange={open => { if (!open && !action.isPending) setDialog(null) }}>
      <DialogContent showCloseButton={!action.isPending} onOpenAutoFocus={event => {
        if (!renaming) return
        const input = (event.currentTarget as HTMLElement).querySelector('input')
        if (!input) return
        event.preventDefault()
        input.focus()
        const dot = input.value.lastIndexOf('.')
        input.setSelectionRange(0, dot > 0 ? dot : input.value.length)
      }}>
        <DialogHeader>
          <DialogTitle>{renaming ? tx('重命名文件', 'Rename file') : tx('新建文件夹', 'New folder')}</DialogTitle>
          <DialogDescription className="break-all">{displayFilePath(metadata?.root ?? '', dialog.operation === 'rename' ? dialog.entry.path : dialog.path)}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={event => {
          event.preventDefault()
          if (action.isPending || invalidName || nameUnchanged) return
          action.mutate({...dialog, newName: name})
        }}>
          <Input aria-label={renaming ? tx('新文件名', 'New file name') : tx('文件夹名称', 'Folder name')}
            placeholder={renaming ? undefined : tx('文件夹名称', 'Folder name')} value={name} maxLength={255} disabled={action.isPending}
            onChange={event => { setName(event.target.value); action.reset() }} />
          {name && invalidName ? <p role="alert" className="text-destructive">{tx('请输入有效的名称。', 'Enter a valid name.')}</p>
            : action.error && <p role="alert" className="text-destructive">{fileError(action.error)}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={action.isPending} onClick={() => setDialog(null)}>{tx('取消', 'Cancel')}</Button>
            <Button type="submit" disabled={action.isPending || invalidName || nameUnchanged}>
              {action.isPending && <LoaderCircle className="animate-spin"/>}{renaming ? tx('重命名', 'Rename') : tx('创建', 'Create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>}
    {selected?<div className="desktop-tree-preview">
      <header><Button size="icon-xs" variant="ghost" aria-label={tx('返回文件树','Back to file tree')} onClick={()=>setSelected(null)}><ArrowLeft/></Button><strong>{selected.filename}</strong>
        <Button size="icon-xs" variant="ghost" aria-label={tx('刷新文件预览','Refresh file preview')} onClick={()=>void client.invalidateQueries({queryKey:['workspaces',workspaceId,'sessions',id,'file-preview']})}><RefreshCw className="size-3.5"/></Button>
      </header>
      <SessionFilePreview workspaceId={workspaceId} sessionId={id} file={selected}/>
    </div>:null}
    <div className="desktop-tree-main" hidden={Boolean(selected)} onClickCapture={event => {
      if (deleting && !action.isPending && !(event.target as Element).closest('.desktop-tree-delete')) setDeleting(null)
    }}>
      <header className="right-rail-panel__header">
        <div className="right-rail-panel__heading"><strong>{tx('文件树','File tree')}</strong><small title={metadata?.root}>{metadata?.root_name}</small></div>
        <div className="flex shrink-0 gap-1">
          <SessionFileSortMenu sort={sort} onChange={setSort}/>
          <Button size="icon-xs" variant="ghost" aria-label={tx('新建文件夹', 'New folder')} title={tx('新建文件夹', 'New folder')}
            disabled={!metadata?.can_reveal || action.isPending} onClick={() => promptName({operation: 'mkdir', path: ''})}><FolderPlus/></Button>
          <Button size="icon-xs" variant="ghost" disabled={!id||root.isError||!metadata?.can_reveal||reveal.isPending}
            aria-label={tx('在资源管理器中打开','Open in File Explorer')} title={tx('在资源管理器中打开','Open in File Explorer')}
            onClick={()=>reveal.mutate('')}>{reveal.isPending?<LoaderCircle className="size-3.5 animate-spin"/>:<FolderOpen className="size-3.5"/>}</Button>
          <Button size="icon-xs" variant="ghost" aria-label={tx('折叠全部目录','Collapse all folders')} title={tx('折叠全部目录','Collapse all folders')} onClick={()=>setSaved({scope:storageKey,paths:[]})}><ChevronsUp className="size-3.5"/></Button>
          <Button size="icon-xs" variant="ghost" disabled={!id||root.isFetching} aria-label={tx('刷新文件树','Refresh file tree')} title={tx('刷新文件树','Refresh file tree')}
            onClick={()=>void client.invalidateQueries({queryKey:['workspaces',workspaceId,'sessions',id,'native-directory']})}><RefreshCw className="size-3.5"/></Button>
        </div>
      </header>
      <label className="desktop-tree-options"><span>{tx('显示隐藏文件','Show hidden files')}</span><Switch aria-label={tx('显示隐藏文件','Show hidden files')} checked={hidden} onCheckedChange={setHidden}/></label>
      {!id?<p className="desktop-tree-note">{tx('选择已保存会话后显示本机目录。','Select a saved conversation to browse local files.')}</p>
        :root.isPending?<p role="status" className="desktop-tree-note">{tx('正在读取目录…','Loading directory…')}</p>
        :root.isError?<div role="alert" className="desktop-tree-note">{tx('目录不可读或已移动。','Folder is unavailable or moved.')}<Button size="xs" variant="ghost" onClick={()=>void root.refetch()}>{tx('重试','Retry')}</Button></div>
        :<ul {...menu.bind({kind: 'file', id, title: metadata?.root_name ?? '', actions: () => [folderAction('')]})} role="tree" aria-label={tx('本机工作目录','Local working directory')} className="desktop-tree-entries" onKeyDown={treeKeys}>
          <DirectoryEntries pages={root.data.pages} state={state} depth={0}/>
          {!root.data.pages.some(page=>page.entries.length||page.scan_truncated)?<li role="none" className="desktop-tree-note">{tx('没有可见条目','No visible entries')}</li>:null}
          {root.hasNextPage?<li role="none"><Button size="xs" variant="ghost" disabled={root.isFetchingNextPage} onClick={()=>void root.fetchNextPage()}>{tx('加载更多','Load more')}</Button></li>:null}
          {root.data.pages.some(page=>page.scan_truncated)?<li role="none" className="desktop-tree-note">{tx('目录过大，部分条目未显示。','This directory is too large. Some entries are not shown.')}</li>:null}
        </ul>}
      {savedSessionId?<details className="desktop-tree-attachments"><summary>{tx('会话附件','Conversation attachments')} ({attachments.data?.length??0})</summary>
        {attachments.isError?<p className="desktop-tree-note">{tx('附件读取失败','Unable to read attachments')}</p>:[...(attachments.data??[])].sort((a,b)=>compareSessionFiles(a,b,sort,uiLocale())).map(file=><button type="button" key={file.file_id??file.path??file.filename} className="desktop-tree-row" title={file.filename}
          onClick={()=>onOpenFile?onOpenFile(id,file):setSelected(file)}><FileText/><span>{file.filename}</span></button>)}
      </details>:null}
    </div>
  </section>
}
