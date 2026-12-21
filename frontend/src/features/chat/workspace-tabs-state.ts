import { tx as translateUi } from '@/lib/i18n'
import type { SessionFile } from '@/types/files'
import type { ArtifactCard } from '@/types/artifacts'
import { tx } from '@/lib/i18n'

export const workspaceToolLabels = {
  get learning() { return translateUi("图谱", "Graph") }, get files() { return translateUi("会话文件", "Chat files") }, get notes() { return translateUi("学习笔记", "Notes") }, get capability() { return translateUi("能力成长", "Learning growth") }, get voice() { return translateUi("语音延迟", "Voice latency") },
} as const
export type WorkspaceTool = keyof typeof workspaceToolLabels

const workspaceToolLabelsEn: Record<WorkspaceTool, string> = {
  learning: 'Graph', files: 'Session files', notes: 'Notes', capability: 'Capabilities', voice: 'Voice latency',
}

export function getWorkspaceToolLabel(kind: WorkspaceTool): string {
  return tx(workspaceToolLabels[kind], workspaceToolLabelsEn[kind])
}
export const WORKSPACE_SPLIT_SESSION_PARAM = 'splitSession'
export type WorkspaceTab = {
  id: string
  kind: WorkspaceTool | 'chat' | 'file' | 'artifact' | 'launcher'
  artifact?: ArtifactCard
  file?: { sessionId: string; data: SessionFile }
  title: string
  sessionId?: string
  pinned?: boolean
  alias?: string
}
export type WorkspaceTabsState = { tabs: WorkspaceTab[]; activeId: string }
export type SavedWorkbenchTab = {
  id: string
  kind: Exclude<WorkspaceTab['kind'], 'launcher'>
  resource_id?: string
  session_id?: string
  file_path?: string
  alias?: string
  pinned?: boolean
}

export function serializeWorkbenchTabs(tabs: WorkspaceTab[]): SavedWorkbenchTab[] {
  return tabs.flatMap(tab => {
    if (tab.kind === 'launcher' || (tab.kind === 'chat' && !tab.sessionId)) return []
    const resourceId = tab.file?.data.file_id ?? tab.artifact?.card_id
    const filePath = tab.kind === 'file' && !resourceId ? tab.file?.data.path : undefined
    if (tab.kind === 'file' && !resourceId && (!filePath || !tab.file?.sessionId)) return []
    if (tab.kind === 'artifact' && !resourceId) return []
    return [{ id: tab.id, kind: tab.kind, resource_id: resourceId ?? undefined,
      file_path: filePath ?? undefined, session_id: (tab.sessionId ?? tab.file?.sessionId) || undefined,
      alias: tab.alias, pinned: tab.pinned ?? false }]
  })
}
export type RecentResourceKind = 'chat' | 'graph' | 'file' | 'artifact'
export type RecentResource = {
  key: string
  kind: RecentResourceKind
  id: string
  title: string
  openedAt: number
  sessionId?: string
}

export const toolTab = (kind: WorkspaceTool): WorkspaceTab => ({ id: kind, kind, title: getWorkspaceToolLabel(kind) })
export const chatTab = (session: { id: string; title: string }): WorkspaceTab => ({ id: `chat:${session.id}`, kind: 'chat', title: session.title || tx('新会话', 'New chat'), sessionId: session.id })
export const launcherTab = (id = 'launcher:1'): WorkspaceTab => ({ id, kind: 'launcher', title: tx('新标签页', 'New tab') })
export const workspaceTabsKey = (workspaceId: string, userId?: string) => userId
  ? `learngraph:workspace-tabs:v2:${workspaceId}:${userId}`
  : `learngraph:workspace-tabs:v1:${workspaceId}`
export const recentResourcesKey = (workspaceId: string) => `learngraph:recent-resources:v1:${workspaceId}`

export function readRecentResources(workspaceId: string): RecentResource[] {
  try {
    const raw = JSON.parse(localStorage.getItem(recentResourcesKey(workspaceId)) ?? '[]')
    if (!Array.isArray(raw)) return []
    return raw.filter((item): item is RecentResource =>
      Boolean(item && typeof item.key === 'string' && typeof item.kind === 'string' && typeof item.id === 'string' && typeof item.title === 'string' && typeof item.openedAt === 'number'),
    )
  } catch { return [] }
}

