import { lazy, Suspense, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDownWideNarrow, ArrowLeft, FileText, Plus, Search, Trash2 } from 'lucide-react'
import { apiClient } from '@/api/client'
import { authStore } from '@/api/auth-store'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { tx } from '@/lib/i18n'
import { toast } from '@/lib/notifications'
import type { DocumentData } from './editor'
import { ExportNoteMenu } from './export'
import './notes.css'

const Editor = lazy(() => import('./editor'))
type Entry = Pick<DocumentData, 'id' | 'title' | 'revision'> & { updated_at: string, pending: number }
type Props = { workspaceId: string, onBack?: () => void, compact?: boolean }
type SortBy = 'recent' | 'name'

export function NotesLibrary({ workspaceId, onBack, compact }: Props) {
  const [id, setId] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<Entry | null>(null)
  const [filter, setFilter] = useState('')
  const [sortBy, setSortBy] = useState<SortBy>('recent')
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
    }, onError: error => toast.error(error) })
  const remove = useMutation({ mutationFn: (entry: Entry) => apiClient.delete(`/study-notes/${entry.id}?revision=${entry.revision}`),
    onSuccess: () => setDeleteTarget(null),
    onSettled: refresh, onError: error => toast.error(error) })
  const untitled = tx('无标题笔记', 'Untitled')
  const entries = index.data
    ?.filter(item => (item.title || untitled).toLowerCase().includes(filter.trim().toLowerCase()))
    .slice()
    .sort((a, b) => sortBy === 'name'
      ? (a.title || untitled).localeCompare(b.title || untitled, undefined, { numeric: true, sensitivity: 'base' })
      : new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())
  const back = () => {
    setId('')
    void refresh()
  }
  if (id && note.data) return <Suspense fallback={<p role="status">{tx('打开笔记中…', 'Opening…')}</p>}>
    <Editor key={id} initial={note.data} compact={compact} onBack={back} onCopy={create.mutateAsync} />
  </Suspense>
  return <section className="study-index" data-compact={compact}>
    <header className="study-bar">
      {(id || onBack) && <button title={tx('返回', 'Back')} onClick={id ? back : onBack}><ArrowLeft /></button>}
      <h1>{tx('学习笔记', 'Notes')}</h1>
      <button
        type="button"
        aria-label={sortBy === 'recent' ? tx('按名称排序', 'Sort by name') : tx('按最近修改排序', 'Sort by recent')}
        aria-pressed={sortBy === 'name'}
        title={sortBy === 'recent' ? tx('按最近修改排序（点击切换为按名称）', 'Sorted by recent (click to sort by name)') : tx('按名称排序（点击切换为按最近修改）', 'Sorted by name (click to sort by recent)')}
        onClick={() => setSortBy(prev => prev === 'recent' ? 'name' : 'recent')}
      >
        <ArrowDownWideNarrow />
        <span>{sortBy === 'recent' ? tx('最近', 'Recent') : tx('名称', 'Name')}</span>
      </button>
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
          <ExportNoteMenu
            noteId={entry.id}
            getTitle={() => entry.title}
            disabled={remove.isPending}
          />
          <button title={tx('删除笔记', 'Delete note')} disabled={remove.isPending} onClick={() => setDeleteTarget(entry)}>
            <Trash2 />
          </button>
        </div>)}
    </div>
    <AlertDialog open={!!deleteTarget} onOpenChange={open => {
      if (!open && !remove.isPending) setDeleteTarget(null)
    }}>
      <AlertDialogContent className="study-delete-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">
            {tx('删除笔记「{title}」？', 'Delete note “{title}”?', {
              title: deleteTarget?.title || tx('无标题笔记', 'Untitled'),
            })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {tx('这篇笔记及其审阅记录将一并删除。', 'This note and its review history will be deleted.')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={remove.isPending}>{tx('取消', 'Cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={remove.isPending} onClick={event => {
            event.preventDefault()
            if (deleteTarget && !remove.isPending) remove.mutate(deleteTarget)
          }}>
            {remove.isPending ? tx('正在删除…', 'Deleting…') : tx('删除笔记', 'Delete note')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </section>
}
