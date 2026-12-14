import { lazy, Suspense, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, BookOpenText, FileText, FolderOpen, Plus, Search, Trash2 } from 'lucide-react'
import { apiClient } from '@/api/client'
import { authStore } from '@/api/auth-store'
import { tx } from '@/lib/i18n'
import { toast } from '@/lib/notifications'
import type { DocumentData } from './editor'
import './notes.css'

const Editor = lazy(() => import('./editor'))
type Entry = Pick<DocumentData, 'id' | 'title' | 'revision'> & { updated_at: string, pending: number }
type Props = { workspaceId: string, onBack: () => void, compact?: boolean }

export function NotesRail({ workspaceId, children }: { workspaceId: string, children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return <div className="right-rail-panel study-rail">
    <nav className="study-tabs">
      <button aria-pressed={!open} onClick={() => setOpen(false)}><FolderOpen />{tx('文件', 'Files')}</button>
      <button aria-pressed={open} onClick={() => setOpen(true)}><BookOpenText />{tx('学习笔记', 'Notes')}</button>
    </nav>
    {open ? <NotesLibrary workspaceId={workspaceId} onBack={() => setOpen(false)} compact /> : children}
  </div>
}

export function NotesLibrary({ workspaceId, onBack, compact }: Props) {
  const [id, setId] = useState('')
  const [filter, setFilter] = useState('')
  const client = useQueryClient()
  const key = ['study-notes', workspaceId, authStore.getSession()?.userId]
  const index = useQuery({ queryKey: key, queryFn: () => apiClient.get<Entry[]>('/study-notes'),
    enabled: !id, refetchInterval: 15000, staleTime: 0 })
  const note = useQuery({ queryKey: [...key, id], queryFn: () => apiClient.get<DocumentData>(`/study-notes/${id}`),
    enabled: !!id, gcTime: 0, staleTime: Infinity })
  const refresh = () => client.invalidateQueries({ queryKey: key, exact: true })
  const create = useMutation({ mutationFn: (draft: Partial<DocumentData>) => apiClient.post<DocumentData>('/study-notes', draft),
    onSuccess: data => {
      client.setQueryData([...key, data.id], data)
      setId(data.id)
      void refresh()
    }, onError: error => toast.error(error.message) })
  const remove = useMutation({ mutationFn: (entry: Entry) => apiClient.delete(`/study-notes/${entry.id}?revision=${entry.revision}`),
    onSettled: refresh, onError: error => toast.error(error.message) })
  const entries = index.data?.filter(item => (item.title || tx('无标题笔记', 'Untitled')).toLowerCase().includes(filter.trim().toLowerCase()))
  const back = () => {
    setId('')
    void refresh()
  }
  if (id && note.data) return <Suspense fallback={<p role="status">{tx('打开笔记中…', 'Opening…')}</p>}>
    <Editor key={id} initial={note.data} compact={compact} onBack={back} onCopy={create.mutateAsync} />
  </Suspense>
  return <section className="study-index" data-compact={compact}>
    <header className="study-bar">
      <button title={tx('返回', 'Back')} onClick={id ? back : onBack}><ArrowLeft /></button>
      <h1>{tx('学习笔记', 'Notes')}</h1>
      <button className="study-primary" disabled={create.isPending} onClick={() => create.mutate({})}><Plus />{tx('新建笔记', 'New note')}</button>
    </header>
    <div className="study-entries">
      <label><Search /><input type="search" placeholder={tx('搜索笔记标题', 'Search titles')} value={filter} onChange={event => setFilter(event.target.value)} /></label>
      {id || index.isError ? <p role="status">{(note.error || index.error)?.message ?? tx('打开中…', 'Opening…')}</p> :
        index.isLoading ? <p>{tx('正在加载…', 'Loading…')}</p> : !entries?.length ? <p>{filter ? tx('没有匹配的笔记', 'No results') : tx('还没有学习笔记', 'No notes yet')}</p> :
        entries.map(entry => <div key={entry.id} className="study-entry">
          <button onClick={() => setId(entry.id)}><FileText /><span>{entry.title || tx('无标题笔记', 'Untitled')}
            <small>{new Date(entry.updated_at).toLocaleString()}</small></span>
            {!!entry.pending && <em>{entry.pending} {tx('待审阅', 'pending')}</em>}
          </button>
          <button title={tx('删除笔记', 'Delete note')} disabled={remove.isPending} onClick={() => {
            if (confirm(tx('确定删除笔记及审阅记录？', 'Delete this note and its reviews?'))) remove.mutate(entry)
          }}><Trash2 /></button>
        </div>)}
    </div>
  </section>
}
