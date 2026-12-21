import { getLocale as uiLocale } from '@/lib/i18n'
import { useQuery } from '@tanstack/react-query'
import {
  Archive,
  ArrowDownWideNarrow,
  BookOpenText,
  Box,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  File,
  FileText,
  FolderOpen,
  NotebookPen,
  GitFork,
  Image,
  LoaderCircle,
  MessageCircle,
  Presentation,
  MoreHorizontal,
  Music,
  PanelRight,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { listArtifactCards } from '@/api/artifacts'
import { listFiles } from '@/api/files'
import { listGraphs } from '@/api/graphs'
import { searchWorkspace } from '@/api/workspace-search'
import { tx as t, useI18n } from '@/lib/i18n'
import { workspaceQueryKey } from '@/lib/query-keys'
import { useSessionPicker } from '@/lib/session-queries'
import type { ArtifactCard } from '@/types/artifacts'
import type { FileRecord, SessionFile } from '@/types/files'
import type { GraphSummary } from '@/types/graphs'
import { chatTab, getWorkspaceToolLabel, readRecentResources, toolTab, workspaceToolLabels, type WorkspaceTab, type WorkspaceTool } from './workspace-tabs-state'

type ViewMode = 'home' | 'chat' | 'file' | 'artifact' | 'all'
type FileCategory = 'all' | 'doc' | 'image' | 'other'
type SortOrder = 'recent' | 'name'

type ResourceEntry = {
  key: string
  kind: 'chat' | 'graph' | 'file' | 'artifact' | 'tool'
  title: string
  typeLabel: string
  mimeType?: string
  fileCategory?: Exclude<FileCategory, 'all'>
  timestamp: number
  opened: boolean
  disabled?: boolean
  snippet?: string
  onSelect: () => void
}

type Props = {
  workspaceId: string
  launcherId: string
  initialView?: 'home' | 'file'
  mainSessionId?: string
  projectId?: string
  voiceEnabled: boolean
  railVisible: boolean
  openTabs: WorkspaceTab[]
  creatingChat: boolean
  onCreateChat: () => void
  onTeachBack?: () => void
  onSelectTab: (tab: WorkspaceTab) => void
}

function formatRelativeTime(timestamp: number): string {
  if (!timestamp || Number.isNaN(timestamp)) return ''
  const diffMs = Date.now() - timestamp
  if (diffMs < 60_000) return t('刚刚', 'Just now')
  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 60) return t(`${minutes} 分钟前`, `${minutes}m ago`)
  const now = new Date()
  const target = new Date(timestamp)
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const yesterdayStart = todayStart - 86_400_000
  if (timestamp >= todayStart) return t('今天', 'Today')
  if (timestamp >= yesterdayStart) return t('昨天', 'Yesterday')
  const days = Math.floor((todayStart - new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime()) / 86_400_000)
  return t(`${Math.max(2, days)} 天前`, `${Math.max(2, days)}d ago`)
}

function getTimeGroupLabel(timestamp: number): string {
  if (!timestamp || Number.isNaN(timestamp)) return t('更早', 'Earlier')
  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const yesterdayStart = todayStart - 86_400_000
  if (timestamp >= todayStart) return t('今天', 'Today')
  if (timestamp >= yesterdayStart) return t('昨天', 'Yesterday')
  return t('更早', 'Earlier')
}

function classifyFile(filename: string, mimeType?: string): Exclude<FileCategory, 'all'> {
  const mime = (mimeType ?? '').toLowerCase()
  if (
    mime.startsWith('image/')
    || /\.(png|jpe?g|webp|gif|svg|bmp|ico|avif|heic)$/i.test(filename)
  ) {
    return 'image'
  }
  if (
    mime === 'application/pdf'
    || mime.includes('officedocument')
    || mime.includes('msword')
    || mime.includes('ms-excel')
    || mime.includes('ms-powerpoint')
    || mime === 'text/plain'
    || mime === 'text/markdown'
    || mime === 'text/csv'
    || /\.(pdf|docx?|pptx?|xlsx?|csv|md|markdown|txt|rtf|epub)$/i.test(filename)
  ) {
    return 'doc'
  }
  return 'other'
}

function toTimestamp(value?: string | null): number {
  if (!value) return 0
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? 0 : parsed
}