export function recordRecentResource(workspaceId: string, item: Omit<RecentResource, 'openedAt'> & { openedAt?: number }): RecentResource[] {
  const entry: RecentResource = { ...item, openedAt: item.openedAt ?? Date.now() }
  const current = readRecentResources(workspaceId).filter(existing => existing.key !== entry.key)
  const next = [entry, ...current].slice(0, 20)
  try { localStorage.setItem(recentResourcesKey(workspaceId), JSON.stringify(next)) } catch { /* storage is optional */ }
  return next
}

export function readWorkspaceTabs(workspaceId: string, userId?: string): WorkspaceTabsState {
  const fallback = { tabs: [toolTab('learning')], activeId: 'learning' }
  try {
    const saved = JSON.parse(localStorage.getItem(workspaceTabsKey(workspaceId, userId)) ?? 'null')
    if (!Array.isArray(saved?.tabs)) return fallback
    const tabs: WorkspaceTab[] = []
    const keys = new Set<string>()
    const sessions = new Set<string>()
    for (const tab of saved.tabs) {
      if (!tab || typeof tab.id !== 'string' || typeof tab.title !== 'string' || keys.has(tab.id)) continue
      if (tab.kind === 'chat') {
        if (!tab.id.startsWith('chat:') || typeof tab.sessionId !== 'string' || !tab.sessionId || sessions.has(tab.sessionId)) continue
        sessions.add(tab.sessionId)
      } else if (tab.id !== tab.kind || !Object.hasOwn(workspaceToolLabels, tab.kind)) continue
      keys.add(tab.id)
      const title = tab.kind === 'learning' && tab.title === '当前学习' ? workspaceToolLabels.learning : tab.title
      tabs.push({ id: tab.id, kind: tab.kind, title, sessionId: tab.kind === 'chat' ? tab.sessionId : undefined, alias: typeof tab.alias === 'string' ? tab.alias : undefined, pinned: tab.pinned === true ? true : undefined })
    }
    if (tabs.length === 0) {
      const blank = launcherTab()
      return { tabs: [blank], activeId: blank.id }
    }
    return { tabs, activeId: tabs.find(tab => tab.id === saved.activeId)?.id ?? tabs[0].id }
  } catch { return fallback }
}

export function ensureWorkspaceTabs(state: WorkspaceTabsState, createLauncher: () => WorkspaceTab = launcherTab): WorkspaceTabsState {
  if (state.tabs.length === 0) {
    const blank = createLauncher()
    return { tabs: [blank], activeId: blank.id }
  }
  if (!state.tabs.some(tab => tab.id === state.activeId)) {
    return { ...state, activeId: state.tabs[0].id }
  }
  return state
}

export function openWorkspaceTab(state: WorkspaceTabsState, tab: WorkspaceTab): WorkspaceTabsState {
  const found = state.tabs.find(item => item.id === tab.id || (tab.sessionId && item.sessionId === tab.sessionId))
  return found ? { ...state, activeId: found.id } : { tabs: [...state.tabs, tab], activeId: tab.id }
}

export function replaceWorkspaceLauncher(state: WorkspaceTabsState, launcherId: string, tab: WorkspaceTab): WorkspaceTabsState {
  if (!state.tabs.some(item => item.id === launcherId && item.kind === 'launcher')) return state
  const found = state.tabs.find(item => item.id === tab.id || (tab.sessionId && item.sessionId === tab.sessionId))
  const tabs = found ? state.tabs.filter(item => item.id !== launcherId) : state.tabs.map(item => item.id === launcherId ? tab : item)
  return { tabs, activeId: state.activeId === launcherId ? found?.id ?? tab.id : state.activeId }
}

export function removeWorkspaceTabs(state: WorkspaceTabsState, remove: (tab: WorkspaceTab) => boolean): WorkspaceTabsState {
  const tabs = state.tabs.filter(tab => !remove(tab))
  if (tabs.length === state.tabs.length) return state
  const index = state.tabs.findIndex(tab => tab.id === state.activeId)
  const active = tabs.find(tab => tab.id === state.activeId) ?? state.tabs.slice(index + 1).find(tab => tabs.includes(tab)) ?? tabs.at(-1)
  return { tabs, activeId: active?.id ?? '' }
}

export function moveWorkspaceTab(state: WorkspaceTabsState, source: string, target: string): WorkspaceTabsState {
  const from = state.tabs.findIndex(tab => tab.id === source)
  const to = state.tabs.findIndex(tab => tab.id === target)
  if (from < 0 || to < 0 || from === to) return state
  const tabs = [...state.tabs]
  tabs.splice(to, 0, tabs.splice(from, 1)[0])
  return { ...state, tabs }
}
