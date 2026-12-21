import { tx as translateUi } from '@/lib/i18n'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getFile } from '@/api/files'
import { getSession } from '@/api/session-browser'
import { apiClient, ApiError } from '@/api/client'
import { preferenceScope, useUserPreference, type Preference } from '@/lib/user-preferences'
import { getArtifactCardPreview } from '@/api/artifacts'
import { WORKSPACE_ARTIFACT_PARAM, WORKSPACE_FILE_PARAM } from '@/components/resources/workspace-file-link'
import { ArrowLeft, BookOpenText, Box, Check, ChevronLeft, ChevronRight, Files, FileText, GitFork, LoaderCircle, MessageCircle, Pin, Plus, X } from 'lucide-react'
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
import { inheritSessionComposerPrefs } from '@/lib/session-composer-prefs'
import { ensureSelectionExplanationRecord, type SelectionExplanationOpenDetail } from './selection-explanation'
import { workspaceContextBridge } from './workspace-context-bridge'
import { nativeSessionFile, sessionFileKey } from '@/lib/session-files'
import { getNativeDirectory } from '@/api/desktop-files'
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
  WORKSPACE_SPLIT_SESSION_PARAM,
  serializeWorkbenchTabs,
  workspaceToolLabels,
  getWorkspaceToolLabel,
  toolTab,
  type SavedWorkbenchTab,
  type WorkspaceTabsState,
  type WorkspaceTab,
  type WorkspaceTool,
} from './workspace-tabs-state'
import { useI18n } from '@/lib/i18n'
import { MOTION_DURATION_MS, MOTION_EASE, MOTION_SPRING_TAB, usePrefersReducedMotion } from '@/lib/motion'
import './workspace-tabs.css'

const SideConversationRail = lazy(() => import('./right-rail-panels').then(module => ({ default: module.SideConversationRail })))
const SessionFilePreviewTab = lazy(() => import('./session-file-preview').then(module => ({ default: module.SessionFilePreviewTab })))
const ArtifactPreview = lazy(() => import('@/features/artifacts/card-preview').then(module => ({ default: module.ArtifactPreview })))
const toolIcons = {
  learning: GitFork,
  files: Files,
  notes: BookOpenText,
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
  openProjectFiles?: boolean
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
  const { userId } = preferenceScope(props.workspaceId)
  return <ContextMenuProvider><WorkspaceTabsContent key={`${props.workspaceId}:${userId ?? ''}`} {...props} /></ContextMenuProvider>
}

const WORKBENCH_TABS_PATH = '/user-preferences/workbench-tabs'

async function restoreWorkbenchTab(saved: SavedWorkbenchTab, headers: HeadersInit | undefined, signal: AbortSignal): Promise<WorkspaceTab | null> {
  let tab: WorkspaceTab | undefined
  if (saved.kind === 'chat' && saved.session_id) {
    tab = { ...chatTab(await getSession(saved.session_id, { headers, signal })), id: saved.id }
  } else if (saved.kind === 'artifact' && saved.resource_id) {
    const { preview_snapshot: _snapshot, ...artifact } = await apiClient.get<Awaited<ReturnType<typeof getArtifactCardPreview>>>(`/artifacts/cards/${encodeURIComponent(saved.resource_id)}/preview`, { headers, signal })
    tab = { id: saved.id, kind: 'artifact', title: artifact.title, artifact }
  } else if (saved.kind === 'file') {
    if (saved.resource_id) {
      const file = await getFile(saved.resource_id, { headers, signal })
      const data: SessionFile = { file_id: file.id, filename: file.original_name, mime_type: file.mime_type, size_bytes: file.size_bytes, path: null, origin: file.origin ?? 'other', source: file.source ?? null, relation: null, message_id: null, is_image: file.mime_type.startsWith('image/'), storage_status: file.storage_status, prompt_summary: null, created_at: file.created_at }
      tab = { id: saved.id, kind: 'file', title: data.filename, file: { sessionId: file.source_session_id ?? saved.session_id ?? '', data } }
    } else if (saved.session_id?.startsWith('project:') && saved.file_path) {
      const parent = saved.file_path.split('/').slice(0, -1).join('/')
      let offset: number | null = 0
      while (offset !== null) {
        const page = await getNativeDirectory(saved.session_id, parent, true, offset, { headers, signal })
        const entry = page.entries.find(item => item.kind === 'file' && item.path === saved.file_path)
        if (entry) {
          tab = { id: saved.id, kind: 'file', title: entry.name, file: { sessionId: saved.session_id, data: nativeSessionFile(entry) } }
          break
        }
        offset = page.next_offset
      }
    } else if (saved.session_id && saved.file_path) {
      const files = await apiClient.get<SessionFile[]>(`/sessions/${encodeURIComponent(saved.session_id)}/files`, { headers, signal });
      const data = files.find(file => file.path === saved.file_path)
      if (data) tab = { id: saved.id, kind: 'file', title: data.filename, file: { sessionId: saved.session_id, data } }
    }
  } else if (Object.hasOwn(workspaceToolLabels, saved.kind)) {
    tab = toolTab(saved.kind as WorkspaceTool)
  }
  return tab ? { ...tab, alias: saved.alias, pinned: saved.pinned } : null
}