function toSessionFileTab(file: FileRecord): WorkspaceTab {
  const sourceSessionId = file.source_session_id ?? ''
  const data: SessionFile = {
    file_id: file.id,
    filename: file.original_name,
    mime_type: file.mime_type,
    size_bytes: file.size_bytes,
    path: null,
    origin: file.origin ?? 'other',
    source: file.source ?? null,
    relation: null,
    message_id: null,
    is_image: file.mime_type.startsWith('image/'),
    storage_status: file.storage_status,
    prompt_summary: null,
    created_at: file.created_at,
  }
  return {
    id: `file:${encodeURIComponent(file.id)}`,
    kind: 'file',
    title: data.filename,
    file: { sessionId: sourceSessionId, data },
  }
}

function toArtifactTab(card: ArtifactCard): WorkspaceTab {
  return {
    id: `artifact:${encodeURIComponent(card.card_id)}`,
    kind: 'artifact',
    title: card.title,
    artifact: card,
  }
}

function FileTypeIcon({ filename, mimeType }: { filename: string; mimeType?: string }) {
  const mime = (mimeType ?? '').toLowerCase()
  if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg|bmp|ico|avif|heic)$/i.test(filename)) return <Image size={15} />
  if (mime.startsWith('audio/') || /\.(ogg|wav|mp3|m4a|flac|aac)$/i.test(filename)) return <Music size={15} />
  if (/\.(html?|css|tsx?|jsx?|json|ya?ml|xml|py|sql|sh)$/i.test(filename)) return <Code2 size={15} />
  if (/\.(zip|tar|gz|rar|7z)$/i.test(filename)) return <Archive size={15} />
  if (classifyFile(filename, mimeType) === 'doc') return <FileText size={15} />
  return <File size={15} />
}

function ResourceIcon({ entry }: { entry: Pick<ResourceEntry, 'kind' | 'title' | 'mimeType'> }) {
  const { kind, title, mimeType } = entry
  if (kind === 'graph') return <GitFork size={15} />
  if (kind === 'file') return <FileTypeIcon filename={title} mimeType={mimeType} />
  if (kind === 'artifact') return <Box size={15} />
  return <MessageCircle size={15} />
}

