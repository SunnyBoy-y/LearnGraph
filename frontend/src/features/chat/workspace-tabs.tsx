import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getFile } from '@/api/files'
import { getArtifactCardPreview } from '@/api/artifacts'
import { WORKSPACE_ARTIFACT_PARAM, WORKSPACE_FILE_PARAM } from '@/components/resources/workspace-file-link'
import { ArrowLeft, Box, Check, ChevronDown, ChevronLeft, ChevronRight, Files, FileText, GitFork, LoaderCircle, MessageCircle, MoreHorizontal, Pin, Plus, X } from 'lucide-react'
import { LayoutGroup, motion } from 'motion/react'
import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { createSession } from '@/api/sessions'
import { Button } from '@/components/ui/button'
import { ContextMenuProvider, useContextMenu } from '@/components/shared/context-menu'
import type { ContextTarget } from '@/components/shared/context-actions'
import { Input } from '@/components/ui/input'
import { toast } from '@/lib/notifications'
import { cacheCreatedSession } from '@/lib/session-queries'
import { ensureSelectionExplanationRecord, type SelectionExplanationOpenDetail } from './selection-explanation'
import { sessionFileKey } from '@/lib/session-files'
import type { SessionFile } from '@/types/files'
import type { Session } from '@/types/sessions'
import { NewTabPage } from './new-tab-page'
import {
  chatTab,
  ensureWorkspaceTabs,
  launcherTab,
  moveWorkspaceTab,
  openWorkspaceTab,
  readWorkspaceTabs,
  recordRecentResource,
  removeWorkspaceTabs,
  replaceWorkspaceLauncher,
  workspaceTabsKey,
  type WorkspaceTab,
  type WorkspaceTool,
} from './workspace-tabs-state'
import { MOTION_DURATION_MS, MOTION_EASE, MOTION_SPRING_TAB, usePrefersReducedMotion } from '@/lib/motion'
import './workspace-tabs.css'

const SideConversationRail = lazy(() => import('./right-rail-panels').then(module => ({ default: module.SideConversationRail })))
const SessionFilePreviewTab = lazy(() => import('./session-file-preview').then(module => ({ default: module.SessionFilePreviewTab })))
const ArtifactPreview = lazy(() => import('@/features/artifacts/card-preview').then(module => ({ default: module.ArtifactPreview })))
const toolIcons = {
  learning: GitFork,
  files: Files,
  file: FileText,
  artifact: Box,
  capability: GitFork,
  voice: MessageCircle,
  chat: MessageCircle,
  launcher: Plus,
}

type Props = {
  workspaceId: string
  sessionId?: string
  session?: Session
  projectId?: string
  projectTitle?: string
  voiceEnabled: boolean
  settingsReady: boolean
  railVisible: boolean
  onBack?: () => void
  selection?: SelectionExplanationOpenDetail | null
  selectionParentId?: string
  onCloseSelection?: () => void
  renderTool(kind: WorkspaceTool, openFile: (sessionId: string, file: SessionFile) => void): ReactNode
}

export function WorkspaceTabs(props: Props) {
  return <ContextMenuProvider><WorkspaceTabsContent {...props} /></ContextMenuProvider>
}

