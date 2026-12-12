import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ChevronDown, ChevronRight, ChevronsUp, FileText, Folder, FolderOpen, LoaderCircle, RefreshCw } from 'lucide-react'
import { useEffect, useState, type KeyboardEvent } from 'react'
import { getDesktopAttachments, getNativeDirectory, openNativeDirectory, type NativeDirectory, type NativeFileEntry } from '@/api/desktop-files'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { tx, useI18n } from '@/lib/i18n'
import { toast } from '@/lib/notifications'
import type { SessionFile } from '@/types/files'
import { SessionFilePreview } from './session-file-preview'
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

function sessionFile(entry:NativeFileEntry):SessionFile {
  return {file_id:null,filename:entry.name,path:entry.path,mime_type:entry.mime_type??'application/octet-stream',
    size_bytes:entry.size_bytes,origin:'agent_workspace_file',source:'desktop_project',relation:null,message_id:null,
    is_image:Boolean(entry.mime_type?.startsWith('image/')),storage_status:'stored',prompt_summary:null,created_at:entry.modified_at}
}
type TreeState={workspaceId:string;sessionId:string;hidden:boolean;expanded:Set<string>;
  toggle:(path:string)=>void;choose:(entry:NativeFileEntry)=>void}

function DirectoryRow({entry,depth,state}:{entry:NativeFileEntry;depth:number;state:TreeState}) {
  const open=state.expanded.has(entry.path)
  const query=useDirectory(state.workspaceId,state.sessionId,entry.path,state.hidden,open)
  return <li role="none">
    <button role="treeitem" aria-expanded={open} aria-label={entry.path} title={entry.path}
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
  return <>{pages.flatMap(page=>page.entries).map(entry=>entry.kind==='directory'
    ?<DirectoryRow key={entry.path} entry={entry} depth={depth} state={state}/>
    :<li role="none" key={entry.path}><button role="treeitem" aria-label={`${tx('预览','Preview')} ${entry.path}`}
      title={entry.path} className="desktop-tree-row" style={{paddingInlineStart:26+depth*16}} onClick={()=>state.choose(entry)}>
      <FileText/><span>{entry.name}</span><small>{entry.name.includes('.')?entry.name.split('.').at(-1):''}</small>
    </button></li>)}</>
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

export function DesktopFileExplorer({workspaceId,sessionId,onOpenFile}:{workspaceId:string;sessionId?:string;onOpenFile?:(sessionId:string,file:SessionFile)=>void}) {
  useI18n()
  const id=sessionId&&sessionId!=='new'?sessionId:''
  const client=useQueryClient()
  const [hidden,setHidden]=useState(false)
  const root=useDirectory(workspaceId,id,'',hidden,Boolean(id))
  const reveal=useMutation({mutationFn:(sessionId:string)=>openNativeDirectory(sessionId),
    onError:(error:Error)=>toast.error(error.message)})
  const attachments=useQuery({queryKey:['workspaces',workspaceId,'sessions',id,'files','attachments'],
    queryFn:({signal})=>getDesktopAttachments(id,{signal}),enabled:Boolean(id),staleTime:10000,refetchInterval:10000})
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
  const state:TreeState={workspaceId,sessionId:id,hidden,expanded,
    toggle:path=>setSaved(current=>{const paths=current.scope===storageKey?current.paths:[];return {scope:storageKey,paths:paths.includes(path)?paths.filter(p=>p!==path):[...paths,path].slice(-200)}}),
    choose:entry=>{const file=sessionFile(entry);if(onOpenFile)onOpenFile(id,file);else setSelected(file)}}
  const metadata=root.data?.pages[0]
  return <section className="right-rail-panel desktop-file-explorer" aria-label={tx('本机文件树','Local file tree')}>
    {selected?<div className="desktop-tree-preview">
      <header><Button size="icon-xs" variant="ghost" aria-label={tx('返回文件树','Back to file tree')} onClick={()=>setSelected(null)}><ArrowLeft/></Button><strong>{selected.filename}</strong>
        <Button size="icon-xs" variant="ghost" aria-label={tx('刷新文件预览','Refresh file preview')} onClick={()=>void client.invalidateQueries({queryKey:['workspaces',workspaceId,'sessions',id,'file-preview']})}><RefreshCw className="size-3.5"/></Button>
      </header>
      <SessionFilePreview workspaceId={workspaceId} sessionId={id} file={selected}/>
    </div>:null}
    <div className="desktop-tree-main" hidden={Boolean(selected)}>
      <header className="right-rail-panel__header">
        <div className="right-rail-panel__heading"><strong>{tx('文件树','File tree')}</strong><small title={metadata?.root}>{metadata?.root_name}</small></div>
        <div className="flex shrink-0 gap-1">
          <Button size="icon-xs" variant="ghost" disabled={!id||root.isError||!metadata?.can_reveal||reveal.isPending}
            aria-label={tx('在资源管理器中打开','Open in File Explorer')} title={tx('在资源管理器中打开','Open in File Explorer')}
            onClick={()=>reveal.mutate(id)}>{reveal.isPending?<LoaderCircle className="size-3.5 animate-spin"/>:<FolderOpen className="size-3.5"/>}</Button>
          <Button size="icon-xs" variant="ghost" aria-label={tx('折叠全部目录','Collapse all folders')} title={tx('折叠全部目录','Collapse all folders')} onClick={()=>setSaved({scope:storageKey,paths:[]})}><ChevronsUp className="size-3.5"/></Button>
          <Button size="icon-xs" variant="ghost" disabled={!id||root.isFetching} aria-label={tx('刷新文件树','Refresh file tree')} title={tx('刷新文件树','Refresh file tree')}
            onClick={()=>void client.invalidateQueries({queryKey:['workspaces',workspaceId,'sessions',id,'native-directory']})}><RefreshCw className="size-3.5"/></Button>
        </div>
      </header>
      <label className="desktop-tree-options"><span>{tx('显示隐藏文件','Show hidden files')}</span><Switch aria-label={tx('显示隐藏文件','Show hidden files')} checked={hidden} onCheckedChange={setHidden}/></label>
      {!id?<p className="desktop-tree-note">{tx('选择已保存会话后显示本机目录。','Select a saved conversation to browse local files.')}</p>
        :root.isPending?<p role="status" className="desktop-tree-note">{tx('正在读取目录…','Loading directory…')}</p>
        :root.isError?<div role="alert" className="desktop-tree-note">{tx('目录不可读或已移动。','Folder is unavailable or moved.')}<Button size="xs" variant="ghost" onClick={()=>void root.refetch()}>{tx('重试','Retry')}</Button></div>
        :<ul role="tree" aria-label={tx('本机工作目录','Local working directory')} className="desktop-tree-entries" onKeyDown={treeKeys}>
          <DirectoryEntries pages={root.data.pages} state={state} depth={0}/>
          {!root.data.pages.some(page=>page.entries.length||page.scan_truncated)?<li role="none" className="desktop-tree-note">{tx('没有可见条目','No visible entries')}</li>:null}
          {root.hasNextPage?<li role="none"><Button size="xs" variant="ghost" disabled={root.isFetchingNextPage} onClick={()=>void root.fetchNextPage()}>{tx('加载更多','Load more')}</Button></li>:null}
          {root.data.pages.some(page=>page.scan_truncated)?<li role="none" className="desktop-tree-note">{tx('目录过大，部分条目未显示。','This directory is too large. Some entries are not shown.')}</li>:null}
        </ul>}
      {id?<details className="desktop-tree-attachments"><summary>{tx('会话附件','Conversation attachments')} ({attachments.data?.length??0})</summary>
        {attachments.isError?<p className="desktop-tree-note">{tx('附件读取失败','Unable to read attachments')}</p>:attachments.data?.map(file=><button type="button" key={file.file_id??file.path??file.filename} className="desktop-tree-row" title={file.filename}
          onClick={()=>onOpenFile?onOpenFile(id,file):setSelected(file)}><FileText/><span>{file.filename}</span></button>)}
      </details>:null}
    </div>
  </section>
}