function WorkspaceTabsContent({ workspaceId, sessionId, session, projectId, openProjectFiles, voiceEnabled, settingsReady, railVisible, onBack, selection, selectionParentId, onCloseSelection, renderTool }: Props) {
  const { tx } = useI18n()
  const contextMenu = useContextMenu()
  const serverTabs = useUserPreference<SavedWorkbenchTab[]>(WORKBENCH_TABS_PATH, workspaceId)
  const [state, setState] = useState(() => readWorkspaceTabs(workspaceId, serverTabs.scope.userId))
  const [sourcesLauncherId, setSourcesLauncherId] = useState<string>()
  const [hydratedRevision, setHydratedRevision] = useState<number>()
  const [savingTabs, setSavingTabs] = useState(false)
  const saveLock = useRef(false)
  const localCommit = useRef<number | undefined>(undefined)
  const restoredIds = useRef(new Set<string>())
  const tabSnapshot = serverTabs.data
  const tabsReady = !serverTabs.scope.enabled || (tabSnapshot != null && hydratedRevision === tabSnapshot.revision && !savingTabs)
  useEffect(() => {
    if (!tabSnapshot || tabSnapshot.revision === hydratedRevision) return
    if (tabSnapshot.revision === localCommit.current || tabSnapshot.revision === 0) {
      setHydratedRevision(tabSnapshot.revision)
      return
    }
    const controller = new AbortController()
    void Promise.allSettled(tabSnapshot.value.map(tab => restoreWorkbenchTab(tab, serverTabs.scope.headers, controller.signal))).then(results => {
      if (controller.signal.aborted) return
      const restored = results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : [])
      const previousIds = restoredIds.current
      const savedIds = new Set(tabSnapshot.value.map(tab => tab.id))
      restoredIds.current = savedIds
      setState(current => ensureWorkspaceTabs({ ...current, tabs: [
        ...restored,
        ...current.tabs.filter(tab => !savedIds.has(tab.id) && !previousIds.has(tab.id) && (tab.id !== 'learning' || tabSnapshot.revision === 0)),
      ] }))
      setHydratedRevision(tabSnapshot.revision)
    })
    return () => controller.abort()
  }, [tabSnapshot, hydratedRevision, serverTabs.scope.userId])

  function changeSavedTabs(transform: (current: WorkspaceTabsState) => WorkspaceTabsState) {
    if (!serverTabs.scope.enabled) { setState(transform); return }
    if (!tabsReady || saveLock.current || !tabSnapshot) return
    const next = transform(state)
    const tabs = serializeWorkbenchTabs(next.tabs)
    const previous = new Map(tabSnapshot.value.map(tab => [tab.id, tab]))
    // Missing or temporarily inaccessible resources are not silently dropped by another tab's edit.
    const renderedIds = new Set(state.tabs.map(tab => tab.id))
    tabs.push(...[...previous.values()].filter(tab => !renderedIds.has(tab.id)))
    saveLock.current = true
    setSavingTabs(true)
    void apiClient.put<Preference<SavedWorkbenchTab[]>>(WORKBENCH_TABS_PATH, {
      tabs, expected_revision: tabSnapshot.revision,
    }, { headers: serverTabs.scope.headers }).then(saved => {
      localCommit.current = saved.revision
      restoredIds.current = new Set(saved.value.map(tab => tab.id))
      serverTabs.accept(saved)
      setState(transform)
    }).catch(error => {
      if (error instanceof ApiError && error.status === 409) void serverTabs.refetch()
      toast.error(error instanceof ApiError && error.status === 409 ? translateUi("另一设备已更新工作台标签，请重试。", "Another device updated workspace tabs. Please retry.") : translateUi("标签设置保存失败，请重试。", "Failed to save tab settings. Please retry."))
    }).finally(() => {
      saveLock.current = false
      setSavingTabs(false)
    })
  }
  useEffect(() => {
    const syncNativeFile = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId: string; scope: string; path: string; newName?: string }>).detail
      if (detail.workspaceId !== workspaceId) return
      const {scope, path, newName} = detail
      const matches = (tab: WorkspaceTab) => tab.file?.sessionId === scope && tab.file.data.source === 'desktop_project' && tab.file.data.path === path
      const update = (current: WorkspaceTabsState) => {
        if (!newName) return ensureWorkspaceTabs(removeWorkspaceTabs(current, matches))
        const nextPath = path.slice(0, path.lastIndexOf('/') + 1) + newName
        const tabs = current.tabs.map(tab => {
          if (!tab.file || !matches(tab)) return tab
          const data = {...tab.file.data, path: nextPath, filename: newName}
          const id = `path:${encodeURIComponent(scope)}:${encodeURIComponent(sessionFileKey(data))}`
          return {...tab, id, title: newName, file: {sessionId: scope, data}}
        })
        return ensureWorkspaceTabs({...current, tabs})
      }
      if (!state.tabs.some(matches)) return
      setState(update)
      if (tabsReady && tabSnapshot?.value.some(saved => state.tabs.some(tab => matches(tab) && tab.id === saved.id))) {
        changeSavedTabs(update)
      }
    }
    window.addEventListener('learngraph:native-file-changed', syncNativeFile)
    return () => window.removeEventListener('learngraph:native-file-changed', syncNativeFile)
  })

  const [resident, setResident] = useState<WorkspaceTab[]>([])
  const [selections, setSelections] = useState<Record<string, { detail: SelectionExplanationOpenDetail; parent?: string }>>({})
  const [runs, setRuns] = useState<Record<string, 'running' | 'done'>>({})
  const launcherSequence = useRef(1)
  const [creating, setCreating] = useState(false)
  const [rename, setRename] = useState<{ id: string; text: string }>()
  const [dragOver, setDragOver] = useState<string>()
  const [overflow, setOverflow] = useState({ left: false, right: false })
  const creatingRef = useRef(false)
  const dragged = useRef<string | undefined>(undefined)
  const strip = useRef<HTMLDivElement>(null)
  const navigate = useNavigate()
  const location = useLocation()
  const requestedSplit = new URLSearchParams(location.search).get(WORKSPACE_SPLIT_SESSION_PARAM) || ''
  const openedSplit = useRef('')
  const splitRequest = useQuery({ queryKey: ['workspaces', workspaceId, 'workbench-split', requestedSplit], enabled: !!requestedSplit && requestedSplit !== sessionId, retry: false, staleTime: 30_000, queryFn: ({ signal }) => getSession(requestedSplit, { signal }) })
  useEffect(() => {
    if (!requestedSplit || (!splitRequest.data && !splitRequest.isError && requestedSplit !== sessionId)) return
    const request = `${location.key}:${requestedSplit}`
    if (openedSplit.current === request) return
    openedSplit.current = request
    if (splitRequest.data && requestedSplit !== sessionId) setState(current => openWorkspaceTab(current, chatTab(splitRequest.data)))
    else if (splitRequest.isError) toast.error(translateUi("无法打开这个会话", "Unable to open this conversation"))
    const params = new URLSearchParams(location.search)
    params.delete(WORKSPACE_SPLIT_SESSION_PARAM)
    navigate({ pathname: location.pathname, search: params.toString(), hash: location.hash }, { replace: true, state: location.state })
  }, [location, navigate, requestedSplit, sessionId, splitRequest.data, splitRequest.isError])
  const requestedFile = new URLSearchParams(location.search).get(WORKSPACE_FILE_PARAM) || ''
  const storedFile = useQuery({ queryKey: ['workspaces', workspaceId, 'workbench-file', requestedFile], enabled: !!requestedFile, retry: false, staleTime: 30_000, queryFn: ({ signal }) => getFile(requestedFile, { signal }) })
  const requestedArtifact = new URLSearchParams(location.search).get(WORKSPACE_ARTIFACT_PARAM) || ''
  const artifactRequest = useQuery({ queryKey: ['workspaces', workspaceId, 'workbench-artifact', requestedArtifact], enabled: !!requestedArtifact, retry: false, gcTime: 0, queryFn: () => getArtifactCardPreview(requestedArtifact) })
  const openedArtifact = useRef('')

  useEffect(() => {
    if (openProjectFiles && !requestedFile && !requestedArtifact && !requestedSplit) {
      setState(current => openWorkspaceTab(current, toolTab('files')))
    }
  }, [location.key, openProjectFiles, requestedFile, requestedArtifact, requestedSplit])

  const nextLauncher = useCallback(() => launcherTab(`launcher:${++launcherSequence.current}`), [])

  useEffect(() => {
    const request = `${location.key}:${requestedArtifact}`
    if (!requestedArtifact || openedArtifact.current === request || (!artifactRequest.data && !artifactRequest.isError)) return
    openedArtifact.current = request
    if (!artifactRequest.data) { toast.error(translateUi("产物不存在、已删除或无权访问。", "This artifact does not exist, was deleted or is inaccessible.")); return }
    const { preview_snapshot: _snapshot, ...artifact } = artifactRequest.data
    setState(current => openWorkspaceTab(current, { id: `artifact:${encodeURIComponent(artifact.card_id)}`, kind: 'artifact', title: artifact.title, artifact }))
  }, [location.key, requestedArtifact, artifactRequest.data, artifactRequest.isError])

  const openedRequest = useRef('')
  useEffect(() => {
    const request = `${location.key}:${requestedFile}`
    if (!requestedFile || openedRequest.current === request || (!storedFile.data && !storedFile.isError)) return
    openedRequest.current = request
    if (storedFile.isError) { toast.error(translateUi("文件不存在、已删除或无权访问。", "This file does not exist, was deleted or is inaccessible.")); return }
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
    const userId = serverTabs.scope.userId
    const tabs = state.tabs.filter(tab => tab.kind !== 'launcher' && tab.kind !== 'file' && tab.kind !== 'artifact' && (tab.kind !== 'chat' || tab.sessionId))
      .map(tab => userId ? { id: tab.id, kind: tab.kind, title: tab.title, sessionId: tab.sessionId } : tab)
    try { localStorage.setItem(workspaceTabsKey(workspaceId, userId), JSON.stringify({ tabs, activeId: state.activeId })) } catch { /* storage is optional */ }
  }, [state, workspaceId, serverTabs.scope.userId])

  useEffect(() => {
    setState(current => ensureWorkspaceTabs(
      removeWorkspaceTabs(current, tab => Boolean(tab.sessionId && tab.sessionId === sessionId) || (settingsReady && !voiceEnabled && tab.kind === 'voice')),
      nextLauncher,
    ))
  }, [sessionId, settingsReady, voiceEnabled, nextLauncher])

  useEffect(() => {
    if (!selection) return
    const record = ensureSelectionExplanationRecord(selection, selection.parentSessionId)
    const tab: WorkspaceTab = { id: `chat:selection:${record.id}`, kind: 'chat', title: translateUi("划词解释 · {v0}", "Text explanation · {v0}", { v0: String(record.selectedText.replace(/\s+/gu, ' ').slice(0, 24)) }), sessionId: record.explanationSessionId }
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

  // Publish L1 open tabs & active resource into WorkspaceContextBridge.
  useEffect(() => {
    const openResources = state.tabs
      .filter(tab => tab.kind !== 'launcher')
      .map(tab => ({
        kind: tab.kind,
        id: tab.kind === 'file' ? tab.file?.data.file_id ?? tab.id : tab.artifact?.card_id ?? tab.sessionId ?? tab.id,
        title: tab.alias || tab.title,
      }))
    const activeResource = active && active.kind !== 'launcher'
      ? {
          kind: active.kind,
          id: active.kind === 'file' ? active.file?.data.file_id ?? active.id : active.artifact?.card_id ?? active.sessionId ?? active.id,
          title: active.alias || active.title,
          location: {},
        }
      : null
    workspaceContextBridge.setOpenResources(active?.kind ?? '', openResources, activeResource)
  }, [state.tabs, active])

  // Subscribe to reverse navigation requests (citations, node resources, agent resource_open).
  useEffect(() => {
    return workspaceContextBridge.subscribeNavigateResource(req => {
      const id = `file:${encodeURIComponent(req.fileId)}`
      const existing = state.tabs.find(tab => tab.id === id)
      if (existing) {
        setState(current => ({ ...current, activeId: existing.id }))
        return
      }
      void getFile(req.fileId)
        .then(file => {
          const data: SessionFile = {
            file_id: file.id,
            filename: req.filename || file.original_name,
            mime_type: req.mimeType || file.mime_type,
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
          setState(current =>
            openWorkspaceTab(current, {
              id,
              kind: 'file',
              title: data.filename,
              file: { sessionId: req.sessionId ?? sessionId ?? '', data },
            }),
          )
        })
        .catch(() => {
          toast.error(translateUi("无法打开目标学习材料", "Unable to open learning source"))
        })
    })
  }, [state.tabs, sessionId])

  // Subscribe to graph-node focus requests from the file reader footer.
  useEffect(() => {
    return workspaceContextBridge.subscribeFocusGraphNode(({ graphId, nodeId }) => {
      setState(current => openWorkspaceTab(current, toolTab('learning')))
      window.dispatchEvent(new CustomEvent('learngraph:focus-graph-node', { detail: { graphId, nodeId } }))
    })
  }, [])

  const activate = (id: string) => {
    setState(current => ({ ...current, activeId: id }))
    setRuns(current => current[id] === 'done' ? { ...current, [id]: undefined } as typeof current : current)
  }
  const close = (id: string) => {
    const remove = (current: WorkspaceTabsState) => ensureWorkspaceTabs(removeWorkspaceTabs(current, tab => tab.id === id && !tab.pinned), nextLauncher)
    if (tabSnapshot?.value.some(tab => tab.id === id)) changeSavedTabs(remove)
    else setState(remove)
    if (selections[id]) onCloseSelection?.()
  }
  const openLauncher = () => {
    const tab = nextLauncher()
    setState(current => openWorkspaceTab(current, tab))
  }
  const openSources = () => {
    const tab = state.tabs.find(tab => tab.kind === 'launcher') ?? nextLauncher()
    setSourcesLauncherId(tab.id)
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
  const create = async (launcherId: string, teachBack = false) => {
    if (creatingRef.current) return
    creatingRef.current = true
    setCreating(true)
    try {
      const sourceId = sessionId && sessionId !== 'new' ? sessionId : undefined
      const created = await createSession({
        title: teachBack ? tx('换我来讲', 'Teach back') : sourceId ? tx('侧边追问', 'Side follow-up') : tx('侧边对话', 'New side chat'),
        session_kind: 'side', parent_session_id: session?.parent_session_id ?? sourceId, project_id: projectId,
        reference_session_id: sourceId, ...(teachBack ? {teach_back: true, resume_teach_back: !!sourceId} : {}),
      })
      const practice = created.context_capsule?.teach_back as {revision?: number} | undefined
      if (teachBack && sourceId && !practice?.revision) inheritSessionComposerPrefs(sourceId, created.id)
      cacheCreatedSession(client, workspaceId, created)
      openFromLauncher(launcherId, chatTab(created))
    } catch (error) {
      toast.error(error instanceof Error ? error : translateUi("创建侧边会话失败", "Failed to create side conversation"))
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
      <Button className="workspace-tabs__back" size="icon-xs" variant="ghost" aria-label={translateUi("返回主区", "Return to main view")} onClick={onBack}><ArrowLeft size={16} /></Button>
      {overflow.left && (
        <Button className="workspace-tabs__scroll-btn" size="icon-xs" variant="ghost" aria-label={translateUi("向左滚动标签", "Scroll tabs left")} onClick={() => scrollStrip(-1)}>
          <ChevronLeft size={15} />
        </Button>
      )}
      <LayoutGroup id={domId}>
      <div
        className="workspace-tabs__strip"
        role="tablist"
        aria-label={translateUi("右侧工作区", "Right workspace")}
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
          const defaultTitle =
            tab.kind === 'launcher'
              ? tx('新标签页', 'New tab')
              : Object.hasOwn(workspaceToolLabels, tab.kind)
                ? getWorkspaceToolLabel(tab.kind as WorkspaceTool)
                : tab.title
          const title = tab.alias || defaultTitle
          const isActive = tab.id === activeId
          const target: ContextTarget = { kind: 'workspace-tab', id: tab.id, title, actions: () => [
            ...(tab.kind === 'launcher' ? [] : [
              { id: 'pin', label: tab.pinned ? translateUi("取消固定", "Unpin") : translateUi("固定标签", "Pin tab"), disabled: !tabsReady, run: () => changeSavedTabs(current => ({ ...current, tabs: current.tabs.map(item => item.id === tab.id ? { ...item, pinned: !item.pinned } : item) })) },
              { id: 'rename', label: translateUi("重命名标签", "Rename tab"), disabled: !tabsReady, run: () => setRename({ id: tab.id, text: title }) },
            ]),
            ...(tab.sessionId ? [
              { id: 'promote', label: translateUi("移至主区", "Move to main view"), disabled: runs[tab.id] === 'running', run: () => promote(tab, false) },
              { id: 'swap', label: translateUi("交换主副会话", "Swap main and side conversations"), disabled: !sessionId || sessionId === 'new' || runs[tab.id] === 'running', run: () => promote(tab, true) },
            ] : []),
            { id: 'close-others', label: translateUi("关闭其他标签", "Close other tabs"), disabled: !visible.some(item => item.id !== tab.id && !item.pinned), run: () => { setState(current => ensureWorkspaceTabs({ ...removeWorkspaceTabs(current, item => item.id !== tab.id && !item.pinned), activeId: tab.id }, nextLauncher)); if (selection && !selections[tab.id]) onCloseSelection?.() } },
            { id: 'close', label: translateUi("关闭标签", "Close tab"), disabled: tab.pinned, run: () => close(tab.id) },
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
            <div {...contextMenu.bind(target)} className="workspace-tabs__item-surface" draggable={!rename && tabsReady} onDragStart={event => { dragged.current = tab.id; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', title) }} onDragEnd={() => { dragged.current = undefined; setDragOver(undefined) }} onDragOver={event => { if (dragged.current) { event.preventDefault(); setDragOver(tab.id) } }} onDrop={event => { if (!dragged.current) return; event.preventDefault(); const from = dragged.current; changeSavedTabs(current => moveWorkspaceTab(current, from, tab.id)); setDragOver(undefined) }}>
            {rename?.id === tab.id ? <form onSubmit={event => { event.preventDefault(); const alias = rename.text.trim(); changeSavedTabs(current => ({ ...current, tabs: current.tabs.map(item => item.id === tab.id ? { ...item, alias: alias || undefined } : item) })); setRename(undefined) }}><Input autoFocus aria-label={translateUi("标签名称", "Tab name")} maxLength={80} value={rename.text} onChange={event => setRename({ id: tab.id, text: event.target.value })} onBlur={() => setRename(undefined)} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setRename(undefined) } }} /></form> : <button type="button" role="tab" id={`${domId}-tab-${tab.id}`} aria-controls={`${domId}-panel-${tab.id}`} aria-selected={isActive} tabIndex={isActive ? 0 : -1} title={title} onClick={() => activate(tab.id)} onKeyDown={event => {
              if (event.key === 'Delete' && !tab.pinned) { event.preventDefault(); close(tab.id); return }
              const next = event.key === 'ArrowRight' ? (index + 1) % visible.length : event.key === 'ArrowLeft' ? (index + visible.length - 1) % visible.length : event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1 : -1
              if (next === -1) return
              event.preventDefault(); activate(visible[next].id); document.getElementById(`${domId}-tab-${visible[next].id}`)?.focus()
            }}>
              {runs[tab.id] === 'running' ? <LoaderCircle size={14} className={railVisible ? 'animate-spin' : undefined} aria-label={translateUi("正在生成", "Generating")} /> : runs[tab.id] === 'done' ? <Check size={14} aria-label={translateUi("后台已结束", "Background task finished")} /> : <Icon size={14} />}
              <span>{title}</span>
            </button>}
            {tab.pinned ? <Pin size={12} className="workspace-tabs__pin" aria-label="已固定" /> : <button className="workspace-tabs__close" type="button" aria-label={`关闭 ${title}`} onClick={() => close(tab.id)}><X size={13} /></button>}
            </div>
            {isActive ? <motion.span layoutId={`workspace-tab-indicator-${domId}`} className="workspace-tabs__active-indicator" transition={reducedMotion ? { duration: 0 } : MOTION_SPRING_TAB} aria-hidden="true" /> : null}
          </motion.div>
        })}
      </div>
      </LayoutGroup>
      <div className="workspace-tabs__actions">
        {overflow.right && (
          <Button className="workspace-tabs__scroll-btn" size="icon-xs" variant="ghost" aria-label={translateUi("向右滚动标签", "Scroll tabs right")} onClick={() => scrollStrip(1)}>
            <ChevronRight size={15} />
          </Button>
        )}
        <Button className="workspace-tabs__add" aria-label={translateUi("打开工作台标签", "Open workspace tab")} size="icon-xs" variant="ghost" title={translateUi("新标签页", "New tab")} onClick={openLauncher}><Plus size={17} /></Button>
      </div>
    </div>
    {launcher && (
      <div className="chat-graph-rail__panel" role="tabpanel" id={`${domId}-panel-${launcher.id}`} aria-labelledby={`${domId}-tab-${launcher.id}`}>
        <NewTabPage
          workspaceId={workspaceId}
          launcherId={launcher.id}
          initialView={launcher.id === sourcesLauncherId ? 'file' : 'home'}
          mainSessionId={sessionId}
          projectId={projectId}
          voiceEnabled={voiceEnabled}
          railVisible={railVisible}
          openTabs={visible}
          creatingChat={creating}
          onCreateChat={() => void create(launcher.id)}
          onTeachBack={() => void create(launcher.id, true)}
          onSelectTab={tab => openFromLauncher(launcher.id, tab)}
        />
      </div>
    )}
    {active && active.kind !== 'chat' && active.kind !== 'launcher' && <div className="chat-graph-rail__panel" role="tabpanel" id={`${domId}-panel-${active.id}`} aria-labelledby={`${domId}-tab-${active.id}`} key={active.id}>{active.kind === 'file' ? (railVisible && active.file ? <Suspense fallback={<p role="status">{translateUi("正在打开文件…", "Opening file…")}</p>}><SessionFilePreviewTab workspaceId={workspaceId} sessionId={active.file.sessionId} file={active.file.data} resourceId={active.file.data.file_id ?? active.id} onOpenSources={openSources} /></Suspense> : null) : active.kind === 'artifact' ? (railVisible && active.artifact ? <Suspense fallback={<p role="status">{translateUi("正在打开产物…", "Opening artifact…")}</p>}><ArtifactPreview workspaceId={workspaceId} card={active.artifact} /></Suspense> : null) : renderTool(active.kind, openFile)}</div>}
    {mountedChats.map(saved => {
      const tab = state.tabs.find(item => item.id === saved.id) ?? saved
      const details = selections[tab.id]
      const shown = activeId === tab.id
      return <div key={tab.id} role="tabpanel" id={`${domId}-panel-${tab.id}`} aria-labelledby={`${domId}-tab-${tab.id}`} className="chat-graph-rail__panel" data-state={shown ? 'active' : 'inactive'} hidden={!shown} inert={!shown || undefined}>
        <Suspense fallback={<p role="status">{translateUi("正在打开会话…", "Opening conversation…")}</p>}><SideConversationRail workspaceId={workspaceId} currentSessionId={details?.detail.parentSessionId ?? tab.sessionId} creationParentSessionId={details?.parent} focusSessionId={tab.sessionId} selectionDetail={details?.detail}
          workspaceTab={{ visible: shown && railVisible, mainSessionId: sessionId, title: tab.alias || tab.title, promote: tab.sessionId && runs[tab.id] !== 'running' ? () => promote(tab, false) : undefined,
            onTitle: (id, title) => setState(current => ({ ...current, tabs: current.tabs.filter(item => item.id === tab.id || item.sessionId !== id).map(item => item.id === tab.id && (item.title !== title || item.sessionId !== id) ? { ...item, sessionId: id, title } : item) })),
            onRunning: (running) => setRuns(current => ({ ...current, [tab.id]: running ? 'running' : shown && railVisible ? undefined : 'done' }) as typeof current),
            }} onCloseSelection={() => close(tab.id)} /></Suspense>
      </div>
    })}
  </div>
}