function WorkspaceTabsContent({ workspaceId, sessionId, session, projectId, voiceEnabled, settingsReady, railVisible, onBack, selection, selectionParentId, onCloseSelection, renderTool }: Props) {
  const contextMenu = useContextMenu()
  const [state, setState] = useState(() => readWorkspaceTabs(workspaceId))
  const [resident, setResident] = useState<WorkspaceTab[]>([])
  const [selections, setSelections] = useState<Record<string, { detail: SelectionExplanationOpenDetail; parent?: string }>>({})
  const [runs, setRuns] = useState<Record<string, 'running' | 'done'>>({})
  const launcherSequence = useRef(1)
  const [creating, setCreating] = useState(false)
  const [rename, setRename] = useState<{ id: string; text: string }>()
  const [dragOver, setDragOver] = useState<string>()
  const [overflow, setOverflow] = useState({ left: false, right: false })
  const [allTabsOpen, setAllTabsOpen] = useState(false)
  const creatingRef = useRef(false)
  const dragged = useRef<string | undefined>(undefined)
  const strip = useRef<HTMLDivElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const navigate = useNavigate()
  const location = useLocation()
  const requestedFile = new URLSearchParams(location.search).get(WORKSPACE_FILE_PARAM) || ''
  const storedFile = useQuery({ queryKey: ['workspaces', workspaceId, 'workbench-file', requestedFile], enabled: !!requestedFile, retry: false, staleTime: 30_000, queryFn: ({ signal }) => getFile(requestedFile, { signal }) })
  const requestedArtifact = new URLSearchParams(location.search).get(WORKSPACE_ARTIFACT_PARAM) || ''
  const artifactRequest = useQuery({ queryKey: ['workspaces', workspaceId, 'workbench-artifact', requestedArtifact], enabled: !!requestedArtifact, retry: false, gcTime: 0, queryFn: () => getArtifactCardPreview(requestedArtifact) })
  const openedArtifact = useRef('')

  const nextLauncher = useCallback(() => launcherTab(`launcher:${++launcherSequence.current}`), [])

  useEffect(() => {
    const request = `${location.key}:${requestedArtifact}`
    if (!requestedArtifact || openedArtifact.current === request || (!artifactRequest.data && !artifactRequest.isError)) return
    openedArtifact.current = request
    if (!artifactRequest.data) { toast.error('产物不存在、已删除或无权访问。'); return }
    const { preview_snapshot: _snapshot, ...artifact } = artifactRequest.data
    setState(current => openWorkspaceTab(current, { id: `artifact:${encodeURIComponent(artifact.card_id)}`, kind: 'artifact', title: artifact.title, artifact }))
  }, [location.key, requestedArtifact, artifactRequest.data, artifactRequest.isError])

  const openedRequest = useRef('')
  useEffect(() => {
    const request = `${location.key}:${requestedFile}`
    if (!requestedFile || openedRequest.current === request || (!storedFile.data && !storedFile.isError)) return
    openedRequest.current = request
    if (storedFile.isError) { toast.error('文件不存在、已删除或无权访问。'); return }
    const file = storedFile.data!
    const sourceSessionId = file.source_session_id ?? ''
    const data: SessionFile = { file_id: file.id, filename: file.original_name, mime_type: file.mime_type, size_bytes: file.size_bytes, path: null, origin: file.origin ?? 'other', source: file.source ?? null, relation: null, message_id: null, is_image: file.mime_type.startsWith('image/'), storage_status: file.storage_status, prompt_summary: null, created_at: file.created_at }
    const id = data.file_id ? `file:${encodeURIComponent(data.file_id)}` : `path:${encodeURIComponent(sourceSessionId)}:${encodeURIComponent(sessionFileKey(data))}`
    setState(current => openWorkspaceTab(current, { id, kind: 'file', title: data.filename, file: { sessionId: sourceSessionId, data } }))
  }, [location.key, requestedFile, storedFile.data, storedFile.isError])

  const client = useQueryClient()
  const domId = useId()
  const reducedMotion = usePrefersReducedMotion()
  const visible = state.tabs.filter(tab => !(tab.sessionId && tab.sessionId === sessionId) && (tab.kind !== 'voice' || voiceEnabled))
  const active = visible.find(tab => tab.id === state.activeId) ?? visible[0]
  const activeId = active?.id
  const launcher = active?.kind === 'launcher' ? active : undefined

  const updateOverflow = useCallback(() => {
    const el = strip.current
    if (!el) return
    const left = el.scrollLeft > 2
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
    setOverflow(prev => (prev.left === left && prev.right === right ? prev : { left, right }))
  }, [])

  useEffect(() => {
    updateOverflow()
    const el = strip.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateOverflow)
    observer.observe(el)
    return () => observer.disconnect()
  }, [updateOverflow, visible.length, activeId, railVisible])

  useEffect(() => {
    if (!allTabsOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setAllTabsOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAllTabsOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [allTabsOpen])

  useEffect(() => {
    try { localStorage.setItem(workspaceTabsKey(workspaceId), JSON.stringify({ ...state, tabs: state.tabs.filter(tab => tab.kind !== 'launcher' && tab.kind !== 'file' && tab.kind !== 'artifact' && (tab.kind !== 'chat' || tab.sessionId)) })) } catch { /* storage is optional */ }
  }, [state, workspaceId])

  useEffect(() => {
    setState(current => ensureWorkspaceTabs(
      removeWorkspaceTabs(current, tab => Boolean(tab.sessionId && tab.sessionId === sessionId) || (settingsReady && !voiceEnabled && tab.kind === 'voice')),
      nextLauncher,
    ))
  }, [sessionId, settingsReady, voiceEnabled, nextLauncher])

  useEffect(() => {
    if (!selection) return
    const record = ensureSelectionExplanationRecord(selection, selection.parentSessionId)
    const tab: WorkspaceTab = { id: `chat:selection:${record.id}`, kind: 'chat', title: `划词解释 · ${record.selectedText.replace(/\s+/gu, ' ').slice(0, 24)}`, sessionId: record.explanationSessionId }
    const known = state.tabs.find(item => item.id === tab.id || (tab.sessionId && item.sessionId === tab.sessionId))
    setSelections(current => ({ ...current, [known?.id ?? tab.id]: { detail: { ...selection, recordId: record.id }, parent: selectionParentId } }))
    setState(current => openWorkspaceTab(current, tab))
    // The originating selection, rather than later tab changes, opens this view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection, selectionParentId])

  useEffect(() => {
    if (active?.kind === 'chat') setResident(current => current.some(item => item.id === active.id) ? current : [...current, active])
    if (activeId) {
      strip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      updateOverflow()
    }
    if (active && active.kind !== 'launcher') {
      if (active.kind === 'chat' && active.sessionId) {
        recordRecentResource(workspaceId, { key: `chat:${active.sessionId}`, kind: 'chat', id: active.sessionId, title: active.alias || active.title, sessionId: active.sessionId })
      } else if (active.kind === 'file' && active.file?.data.file_id) {
        recordRecentResource(workspaceId, { key: `file:${active.file.data.file_id}`, kind: 'file', id: active.file.data.file_id, title: active.alias || active.title })
      } else if (active.kind === 'artifact' && active.artifact) {
        recordRecentResource(workspaceId, { key: `artifact:${active.artifact.card_id}`, kind: 'artifact', id: active.artifact.card_id, title: active.alias || active.title })
      }
    }
  }, [active, activeId, updateOverflow, workspaceId])

  useEffect(() => {
    setResident(current => {
      const next = current.filter(tab => state.tabs.some(open => open.id === tab.id) || runs[tab.id] === 'running')
      return next.length === current.length ? current : next
    })
  }, [state.tabs, runs])

  const activate = (id: string) => {
    setState(current => ({ ...current, activeId: id }))
    setRuns(current => current[id] === 'done' ? { ...current, [id]: undefined } as typeof current : current)
  }
  const close = (id: string) => {
    setState(current => ensureWorkspaceTabs(removeWorkspaceTabs(current, tab => tab.id === id && !tab.pinned), nextLauncher))
    if (selections[id]) onCloseSelection?.()
  }
  const openLauncher = () => {
    const tab = nextLauncher()
    setState(current => openWorkspaceTab(current, tab))
  }
  const openFromLauncher = (launcherId: string, tab: WorkspaceTab) => {
    setState(current => replaceWorkspaceLauncher(current, launcherId, tab))
  }
  const openFile = (sourceSessionId: string, data: SessionFile) => {
    const id = data.file_id ? `file:${encodeURIComponent(data.file_id)}` : `path:${encodeURIComponent(sourceSessionId)}:${encodeURIComponent(sessionFileKey(data))}`
    setState(current => openWorkspaceTab({ ...current, tabs: current.tabs.map(tab => tab.id === id ? { ...tab, file: { sessionId: sourceSessionId, data } } : tab) },
      { id, kind: 'file', title: data.filename, file: { sessionId: sourceSessionId, data } }))
  }
  const promote = (target: WorkspaceTab, swap: boolean) => {
    if (!target.sessionId || target.sessionId === sessionId || runs[target.id] === 'running') return
    setState(current => {
      const next = removeWorkspaceTabs(current, tab => tab.id === target.id)
      const updated = swap && sessionId && sessionId !== 'new' ? openWorkspaceTab(next, chatTab({ id: sessionId, title: session?.title || '主会话' })) : next
      return ensureWorkspaceTabs(updated, nextLauncher)
    })
    navigate(`/w/${encodeURIComponent(workspaceId)}/chat/${encodeURIComponent(target.sessionId)}`)
  }
  const create = async (launcherId: string) => {
    if (creatingRef.current) return
    creatingRef.current = true
    setCreating(true)
    try {
      const created = await createSession({ title: '侧边对话', session_kind: 'side', parent_session_id: session?.parent_session_id ?? (sessionId && sessionId !== 'new' ? sessionId : null), project_id: projectId })
      cacheCreatedSession(client, workspaceId, created)
      openFromLauncher(launcherId, chatTab(created))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '创建侧边会话失败')
    } finally {
      creatingRef.current = false
      setCreating(false)
    }
  }
  const scrollStrip = (direction: -1 | 1) => {
    const el = strip.current
    if (!el) return
    const delta = Math.max(160, Math.round(el.clientWidth * 0.6)) * direction
    el.scrollBy?.({ left: delta, behavior: 'smooth' })
  }

  const mountedChats = active?.kind === 'chat' && !resident.some(item => item.id === active.id) ? [...resident, active] : resident

  return <div className="chat-graph-rail workspace-tabs">
    <div className="chat-graph-rail__switch workspace-tabs__bar">
      <Button className="workspace-tabs__back" size="icon-xs" variant="ghost" aria-label="返回主区" onClick={onBack}><ArrowLeft size={16} /></Button>
      {overflow.left && (
        <Button className="workspace-tabs__scroll-btn" size="icon-xs" variant="ghost" aria-label="向左滚动标签" onClick={() => scrollStrip(-1)}>
          <ChevronLeft size={15} />
        </Button>
      )}
      <LayoutGroup id={domId}>
      <div
        className="workspace-tabs__strip"
        role="tablist"
        aria-label="右侧工作区"
        ref={strip}
        onScroll={updateOverflow}
        onWheel={event => {
          const el = strip.current
          if (!el || el.scrollWidth <= el.clientWidth) return
          if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
            el.scrollLeft += event.deltaY
          }
        }}
      >
        {visible.map((tab, index) => {
          const Icon = toolIcons[tab.kind]
          const title = tab.alias || tab.title
          const isActive = tab.id === activeId
          const target: ContextTarget = { kind: 'workspace-tab', id: tab.id, title, actions: () => [
            ...(tab.kind === 'launcher' ? [] : [
              { id: 'pin', label: tab.pinned ? '取消固定' : '固定标签', run: () => setState(current => ({ ...current, tabs: current.tabs.map(item => item.id === tab.id ? { ...item, pinned: !item.pinned } : item) })) },
              { id: 'rename', label: '重命名标签', run: () => setRename({ id: tab.id, text: title }) },
            ]),
            ...(tab.sessionId ? [
              { id: 'promote', label: '移至主区', disabled: runs[tab.id] === 'running', run: () => promote(tab, false) },
              { id: 'swap', label: '交换主副会话', disabled: !sessionId || sessionId === 'new' || runs[tab.id] === 'running', run: () => promote(tab, true) },
            ] : []),
            { id: 'close-others', label: '关闭其他标签', disabled: !visible.some(item => item.id !== tab.id && !item.pinned), run: () => { setState(current => ensureWorkspaceTabs({ ...removeWorkspaceTabs(current, item => item.id !== tab.id && !item.pinned), activeId: tab.id }, nextLauncher)); if (selection && !selections[tab.id]) onCloseSelection?.() } },
            { id: 'close', label: '关闭标签', disabled: tab.pinned, run: () => close(tab.id) },
          ] }
          return <motion.div
            key={tab.id}
            layout={reducedMotion ? false : 'position'}
            initial={reducedMotion ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={reducedMotion ? { duration: 0 } : { layout: MOTION_SPRING_TAB, opacity: { duration: MOTION_DURATION_MS.fast / 1000, ease: MOTION_EASE.enter } }}
            className="workspace-tabs__item"
            data-active={isActive}
            data-drop={tab.id === dragOver}
          >
            <div {...contextMenu.bind(target)} className="workspace-tabs__item-surface" draggable={!rename} onDragStart={event => { dragged.current = tab.id; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', title) }} onDragEnd={() => { dragged.current = undefined; setDragOver(undefined) }} onDragOver={event => { if (dragged.current) { event.preventDefault(); setDragOver(tab.id) } }} onDrop={event => { if (!dragged.current) return; event.preventDefault(); const from = dragged.current; setState(current => moveWorkspaceTab(current, from, tab.id)); setDragOver(undefined) }}>
            {rename?.id === tab.id ? <form onSubmit={event => { event.preventDefault(); const alias = rename.text.trim(); setState(current => ({ ...current, tabs: current.tabs.map(item => item.id === tab.id ? { ...item, alias: alias || undefined } : item) })); setRename(undefined) }}><Input autoFocus aria-label="标签名称" maxLength={80} value={rename.text} onChange={event => setRename({ id: tab.id, text: event.target.value })} onBlur={() => setRename(undefined)} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setRename(undefined) } }} /></form> : <button type="button" role="tab" id={`${domId}-tab-${tab.id}`} aria-controls={`${domId}-panel-${tab.id}`} aria-selected={isActive} tabIndex={isActive ? 0 : -1} title={title} onClick={() => activate(tab.id)} onKeyDown={event => {
              if (event.key === 'Delete' && !tab.pinned) { event.preventDefault(); close(tab.id); return }
              const next = event.key === 'ArrowRight' ? (index + 1) % visible.length : event.key === 'ArrowLeft' ? (index + visible.length - 1) % visible.length : event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1 : -1
              if (next === -1) return
              event.preventDefault(); activate(visible[next].id); document.getElementById(`${domId}-tab-${visible[next].id}`)?.focus()
            }}>
              {runs[tab.id] === 'running' ? <LoaderCircle size={14} className={railVisible ? 'animate-spin' : undefined} aria-label="正在生成" /> : runs[tab.id] === 'done' ? <Check size={14} aria-label="后台已结束" /> : <Icon size={14} />}
              <span>{title}</span>
            </button>}
            <button {...contextMenu.trigger(target)} type="button" className="workspace-tabs__menu" aria-label={`${title}的操作`}><MoreHorizontal size={14} /></button>
            {tab.pinned ? <Pin size={12} className="workspace-tabs__pin" aria-label="已固定" /> : <button className="workspace-tabs__close" type="button" aria-label={`关闭 ${title}`} onClick={() => close(tab.id)}><X size={13} /></button>}
            </div>
            {isActive ? <motion.span layoutId={`workspace-tab-indicator-${domId}`} className="workspace-tabs__active-indicator" transition={reducedMotion ? { duration: 0 } : MOTION_SPRING_TAB} aria-hidden="true" /> : null}
          </motion.div>
        })}
      </div>
      </LayoutGroup>
      <div className="workspace-tabs__actions">
        {overflow.right && (
          <Button className="workspace-tabs__scroll-btn" size="icon-xs" variant="ghost" aria-label="向右滚动标签" onClick={() => scrollStrip(1)}>
            <ChevronRight size={15} />
          </Button>
        )}
        <div className="workspace-tabs__dropdown-wrap" ref={dropdownRef}>
          <Button
            className="workspace-tabs__all-btn"
            size="icon-xs"
            variant="ghost"
            aria-label="全部已打开标签"
            aria-expanded={allTabsOpen}
            title="全部已打开标签"
            onClick={() => setAllTabsOpen(open => !open)}
          >
            <ChevronDown size={15} />
          </Button>
          {allTabsOpen && (
            <div className="workspace-tabs__dropdown" role="menu" aria-label="已打开标签列表">
              {visible.map(tab => {
                const Icon = toolIcons[tab.kind]
                const title = tab.alias || tab.title
                const isSelected = tab.id === activeId
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="menuitem"
                    className="workspace-tabs__dropdown-item"
                    data-active={isSelected}
                    onClick={() => { activate(tab.id); setAllTabsOpen(false) }}
                  >
                    <Icon size={14} />
                    <span>{title}</span>
                    {isSelected && <Check size={13} />}
                  </button>
                )
              })}
            </div>
          )}
        </div>
        <Button className="workspace-tabs__add" aria-label="打开工作台标签" size="icon-xs" variant="ghost" title="新标签页" onClick={openLauncher}><Plus size={17} /></Button>
      </div>
    </div>
    {launcher && (
      <div className="chat-graph-rail__panel" role="tabpanel" id={`${domId}-panel-${launcher.id}`} aria-labelledby={`${domId}-tab-${launcher.id}`}>
        <NewTabPage
          workspaceId={workspaceId}
          launcherId={launcher.id}
          mainSessionId={sessionId}
          projectId={projectId}
          voiceEnabled={voiceEnabled}
          railVisible={railVisible}
          openTabs={visible}
          creatingChat={creating}
          onCreateChat={() => void create(launcher.id)}
          onSelectTab={tab => openFromLauncher(launcher.id, tab)}
        />
      </div>
    )}
    {active && active.kind !== 'chat' && active.kind !== 'launcher' && <div className="chat-graph-rail__panel" role="tabpanel" id={`${domId}-panel-${active.id}`} aria-labelledby={`${domId}-tab-${active.id}`} key={active.id}>{active.kind === 'file' ? (railVisible && active.file ? <Suspense fallback={<p role="status">正在打开文件…</p>}><SessionFilePreviewTab workspaceId={workspaceId} sessionId={active.file.sessionId} file={active.file.data} /></Suspense> : null) : active.kind === 'artifact' ? (railVisible && active.artifact ? <Suspense fallback={<p role="status">正在打开产物…</p>}><ArtifactPreview workspaceId={workspaceId} card={active.artifact} /></Suspense> : null) : renderTool(active.kind, openFile)}</div>}
    {mountedChats.map(saved => {
      const tab = state.tabs.find(item => item.id === saved.id) ?? saved
      const details = selections[tab.id]
      const shown = activeId === tab.id
      return <div key={tab.id} role="tabpanel" id={`${domId}-panel-${tab.id}`} aria-labelledby={`${domId}-tab-${tab.id}`} className="chat-graph-rail__panel" data-state={shown ? 'active' : 'inactive'} hidden={!shown} inert={!shown || undefined}>
        <Suspense fallback={<p role="status">正在打开会话…</p>}><SideConversationRail workspaceId={workspaceId} currentSessionId={details?.detail.parentSessionId ?? tab.sessionId} creationParentSessionId={details?.parent} focusSessionId={tab.sessionId} selectionDetail={details?.detail}
          workspaceTab={{ visible: shown && railVisible, mainSessionId: sessionId, title: tab.alias || tab.title, promote: tab.sessionId && runs[tab.id] !== 'running' ? () => promote(tab, false) : undefined,
            onTitle: (id, title) => setState(current => ({ ...current, tabs: current.tabs.filter(item => item.id === tab.id || item.sessionId !== id).map(item => item.id === tab.id && (item.title !== title || item.sessionId !== id) ? { ...item, sessionId: id, title } : item) })),
            onRunning: (running) => setRuns(current => ({ ...current, [tab.id]: running ? 'running' : shown && railVisible ? undefined : 'done' }) as typeof current),
            }} onCloseSelection={() => close(tab.id)} /></Suspense>
      </div>
    })}
  </div>
}