export function NewTabPage({
  workspaceId,
  launcherId,
  initialView = 'home',
  mainSessionId,
  projectId,
  voiceEnabled,
  railVisible,
  openTabs,
  creatingChat,
  onCreateChat,
  onTeachBack,
  onSelectTab,
}: Props) {
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [composing, setComposing] = useState(false)
  const [viewMode, setViewMode] = useState<ViewMode>(initialView)
  const [fileCategory, setFileCategory] = useState<FileCategory>('all')
  const [sortOrder, setSortOrder] = useState<SortOrder>('recent')
  const [menuOpen, setMenuOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setQuery('')
    setDebouncedQuery('')
    setViewMode(initialView)
    setFileCategory('all')
    setSortOrder('recent')
    setMenuOpen(false)
  }, [launcherId, initialView])

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  useEffect(() => {
    if (composing) return
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 200)
    return () => window.clearTimeout(timer)
  }, [query, composing])

  useEffect(() => {
    if (!railVisible) return
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        if (!inputRef.current) return
        event.preventDefault()
        inputRef.current.focus()
        inputRef.current.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [railVisible])

  const sessionsQuery = useSessionPicker(workspaceId, debouncedQuery, railVisible, composing)
  const projectSessions = useSessionPicker(workspaceId, debouncedQuery, railVisible && viewMode === 'chat' && Boolean(projectId), composing, projectId)
  const graphsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'graphs'),
    queryFn: async () => (await listGraphs()) ?? [],
    enabled: railVisible,
    staleTime: 30_000,
  })
  const filesQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'new-tab-files'),
    queryFn: async () => (await listFiles({ limit: 40 })) ?? [],
    enabled: railVisible,
    staleTime: 30_000,
  })
  const artifactsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'new-tab-artifacts'),
    queryFn: async () => (await listArtifactCards({ limit: 40 })) ?? [],
    enabled: railVisible,
    staleTime: 30_000,
  })
  const searchApiQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'new-tab-search', debouncedQuery),
    queryFn: async ({ signal }) => (await searchWorkspace(debouncedQuery, 'all', 0, signal)) ?? { items: [], has_more: false, next_offset: 0 },
    enabled: railVisible && Boolean(debouncedQuery),
    staleTime: 10_000,
  })

  const isTabOpen = (id: string, sessionId?: string) =>
    openTabs.some(tab => tab.id === id || (sessionId && tab.sessionId === sessionId))

  const allEntries = useMemo(() => {
    const tabOpen = (id: string, sessionId?: string) =>
      openTabs.some(tab => tab.id === id || (sessionId && tab.sessionId === sessionId))
    const recentVisits = new Map(readRecentResources(workspaceId).map(item => [item.key, item.openedAt]))
    const entries: ResourceEntry[] = []
    const seen = new Set<string>()

    const addEntry = (entry: ResourceEntry) => {
      if (seen.has(entry.key)) return
      seen.add(entry.key)
      entries.push(entry)
    }

    for (const session of sessionsQuery.data) {
      if (session.status === 'archived') continue
      const key = `chat:${session.id}`
      const isMain = session.id === mainSessionId
      addEntry({
        key,
        kind: 'chat',
        title: session.title || t('新会话', 'New chat'),
        typeLabel: t('会话', 'Chat'),
        timestamp: recentVisits.get(key) ?? toTimestamp(session.updated_at),
        opened: tabOpen(`chat:${session.id}`, session.id),
        disabled: isMain,
        onSelect: () => onSelectTab(chatTab(session)),
      })
    }

    for (const graph of (graphsQuery.data ?? []) as GraphSummary[]) {
      const key = `graph:${graph.id}`
      addEntry({
        key,
        kind: 'graph',
        title: graph.title,
        typeLabel: t('图谱', 'Graph'),
        timestamp: recentVisits.get(key) ?? toTimestamp(graph.last_studied_at ?? graph.published_at),
        opened: tabOpen('learning'),
        onSelect: () => {
          window.dispatchEvent(new CustomEvent('learngraph:open-learning-project', { detail: { graphId: graph.id, title: graph.title } }))
          onSelectTab(toolTab('learning'))
        },
      })
    }

    for (const file of filesQuery.data ?? []) {
      const key = `file:${file.id}`
      const tab = toSessionFileTab(file)
      addEntry({
        key,
        kind: 'file',
        title: file.original_name,
        typeLabel: t('资料', 'Source'),
        mimeType: file.mime_type,
        fileCategory: classifyFile(file.original_name, file.mime_type),
        timestamp: recentVisits.get(key) ?? toTimestamp(file.created_at),
        opened: tabOpen(tab.id),
        onSelect: () => onSelectTab(tab),
      })
    }

    for (const card of artifactsQuery.data ?? []) {
      const key = `artifact:${card.card_id}`
      const tab = toArtifactTab(card)
      addEntry({
        key,
        kind: 'artifact',
        title: card.title,
        typeLabel: t('产物', 'Artifact'),
        timestamp: recentVisits.get(key) ?? toTimestamp(card.updated_at ?? card.created_at),
        opened: tabOpen(tab.id),
        onSelect: () => onSelectTab(tab),
      })
    }

    if (debouncedQuery) {
      for (const hit of searchApiQuery.data?.items ?? []) {
        if (hit.kind === 'file') {
          const matchedFile = (filesQuery.data ?? []).find(f => f.id === hit.id)
          if (matchedFile) {
            const tab = toSessionFileTab(matchedFile)
            addEntry({
              key: `file:${hit.id}`,
              kind: 'file',
              title: hit.title,
              typeLabel: t('资料', 'Source'),
              mimeType: matchedFile.mime_type,
              fileCategory: classifyFile(hit.title, matchedFile.mime_type),
              timestamp: recentVisits.get(`file:${hit.id}`) ?? toTimestamp(hit.updated_at),
              opened: tabOpen(tab.id),
              onSelect: () => onSelectTab(tab),
            })
          }
        } else {
          const targetSessionId = hit.session_id ?? hit.id
          const isMain = targetSessionId === mainSessionId
          addEntry({
            key: `chat:${targetSessionId}`,
            kind: 'chat',
            title: hit.title || t('新会话', 'New chat'),
            typeLabel: t('会话', 'Chat'),
            timestamp: recentVisits.get(`chat:${targetSessionId}`) ?? toTimestamp(hit.updated_at),
            opened: tabOpen(`chat:${targetSessionId}`, targetSessionId),
            disabled: isMain,
            snippet: hit.snippet.trim() || undefined,
            onSelect: () => onSelectTab(chatTab({ id: targetSessionId, title: hit.title || t('新会话', 'New chat') })),
          })
        }
      }

      const qLower = debouncedQuery.toLowerCase()
      const tools = (Object.keys(workspaceToolLabels) as WorkspaceTool[]).filter(kind => kind !== 'voice' || voiceEnabled)
      for (const kind of tools) {
        const label = getWorkspaceToolLabel(kind)
        if (`${label} ${kind}`.toLowerCase().includes(qLower)) {
          addEntry({
            key: `tool:${kind}`,
            kind: kind === 'learning' ? 'graph' : 'tool',
            title: label,
            typeLabel: t('功能', 'Tool'),
            timestamp: 0,
            opened: tabOpen(kind),
            onSelect: () => onSelectTab(toolTab(kind)),
          })
        }
      }
    }

    return entries.sort((a, b) => b.timestamp - a.timestamp)
  }, [artifactsQuery.data, debouncedQuery, filesQuery.data, graphsQuery.data, mainSessionId, onSelectTab, openTabs, searchApiQuery.data?.items, sessionsQuery.data, voiceEnabled, workspaceId, uiLocale()])

  const normalizedQuery = query.trim().toLowerCase()
  const baseEntries = useMemo(() => {
    let list = allEntries
    if (viewMode === 'file') list = list.filter(item => item.kind === 'file')
    else if (viewMode === 'artifact') list = list.filter(item => item.kind === 'artifact')
    if (normalizedQuery) {
      list = list.filter(item =>
        item.title.toLowerCase().includes(normalizedQuery)
        || item.typeLabel.toLowerCase().includes(normalizedQuery)
        || item.snippet?.toLowerCase().includes(normalizedQuery),
      )
    }
    return list
  }, [allEntries, normalizedQuery, viewMode])

  const fileCategoryCounts = useMemo(() => {
    const counts = { all: 0, doc: 0, image: 0, other: 0 }
    if (viewMode !== 'file') return counts
    for (const item of baseEntries) {
      counts.all += 1
      if (item.fileCategory === 'doc') counts.doc += 1
      else if (item.fileCategory === 'image') counts.image += 1
      else counts.other += 1
    }
    return counts
  }, [baseEntries, viewMode])

  const filteredEntries = useMemo(() => {
    let list = baseEntries
    if (viewMode === 'file' && fileCategory !== 'all') {
      list = list.filter(item => (item.fileCategory ?? 'other') === fileCategory)
    }
    if (sortOrder === 'name') {
      return [...list].sort((a, b) => a.title.localeCompare(b.title, uiLocale()))
    }
    return list
  }, [baseEntries, fileCategory, sortOrder, viewMode, uiLocale()])

  const recentEntries = filteredEntries.slice(0, viewMode === 'home' && !normalizedQuery ? 6 : 30)
  const showSearchOrCategory = Boolean(normalizedQuery) || viewMode !== 'home'
  const isSubView = viewMode !== 'home' && !normalizedQuery
  const isFileView = viewMode === 'file'
  const { tx } = useI18n()
  const categoryTitle = viewMode === 'file' ? tx('资料', 'Sources') : viewMode === 'artifact' ? tx('产物', 'Artifacts') : viewMode === 'all' ? tx('全部最近打开', 'All recent') : tx('搜索结果', 'Search results')
  const loadingAny = (sessionsQuery.isPending || graphsQuery.isPending || filesQuery.isPending || artifactsQuery.isPending) && filteredEntries.length === 0
  const showGroupedFileList = isFileView && sortOrder === 'recent'

  const groupedFileEntries = useMemo(() => {
    if (!showGroupedFileList) return []
    const groups: Array<{ label: string; items: ResourceEntry[] }> = []
    const byLabel = new Map<string, ResourceEntry[]>()
    for (const item of recentEntries) {
      const label = getTimeGroupLabel(item.timestamp)
      let bucket = byLabel.get(label)
      if (!bucket) {
        bucket = []
        byLabel.set(label, bucket)
        groups.push({ label, items: bucket })
      }
      bucket.push(item)
    }
    return groups
  }, [recentEntries, showGroupedFileList])

  const fileTabs: Array<{ id: FileCategory; label: string; count: number }> = [
    { id: 'all', label: tx('全部', 'All'), count: fileCategoryCounts.all },
    { id: 'doc', label: tx('文档', 'Docs'), count: fileCategoryCounts.doc },
    { id: 'image', label: tx('图片', 'Images'), count: fileCategoryCounts.image },
    { id: 'other', label: tx('其他', 'Other'), count: fileCategoryCounts.other },
  ]

  const renderRow = (item: ResourceEntry) => (
    <button
      key={item.key}
      type="button"
      className={`new-tab-page__row${isFileView ? ' new-tab-page__row--file' : ''}`}
      disabled={item.disabled}
      onClick={item.onSelect}
    >
      <span className="new-tab-page__thumb" aria-hidden="true">
        <ResourceIcon entry={item} />
      </span>
      <span className="new-tab-page__row-content">
        <span className="new-tab-page__row-title" title={item.title}>{item.title}</span>
        {item.snippet && <span className="new-tab-page__row-snippet" title={item.snippet}>{item.snippet}</span>}
      </span>
      {!isFileView && <span className="new-tab-page__row-type">{item.typeLabel}</span>}
      <span className="new-tab-page__row-time">
        {item.disabled ? tx('当前主会话', 'Current chat') : item.opened ? <Check size={13} aria-label={tx('已打开', 'Opened')} /> : formatRelativeTime(item.timestamp)}
      </span>
    </button>
  )

  return (
    <div className="new-tab-page">
      <div className={`new-tab-page__inner${isSubView ? ' new-tab-page__inner--subview' : ''}`}>
        {isSubView ? (
          <div className="new-tab-page__subhead">
            <button
              type="button"
              className="new-tab-page__icon-btn"
              aria-label={tx('返回', 'Back')}
              title={tx('返回', 'Back')}
              onClick={() => { setViewMode('home'); setFileCategory('all'); setMenuOpen(false) }}
            >
              <ChevronLeft size={17} />
            </button>
            <div className="new-tab-page__subhead-titles">
              <h2>{categoryTitle}</h2>
              <span className="new-tab-page__count">{baseEntries.length}</span>
            </div>
            <div className="new-tab-page__subhead-actions">
              <button
                type="button"
                className={`new-tab-page__icon-btn${sortOrder === 'name' ? ' is-active' : ''}`}
                aria-label={sortOrder === 'recent' ? tx('按名称排序', 'Sort by name') : tx('按最近修改排序', 'Sort by recent')}
                aria-pressed={sortOrder === 'name'}
                title={sortOrder === 'recent' ? tx('按最近修改排序（点击切换为按名称）', 'Sorted by recent (click to sort by name)') : tx('按名称排序（点击切换为按最近修改）', 'Sorted by name (click to sort by recent)')}
                onClick={() => setSortOrder(prev => (prev === 'recent' ? 'name' : 'recent'))}
              >
                <ArrowDownWideNarrow size={16} />
              </button>
              <div className="new-tab-page__menu-wrap" ref={menuRef}>
                <button
                  type="button"
                  className={`new-tab-page__icon-btn${menuOpen ? ' is-active' : ''}`}
                  aria-label={tx('更多操作', 'More actions')}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  title={tx('更多', 'More')}
                  onClick={() => setMenuOpen(prev => !prev)}
                >
                  <MoreHorizontal size={16} />
                </button>
                {menuOpen && (
                  <div className="new-tab-page__menu" role="menu">
                    <button
                      type="button"
                      role="menuitem"
                      className="new-tab-page__menu-item"
                      onClick={() => {
                        setMenuOpen(false)
                        if (viewMode === 'file') void filesQuery.refetch()
                        else if (viewMode === 'artifact') void artifactsQuery.refetch()
                        else {
                          void filesQuery.refetch()
                          void artifactsQuery.refetch()
                          void graphsQuery.refetch()
                        }
                      }}
                    >
                      <RefreshCw size={14} />
                      <span>{tx('刷新列表', 'Refresh')}</span>
                    </button>
                    {isFileView && (
                      <button
                        type="button"
                        role="menuitem"
                        className="new-tab-page__menu-item"
                        onClick={() => { setMenuOpen(false); onSelectTab(toolTab('files')) }}
                      >
                        <FolderOpen size={14} />
                        <span>{tx('打开当前会话文件', 'Open current chat files')}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <h2 className="new-tab-page__title">{tx('打开一个工作空间', 'Open a workspace')}</h2>
        )}

        <div className="new-tab-page__search">
          <Search size={16} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            aria-label={tx('搜索会话、图谱、文件或产物', 'Search chats, graphs, files, or artifacts')}
            placeholder={tx('搜索会话、图谱、文件或产物', 'Search chats, graphs, files, or artifacts')}
            value={query}
            onChange={event => setQuery(event.target.value)}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
          />
          {query ? (
            <button
              type="button"
              className="new-tab-page__clear"
              aria-label={tx('清空搜索', 'Clear search')}
              onClick={() => { setQuery(''); setDebouncedQuery(''); inputRef.current?.focus() }}
            >
              <X size={14} />
            </button>
          ) : (
            <kbd className="new-tab-page__kbd" aria-hidden="true">⌘K</kbd>
          )}
        </div>

        {!showSearchOrCategory && (
          <div className="new-tab-page__shortcuts" aria-label={tx('快捷入口', 'Shortcuts')}>
            <button type="button" className="new-tab-page__card" disabled={creatingChat} onClick={onCreateChat}>
              {creatingChat ? <LoaderCircle size={20} className="animate-spin" /> : <MessageCircle size={20} />}
              <span>{creatingChat ? tx('创建中…', 'Creating…') : mainSessionId && mainSessionId !== 'new' ? tx('基于当前会话追问', 'Follow up on current chat') : tx('新建侧边对话', 'New side chat')}</span>
            </button>
            {onTeachBack && <button type="button" className="new-tab-page__card" disabled={creatingChat} onClick={onTeachBack}>
              <Presentation size={20} />
              <span>{tx('换我来讲', 'Teach back')}</span>
            </button>}
            <button type="button" className="new-tab-page__card" onClick={() => setViewMode('chat')}>
              <PanelRight size={20} />
              <span>{tx('打开已有会话', 'Open existing chat')}</span>
            </button>
            <button type="button" className="new-tab-page__card" onClick={() => onSelectTab(toolTab('learning'))}>
              <GitFork size={20} />
              <span>{tx('知识图谱', 'Knowledge graph')}</span>
            </button>
            <button type="button" className="new-tab-page__card" onClick={() => { setFileCategory('all'); setViewMode('file') }}>
              <FileText size={20} />
              <span>{tx('资料', 'Sources')}</span>
            </button>
            <button type="button" className="new-tab-page__card" onClick={() => setViewMode('artifact')}>
              <Box size={20} />
              <span>{tx('产物', 'Artifacts')}</span>
            </button>
            <button type="button" className="new-tab-page__card" onClick={() => onSelectTab(toolTab('files'))}>
              <FolderOpen size={20} />
              <span>{tx('会话文件', 'Chat files')}</span>
            </button>
            <button type="button" className="new-tab-page__card" onClick={() => onSelectTab(toolTab('notes'))}>
              <BookOpenText size={20} />
              <span>{tx('学习笔记', 'Notes')}</span>
            </button>
          </div>
        )}

        {isFileView && (
          <div className="new-tab-page__tabs" role="tablist" aria-label={tx('资料分类筛选', 'Filter sources')}>
            {fileTabs.map(tab => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                className="new-tab-page__tab"
                aria-selected={fileCategory === tab.id}
                onClick={() => setFileCategory(tab.id)}
              >
                <span>{tab.label}</span>
                <span className="new-tab-page__tab-count">{tab.count}</span>
              </button>
            ))}
          </div>
        )}

        {viewMode === 'chat' ? <section className="new-tab-page__recent" aria-label={tx('打开已有会话', 'Open existing chat')}>
          <div className="new-tab-page__section-head"><h3>{tx('打开已有会话', 'Open existing chat')}</h3></div>
          <div className="new-tab-page__list">
            {([...(projectId ? [{ label: tx('当前项目', 'Current project'), picker: projectSessions, belongs: (session: { project_id: string | null }) => session.project_id === projectId }] : []),
              { label: tx('最近会话', 'Recent chats'), picker: sessionsQuery, belongs: (session: { project_id: string | null }) => !projectId || session.project_id !== projectId },
            ]).map(({ label, picker, belongs }) => {
              const items = picker.data.filter(session => session.status !== 'archived' && session.id !== mainSessionId && belongs(session))
              return <div key={label} className="new-tab-page__group-block">
                <div className="new-tab-page__group">{label}</div>
                {items.map(session => renderRow({ key: `chat:${session.id}`, kind: 'chat', title: session.title || tx('新会话', 'New chat'), typeLabel: tx('会话', 'Chat'), timestamp: toTimestamp(session.updated_at), opened: isTabOpen(`chat:${session.id}`, session.id), onSelect: () => onSelectTab(chatTab(session)) }))}
                {picker.isPending || picker.waiting ? <p className="new-tab-page__status">{tx('正在读取会话…', 'Loading chats…')}</p> : picker.isError ? <button type="button" className="new-tab-page__more" onClick={() => void picker.refetch()}>{tx('读取失败，重试', 'Failed to load, retry')}</button> : !items.length && !picker.hasNextPage ? <p className="new-tab-page__status">{tx('暂无可打开的会话', 'No chats available')}</p> : null}
                {picker.hasNextPage ? <button type="button" className="new-tab-page__more" disabled={picker.isFetchingNextPage} onClick={() => void picker.fetchNextPage()}>{picker.isFetchingNextPage ? tx('读取中…', 'Loading…') : tx('加载更多会话', 'Load more chats')} <ChevronRight size={14} /></button> : null}
              </div>
            })}
          </div>
        </section> : <section className="new-tab-page__recent" aria-label={showSearchOrCategory ? categoryTitle : tx('最近打开', 'Recent')}>
          {!isSubView && (
            <div className="new-tab-page__section-head">
              <h3>{normalizedQuery ? `${categoryTitle} (${filteredEntries.length})` : tx('最近打开', 'Recent')}</h3>
              {!showSearchOrCategory && (
                <button type="button" className="new-tab-page__more" onClick={() => setViewMode('all')}>
                  {tx('查看全部', 'View all')} <ChevronRight size={14} />
                </button>
              )}
            </div>
          )}

          {isFileView && !normalizedQuery && fileCategory === 'all' && (
            <button type="button" className="new-tab-page__row new-tab-page__row--file new-tab-page__row--pinned"
              onClick={() => onSelectTab(toolTab('notes'))}>
              <span className="new-tab-page__thumb" aria-hidden="true"><NotebookPen size={15} /></span>
              <span className="new-tab-page__row-title">{tx('学习笔记', 'Notes')}</span>
              <span className="new-tab-page__row-time">{isTabOpen('notes') ? tx('已打开', 'Opened') : tx('面板', 'Panel')}</span>
            </button>
          )}
          {isFileView && !normalizedQuery && fileCategory === 'all' && (
            <button
              type="button"
              className="new-tab-page__row new-tab-page__row--file new-tab-page__row--pinned"
              onClick={() => onSelectTab(toolTab('files'))}
            >
              <span className="new-tab-page__thumb" aria-hidden="true">
                <FolderOpen size={15} />
              </span>
              <span className="new-tab-page__row-title">{tx('当前会话文件', 'Current chat files')}</span>
              <span className="new-tab-page__row-time">{isTabOpen('files') ? tx('已打开', 'Opened') : tx('面板', 'Panel')}</span>
            </button>
          )}

          {loadingAny ? (
            <p className="new-tab-page__status" role="status">{tx('正在读取资源…', 'Loading resources…')}</p>
          ) : recentEntries.length === 0 ? (
            <p className="new-tab-page__status">
              {normalizedQuery ? tx('没有找到匹配的资源', 'No matching resources found') : isFileView && fileCategory !== 'all' ? tx('该分类下暂无资料', 'No sources in this category') : tx('暂无最近打开记录', 'No recent items yet')}
            </p>
          ) : showGroupedFileList ? (
            <div className="new-tab-page__list">
              {groupedFileEntries.map(group => (
                <div key={group.label} className="new-tab-page__group-block">
                  <div className="new-tab-page__group">{group.label}</div>
                  {group.items.map(renderRow)}
                </div>
              ))}
            </div>
          ) : (
            <div className="new-tab-page__list">
              {recentEntries.map(renderRow)}
            </div>
          )}
        </section>}

        {isSubView && !loadingAny && viewMode !== 'chat' && (
          <div className="new-tab-page__foot">
            <span>{tx(`共 ${filteredEntries.length} 项 · ${sortOrder === 'recent' ? '按最近修改排序' : '按名称排序'}`, `${filteredEntries.length} items · ${sortOrder === 'recent' ? 'Sorted by recent' : 'Sorted by name'}`)}</span>
          </div>
        )}
      </div>
    </div>
  )
}
