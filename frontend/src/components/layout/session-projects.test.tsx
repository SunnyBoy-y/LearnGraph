import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode, useState, type ComponentProps, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { SidebarFolderState } from '@/lib/sidebar-folders'
import { hydrateSessionActivityFromStorage, markSessionGenerationFinished, markSessionRunning, markSessionViewed, seedSessionActivity } from '@/lib/session-activity'
import { SessionProjects } from './session-projects'
import type { SessionNavigator } from './use-session-navigator'

vi.mock('@/api/deployment', () => ({ fetchDeploymentProfile: async () => ({ native_project_directories: false }) }))

vi.mock('@/features/settings/session-memory-dialog', () => ({
  SessionMemoryDialog: ({ title, sessionId }: { title: string; sessionId: string }) =>
    <div role="dialog" aria-label={title}>{sessionId}</div>,
}))

vi.mock('./virtual-session-list', () => ({
  VirtualSessionList: ({ rows, renderRow }: { rows: { key: string }[]; renderRow: (row: { key: string }) => ReactNode }) => <div>{rows.map(row => <div key={row.key}>{renderRow(row)}</div>)}</div>,
  SessionPageSentinel: () => null,
}))

type SessionProjectsProps = ComponentProps<typeof SessionProjects>

function fixture(initial: SidebarFolderState = {}, overrides: Partial<SessionProjectsProps> = {}) {
  const retainScopes = vi.fn()
  const selectProject = vi.fn()
  const createProject = vi.fn().mockResolvedValue('new-project')
  const load = vi.fn()
  const props: SessionProjectsProps = {
    navigator: { data: [], scopes: new Map(), retainScopes, load } as unknown as SessionNavigator,
    workspaceId: 'sidebar-test', activeSessionId: 's1', creatingConversation: false, folderState: initial,
    onToggleFolder: vi.fn(), onToggleFolders: vi.fn(), onCreateConversation: vi.fn().mockResolvedValue(undefined), onCreateProject: createProject,
    onRequestProjectDeletion: vi.fn(), onRenameProject: vi.fn(), onToggleProjectArchive: vi.fn(), onMoveSession: vi.fn(),
    onRequestSessionBatchDeletion: vi.fn(), onRequestMixedBatchDeletion: vi.fn(), onRequestSessionDeletion: vi.fn(),
    onRenameSession: vi.fn().mockResolvedValue(true), onToggleSessionPin: vi.fn(), onToggleSessionArchive: vi.fn(), onShareSession: vi.fn(),
    onSelectProject: selectProject, onSelectSession: vi.fn(),
    projects: [{ id: 'p1', title: '计算机网络', status: 'active', sessions: [{ id: 's1', title: 'TCP 三次握手', pinned: false, status: 'active', project_id: 'p1' }] }],
    ungroupedSessions: [{ id: 'r1', title: '最近阅读', pinned: false, status: 'active' }],
    ...overrides,
  }
  function Fixture() {
    const [folders, setFolders] = useState(initial)
    return <TooltipProvider><SessionProjects {...props} folderState={folders} onToggleFolder={(kind, id, open) => setFolders(previous => ({ ...previous, [`${kind}:${id}`]: open }))} /></TooltipProvider>
  }
  const view = render(<StrictMode><Fixture /></StrictMode>)
  return {
    retainScopes, selectProject, createProject, load, props,
    update: (patch: Partial<SessionProjectsProps>) => {
      Object.assign(props, patch)
      view.rerender(<StrictMode><Fixture /></StrictMode>)
    },
  }
}

async function openMenu(trigger: string) {
  const button = screen.getByLabelText(trigger, { selector: 'button' })
  expect(button).toHaveRole('button')
  expect(button).toHaveAccessibleName(trigger)
  expect(button).toBeVisible()
  fireEvent.keyDown(button, { key: 'Enter' })
  return screen.findByRole('menu')
}

async function enterBatchMode(trigger = '管理项目分组') {
  await openMenu(trigger)
  fireEvent.click(screen.getByRole('menuitem', { name: '批量管理' }))
  const exit = await screen.findByLabelText('退出批量管理', { selector: 'button' })
  await waitFor(() => expect(exit).toBeVisible())
  expect(exit).toHaveRole('button')
  // The test list renders every row. Scope toolbar queries so each click doesn't
  // recompute the accessible name of every session button in the full page.
  return within(exit.closest<HTMLElement>('.sidebar-sessions__batch-bar')!)
}

describe('sidebar generation status', () => {
  it('opens memory for the conversation whose menu was used', async () => {
    fixture({ 'recent:root': true })
    await openMenu('更多对话操作 最近阅读')
    fireEvent.click(screen.getByRole('menuitem', { name: '对话记忆' }))
    expect(await screen.findByRole('dialog', { name: '最近阅读' })).toHaveTextContent('r1')
  })

  it.each(['s1', 'r1'])('replaces the trailing spinner with a completion dot for %s and clears it when viewed', sessionId => {
    seedSessionActivity(new Map())
    fixture({ 'project:p1': true })
    const title = screen.getByText(sessionId === 's1' ? 'TCP 三次握手' : '最近阅读')
    const row = title.closest('button')!
    act(() => markSessionRunning(sessionId, true))
    expect(row.querySelector('.sidebar-session__activity')).toBe(row.lastElementChild)
    expect(row.querySelector('[aria-label="生成中"]')).toBeInTheDocument()
    expect(row.querySelector('.sidebar-session__unread-dot')).toBeNull()
    act(() => markSessionGenerationFinished(sessionId, { viewing: false }))
    expect(row.querySelector('[aria-label="生成中"]')).toBeNull()
    expect(row.querySelector('[aria-label="模型回复已完成"]')).toBeInTheDocument()
    expect(row.querySelector('.sidebar-session__activity')).toBe(row.lastElementChild)
    act(() => markSessionRunning(sessionId, true))
    expect(row.querySelector('.sidebar-session__unread-dot')).toBeNull()
    act(() => markSessionGenerationFinished(sessionId, { viewing: true }))
    expect(row.querySelector('.sidebar-session__activity')).toBeNull()
    act(() => markSessionGenerationFinished(sessionId, { viewing: false }))
    act(() => markSessionViewed(sessionId))
    expect(row.querySelector('.sidebar-session__activity')).toBeNull()
    seedSessionActivity(new Map())
  })

  it.each(['s1', 'r1'])('shows a red error dot when %s fails while unviewed and clears it when viewed', sessionId => {
    seedSessionActivity(new Map())
    fixture({ 'project:p1': true })
    const title = screen.getByText(sessionId === 's1' ? 'TCP 三次握手' : '最近阅读')
    const row = title.closest('button')!
    act(() => markSessionRunning(sessionId, true))
    expect(row.querySelector('[aria-label="生成中"]')).toBeInTheDocument()
    act(() => markSessionGenerationFinished(sessionId, { viewing: false, error: true }))
    expect(row.querySelector('[aria-label="生成中"]')).toBeNull()
    expect(row.querySelector('.sidebar-session__unread-dot')).toBeNull()
    expect(row.querySelector('.sidebar-session__error-dot')).toBeInTheDocument()
    expect(row.querySelector('[aria-label="异常出错了"]')).toBeInTheDocument()
    act(() => markSessionViewed(sessionId))
    expect(row.querySelector('.sidebar-session__activity')).toBeNull()
    seedSessionActivity(new Map())
  })

  it('converts persisted running sessions into red error dots after abrupt app close and clears on view', () => {
    seedSessionActivity(new Map())
    fixture({ 'project:p1': true })
    const row = screen.getByText('TCP 三次握手').closest('button')!
    act(() => markSessionRunning('s1', true))
    expect(row.querySelector('[aria-label="生成中"]')).toBeInTheDocument()
    // Simulate app closing abruptly and reopening (re-hydrating from localStorage)
    act(() => hydrateSessionActivityFromStorage())
    expect(row.querySelector('[aria-label="生成中"]')).toBeNull()
    expect(row.querySelector('.sidebar-session__error-dot')).toBeInTheDocument()
    expect(row.querySelector('[aria-label="异常出错了"]')).toBeInTheDocument()
    act(() => markSessionViewed('s1'))
    expect(row.querySelector('.sidebar-session__activity')).toBeNull()
    seedSessionActivity(new Map())
  })
})

describe('sidebar sections', () => {
  it('toggles project conversations from the title while selecting the project', () => {
    const { selectProject, props } = fixture({ 'project:p1': false })
    const title = screen.getByRole('button', { name: '选择项目 计算机网络' })
    expect(title).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(title)
    expect(title).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('TCP 三次握手')).toBeVisible()
    expect(selectProject).toHaveBeenLastCalledWith('p1')
    fireEvent.click(title)
    expect(title).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('TCP 三次握手')).not.toBeInTheDocument()
    expect(props.onSelectSession).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '在文件夹 计算机网络 中新建对话' }))
    expect(title).toHaveAttribute('aria-expanded', 'true')
    expect(props.onCreateConversation).toHaveBeenCalledExactlyOnceWith('p1')
  })
  it('loads project batches only on click and disables continuation while pending', () => {
    const load = vi.fn()
    const view = fixture({}, { projectPaging: { hasMore: true, pending: false, failed: false, load } })
    expect(load).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '展开更多项目' }))
    expect(load).toHaveBeenCalledTimes(1)
    view.update({ projectPaging: { hasMore: true, pending: true, failed: false, load } })
    expect(screen.getByRole('button', { name: '加载中…' })).toBeDisabled()
    view.update({ projectPaging: { hasMore: true, pending: false, failed: true, load } })
    fireEvent.click(screen.getByRole('button', { name: '项目加载失败，点击重试' }))
    expect(load).toHaveBeenCalledTimes(2)
    view.update({ projectPaging: { hasMore: false, pending: false, failed: false, load } })
    expect(screen.queryByRole('button', { name: '展开更多项目' })).not.toBeInTheDocument()
  })

  it('marks only folder descendants for elbow connectors and removes them when collapsed', () => {
    fixture({ 'session:parent': true, 'session:child-folder': true }, {
      ungroupedSessions: [
        { id: 'parent', title: 'Parent folder', pinned: false, status: 'active', children: [
          { id: 'child', title: 'Child conversation', pinned: false, status: 'active' },
          { id: 'child-folder', title: 'Child folder', pinned: false, status: 'active', children: [
            { id: 'grandchild', title: 'Grandchild conversation', pinned: false, status: 'active' },
          ] },
        ] },
        { id: 'standalone', title: 'Standalone conversation', pinned: false, status: 'active' },
      ],
    })
    for (const title of ['Child conversation', 'Child folder', 'Grandchild conversation']) {
      expect(screen.getByText(title).closest('.sidebar-project__session')).toHaveClass('sidebar-project__session--nested', 'sidebar-project__session--ungrouped-nested')
    }
    expect(screen.getByText('Child conversation').closest('.sidebar-project__session')).toHaveStyle({ '--sidebar-session-depth': '1' })
    expect(screen.getByText('Grandchild conversation').closest('.sidebar-project__session')).toHaveStyle({ '--sidebar-session-depth': '2' })
    for (const title of ['Parent folder', 'Standalone conversation']) {
      expect(screen.getByText(title).closest('.sidebar-project__session')).not.toHaveClass('sidebar-project__session--nested')
    }
    fireEvent.click(screen.getByText('Parent folder'))
    expect(screen.queryByText('Child conversation')).not.toBeInTheDocument()
    expect(screen.queryByText('Grandchild conversation')).not.toBeInTheDocument()
  })

  it('tracks nesting depth for project sub-folder conversations without ungrouped indent', () => {
    fixture({ 'project:p1': true, 'session:sub-folder': true }, {
      projects: [
        {
          id: 'p1',
          title: 'LearnGraph',
          sessions: [
            {
              id: 'sub-folder',
              title: '项目代码架构梳理',
              pinned: false,
              status: 'active',
              children: [
                { id: 'sub-chat', title: '项目代码架构梳理学习', pinned: false, status: 'active' },
              ],
            },
          ],
        },
      ],
    })
    const parentRow = screen.getByText('项目代码架构梳理').closest('.sidebar-project__session')
    const childRow = screen.getByText('项目代码架构梳理学习').closest('.sidebar-project__session')
    expect(parentRow).not.toHaveClass('sidebar-project__session--nested')
    expect(parentRow).not.toHaveClass('sidebar-project__session--ungrouped')
    expect(childRow).toHaveClass('sidebar-project__session--nested')
    expect(childRow).not.toHaveClass('sidebar-project__session--ungrouped-nested')
    expect(childRow).toHaveStyle({ '--sidebar-session-depth': '1' })
  })
  it('renders project and recent headings without the redundant heading, search, or triangles', () => {
    fixture()
    expect(screen.getByRole('button', { name: '折叠项目分组' })).toHaveTextContent('项目')
    expect(screen.getByRole('button', { name: '折叠最近分组' })).toHaveTextContent('最近')
    expect(screen.queryByText('对话', { exact: true })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '新建对话' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /搜索/ })).not.toBeInTheDocument()
    expect(document.querySelector('.lucide-chevron-down, .lucide-chevron-right')).toBeNull()
  })
  it('creates an ungrouped conversation from the recent header and reveals the group', async () => {
    const { props, selectProject } = fixture({ 'section:recent': false }, { selectedProjectId: 'p1' })
    fireEvent.click(screen.getByRole('button', { name: '新建最近对话' }))
    expect(props.onCreateConversation).toHaveBeenCalledExactlyOnceWith(null)
    expect(selectProject).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '折叠最近分组' })).toHaveAttribute('aria-expanded', 'true')
  })
  it('disables the recent create action while a conversation is being created', () => {
    fixture({}, { creatingConversation: true })
    expect(screen.getByRole('button', { name: '新建最近对话' })).toBeDisabled()
  })
  it('collapses each group independently and preserves the inner folder preference', () => {
    const { retainScopes } = fixture({ 'project:p1': true })
    expect(screen.getByText('TCP 三次握手')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '折叠项目分组' }))
    expect(screen.queryByText('TCP 三次握手')).not.toBeInTheDocument()
    expect(screen.getByText('最近阅读')).toBeInTheDocument()
    expect(retainScopes).toHaveBeenLastCalledWith(new Set(['recent']))
    fireEvent.click(screen.getByRole('button', { name: '折叠最近分组' }))
    expect(screen.queryByText('最近阅读')).not.toBeInTheDocument()
    expect(retainScopes).toHaveBeenLastCalledWith(new Set())
    fireEvent.click(screen.getByRole('button', { name: '展开项目分组' }))
    expect(screen.getByText('TCP 三次握手')).toBeInTheDocument()
    expect(screen.queryByText('最近阅读')).not.toBeInTheDocument()
    expect(retainScopes).toHaveBeenLastCalledWith(new Set(['project:p1']))
  })
  it('keeps the folder icon as a disclosure-only action', () => {
    const { selectProject } = fixture({ 'project:p1': true })
    fireEvent.click(screen.getByRole('button', { name: '选择项目 计算机网络' }))
    expect(selectProject).toHaveBeenCalledWith('p1')
    expect(screen.getByRole('button', { name: '展开文件夹 计算机网络' })).toHaveAttribute('aria-expanded', 'false')
    selectProject.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '展开文件夹 计算机网络' }))
    expect(selectProject).not.toHaveBeenCalled()
    expect(screen.getByText('TCP 三次握手')).toBeInTheDocument()
  })
  it('respects persisted collapsed groups even when they contain the active session', () => {
    fixture({ 'section:projects': false, 'section:recent': false, 'project:p1': true })
    expect(screen.getByRole('button', { name: '展开项目分组' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('计算机网络')).not.toBeInTheDocument()
    expect(screen.queryByText('TCP 三次握手')).not.toBeInTheDocument()
    expect(screen.queryByText('最近阅读')).not.toBeInTheDocument()
  })
  it('reveals a collapsed project group before displaying the create form', async () => {
    fixture({ 'section:projects': false })
    fireEvent.click(screen.getByRole('button', { name: '新建项目' }))
    expect(screen.getByRole('dialog', { name: '新建项目' })).toBeVisible()
    expect(screen.getByRole('button', { name: '折叠项目分组', hidden: true })).toHaveAttribute('aria-expanded', 'true')
    await waitFor(() => expect(screen.getByRole('textbox', { name: '项目名称' })).toHaveFocus())
    expect(screen.getByRole('button', { name: '确认新建项目' })).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('textbox', { name: '项目名称' }), { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: '项目名称' })).not.toBeInTheDocument()
  })
})

describe('sidebar batch management', () => {
  it('exposes project multi-select directly in the project heading', () => {
    fixture()
    fireEvent.click(screen.getByRole('button', { name: '多选项目' }))
    expect(screen.getByRole('checkbox', { name: '选择项目 计算机网络' })).toBeVisible()
    fireEvent.click(screen.getByRole('checkbox', { name: '选择项目 计算机网络' }))
    expect(screen.getByRole('checkbox', { name: '选择项目 计算机网络' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: '退出项目多选' }))
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })
  it('offers batch management alongside existing project actions without preselecting items', async () => {
    const { props, selectProject } = fixture()
    await openMenu('管理项目 计算机网络')
    for (const name of ['新建对话', '重命名', '归档项目', '永久删除', '批量管理']) {
      expect(screen.getByRole('menuitem', { name })).toBeInTheDocument()
    }
    fireEvent.click(screen.getByRole('menuitem', { name: '批量管理' }))
    await waitFor(() => expect(screen.getByRole('checkbox', { name: '选择项目 计算机网络' })).not.toBeChecked())
    expect(screen.getByRole('checkbox', { name: '选择对话 TCP 三次握手' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: '选择对话 最近阅读' })).not.toBeChecked()
    expect(screen.getByRole('button', { name: '全选已加载' })).toBeVisible()
    expect(selectProject).not.toHaveBeenCalled()
    expect(props.onRequestProjectDeletion).not.toHaveBeenCalled()
    expect(props.onRequestMixedBatchDeletion).not.toHaveBeenCalled()
  })

  it('excludes archived projects from the normal sidebar list', () => {
    const archived = { id: 'archived', title: '旧项目', status: 'archived', sessions: [] }
    const active = { id: 'active', title: '当前项目', status: 'active', sessions: [] }
    fixture({}, { projects: [archived, active] })
    expect(screen.queryByRole('button', { name: '选择项目 旧项目' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '选择项目 当前项目' })).toBeInTheDocument()
  })

  it('exposes sort modes and archived projects entry in the projects section menu and renders pinned divider', async () => {
    const onChangeProjectSortMode = vi.fn()
    const onToggleProjectPin = vi.fn()
    const onOpenArchivedProjects = vi.fn()
    fixture({}, {
      projectSortMode: 'recent_activity',
      onChangeProjectSortMode,
      onToggleProjectPin,
      onOpenArchivedProjects,
      projects: [
        { id: 'p-pinned', title: '置顶项目A', status: 'active', isPinned: true, position: 0, sessions: [] },
        { id: 'p-normal', title: '普通项目B', status: 'active', isPinned: false, position: 0, sessions: [] },
      ],
    })
    expect(screen.getByRole('separator')).toBeInTheDocument()
    await openMenu('管理项目 置顶项目A')
    fireEvent.click(screen.getByRole('menuitem', { name: '取消置顶' }))
    expect(onToggleProjectPin).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-pinned' }))

    await openMenu('管理项目分组')
    for (const label of ['最近活跃', '最新创建', '最早创建', '项目名称', '已归档项目']) {
      expect(screen.getByRole('menuitem', { name: label })).toBeInTheDocument()
    }
    fireEvent.click(screen.getByRole('menuitem', { name: '项目名称' }))
    expect(onChangeProjectSortMode).toHaveBeenCalledWith('title_asc')
  })

  it.each(['管理项目分组', '管理最近对话'])('enters with no selections from %s', async trigger => {
    fixture()
    await enterBatchMode(trigger)
    expect(screen.getAllByRole('checkbox')).toHaveLength(3)
    expect(screen.getAllByRole('checkbox').every(checkbox => checkbox.getAttribute('aria-checked') === 'false')).toBe(true)
    expect(screen.getByRole('button', { name: '批量删除' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '全选已加载' })).toBeInTheDocument()
  })

  it('selects through checkboxes or row titles without navigation and unchecks a project with its child', async () => {
    const { props, selectProject } = fixture()
    await enterBatchMode()
    fireEvent.click(screen.getByRole('button', { name: '选择项目 计算机网络' }))
    expect(screen.getByRole('checkbox', { name: '选择项目 计算机网络' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '选择对话 TCP 三次握手' })).toBeChecked()
    fireEvent.click(screen.getByRole('checkbox', { name: '选择对话 TCP 三次握手' }))
    expect(screen.getByRole('checkbox', { name: '选择项目 计算机网络' })).not.toBeChecked()
    expect(screen.getByRole('button', { name: '批量删除' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '最近阅读', exact: true }))
    expect(screen.getByRole('checkbox', { name: '选择对话 最近阅读' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: '批量删除' }))
    expect(props.onRequestSessionBatchDeletion).toHaveBeenCalledExactlyOnceWith(props.ungroupedSessions)
    expect(props.onRequestMixedBatchDeletion).not.toHaveBeenCalled()
    expect(props.onSelectSession).not.toHaveBeenCalled()
    expect(selectProject).not.toHaveBeenCalled()
  })

  it('selects all loaded projects and sessions and delegates deduplicated mixed deletion to its parent', async () => {
    const { props, load } = fixture()
    await enterBatchMode()
    fireEvent.click(screen.getByRole('button', { name: '全选已加载' }))
    expect(screen.getAllByRole('checkbox').every(checkbox => checkbox.getAttribute('aria-checked') === 'true')).toBe(true)
    expect(screen.getByRole('button', { name: '取消全选' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '批量删除' }))
    expect(props.onRequestMixedBatchDeletion).toHaveBeenCalledExactlyOnceWith(props.projects, props.ungroupedSessions)
    expect(props.onRequestSessionBatchDeletion).not.toHaveBeenCalled()
    expect(props.onRequestProjectDeletion).not.toHaveBeenCalled()
    expect(props.onRequestSessionDeletion).not.toHaveBeenCalled()
    // Confirmation/cancellation belongs to the parent; requesting deletion keeps the UI and selection intact.
    expect(screen.getByRole('checkbox', { name: '选择对话 最近阅读' })).toBeChecked()
    expect(screen.getByText('TCP 三次握手')).toBeInTheDocument()
    expect(load).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '取消全选' }))
    expect(screen.getAllByRole('checkbox').every(checkbox => checkbox.getAttribute('aria-checked') === 'false')).toBe(true)
    expect(screen.getByRole('button', { name: '批量删除' })).toBeDisabled()
  })

  it('does not automatically select subsequently loaded sessions or fetch more pages for select-all', async () => {
    const { props, load, update } = fixture()
    await enterBatchMode()
    fireEvent.click(screen.getByRole('button', { name: '全选已加载' }))
    const original = props.ungroupedSessions[0]
    const next = { id: 'r2', title: '下一页会话', pinned: false, status: 'active' }
    update({ ungroupedSessions: [next] })
    expect(screen.getByRole('checkbox', { name: '选择对话 下一页会话' })).not.toBeChecked()
    expect(screen.getByRole('button', { name: '全选已加载' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '批量删除' }))
    expect(props.onRequestMixedBatchDeletion).toHaveBeenLastCalledWith(props.projects, [original])
    fireEvent.click(screen.getByRole('button', { name: '全选已加载' }))
    fireEvent.click(screen.getByRole('button', { name: '批量删除' }))
    expect(props.onRequestMixedBatchDeletion).toHaveBeenLastCalledWith(props.projects, [original, next])
    expect(load).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '取消全选' }))
    expect(screen.getByRole('button', { name: '批量删除' })).toBeDisabled()
  })

  it('preserves selected sessions when their folder collapses and the loaded page is evicted', async () => {
    const { props, update } = fixture({ 'project:p1': true })
    const project = props.projects[0]
    const selectedSession = project.sessions[0]
    await enterBatchMode()
    fireEvent.click(screen.getByRole('checkbox', { name: '选择对话 TCP 三次握手' }))
    fireEvent.click(screen.getByRole('button', { name: '折叠项目分组' }))
    expect(screen.queryByRole('checkbox', { name: '选择对话 TCP 三次握手' })).not.toBeInTheDocument()
    update({ projects: [{ ...project, sessions: [] }] })
    fireEvent.click(screen.getByRole('button', { name: '批量删除' }))
    expect(props.onRequestSessionBatchDeletion).toHaveBeenCalledExactlyOnceWith([selectedSession])
    fireEvent.click(screen.getByRole('button', { name: '展开项目分组' }))
    update({ projects: [project] })
    expect(screen.getByRole('checkbox', { name: '选择对话 TCP 三次握手' })).toBeChecked()
  })

  it('deduplicates an evicted session if its project is selected afterwards', async () => {
    const { props, update } = fixture()
    await enterBatchMode()
    fireEvent.click(screen.getByRole('checkbox', { name: '选择对话 TCP 三次握手' }))
    update({ projects: [{ ...props.projects[0], sessions: [] }] })
    fireEvent.click(screen.getByRole('checkbox', { name: '选择项目 计算机网络' }))
    fireEvent.click(screen.getByRole('button', { name: '批量删除' }))
    expect(props.onRequestMixedBatchDeletion).toHaveBeenCalledExactlyOnceWith(props.projects, [])
  })

  it('clears retained child selections when their project is explicitly unchecked', async () => {
    const { props, update } = fixture()
    await enterBatchMode('管理项目 计算机网络')
    fireEvent.click(screen.getByRole('checkbox', { name: '选择项目 计算机网络' }))
    update({ projects: [{ ...props.projects[0], sessions: [] }] })
    fireEvent.click(screen.getByRole('checkbox', { name: '选择项目 计算机网络' }))
    expect(screen.getByRole('button', { name: '批量删除' })).toBeDisabled()
    expect(props.onRequestSessionBatchDeletion).not.toHaveBeenCalled()
  })

  it('keeps newly loaded children covered by the selected project without sending duplicate session deletions', async () => {
    const { props, update } = fixture()
    await enterBatchMode()
    fireEvent.click(screen.getByRole('button', { name: '全选已加载' }))
    const next = { id: 's2', title: '项目下一页', pinned: false, status: 'active', project_id: 'p1' }
    update({ projects: [{ ...props.projects[0], sessions: [...props.projects[0].sessions, next] }] })
    expect(screen.getByRole('checkbox', { name: '选择对话 项目下一页' })).toBeChecked()
    expect(screen.getByRole('button', { name: '取消全选' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '批量删除' }))
    expect(props.onRequestMixedBatchDeletion).toHaveBeenCalledExactlyOnceWith(props.projects, props.ungroupedSessions)
  })

  it.each(['button', 'menu'])('exits via the %s and clears both selection types before re-entry', async exit => {
    fixture()
    await enterBatchMode()
    fireEvent.click(screen.getByRole('button', { name: '全选已加载' }))
    if (exit === 'menu') {
      await openMenu('管理项目分组')
      fireEvent.click(screen.getByRole('menuitem', { name: '退出批量管理' }))
    } else {
      fireEvent.click(screen.getByRole('button', { name: '退出批量管理' }))
    }
    await waitFor(() => expect(screen.queryByRole('checkbox')).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: '批量删除' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '管理项目 计算机网络' })).toBeInTheDocument()
    await enterBatchMode()
    expect(screen.getAllByRole('checkbox').every(checkbox => checkbox.getAttribute('aria-checked') === 'false')).toBe(true)
    expect(screen.getByRole('button', { name: '批量删除' })).toBeDisabled()
  })

  it('keeps the 100-session limit across evicted pages and still allows cancelling all selections', async () => {
    const sessions = Array.from({ length: 105 }, (_, index) => ({ id: `r${index}`, title: `会话 ${index}`, pinned: false, status: 'active' }))
    const { props, load, update } = fixture({}, { projects: [], ungroupedSessions: sessions })
    const toolbar = await enterBatchMode()
    fireEvent.click(toolbar.getByRole('button', { name: '全选已加载' }))
    const checkboxes = screen.getAllByRole('checkbox')
    expect(checkboxes).toHaveLength(sessions.length)
    expect(checkboxes.filter(checkbox => checkbox.getAttribute('aria-checked') === 'true')).toHaveLength(100)
    const unchecked = checkboxes.find(checkbox => checkbox.getAttribute('aria-checked') === 'false')!
    fireEvent.click(unchecked)
    expect(unchecked).not.toBeChecked()
    fireEvent.click(toolbar.getByRole('button', { name: '批量删除' }))
    expect(vi.mocked(props.onRequestSessionBatchDeletion).mock.lastCall?.[0]).toHaveLength(100)
    const next = { id: 'next', title: '后续会话', pinned: false, status: 'active' }
    update({ ungroupedSessions: [next] })
    fireEvent.click(screen.getByRole('checkbox', { name: '选择对话 后续会话' }))
    expect(screen.getByRole('checkbox', { name: '选择对话 后续会话' })).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: '批量删除' }))
    expect(vi.mocked(props.onRequestSessionBatchDeletion).mock.lastCall?.[0]).toHaveLength(100)
    fireEvent.click(screen.getByRole('button', { name: '取消全选' }))
    expect(screen.getByRole('button', { name: '批量删除' })).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: '选择对话 后续会话' }))
    fireEvent.click(screen.getByRole('button', { name: '批量删除' }))
    expect(props.onRequestSessionBatchDeletion).toHaveBeenLastCalledWith([next])
    expect(load).not.toHaveBeenCalled()
  })

  it('shows project-covered sessions as selected even beyond the standalone-session limit', async () => {
    const sessions = Array.from({ length: 101 }, (_, index) => ({ id: `s${String(index).padStart(3, '0')}`, title: `项目会话 ${index}`, pinned: false, status: 'active', project_id: 'p1' }))
    const { props } = fixture({ 'project:p1': true }, { projects: [{ id: 'p1', title: '大项目', status: 'active', sessions }], ungroupedSessions: [] })
    const toolbar = await enterBatchMode('管理项目 大项目')
    fireEvent.click(screen.getByRole('checkbox', { name: '选择项目 大项目' }))
    const lastSession = screen.getByRole('checkbox', { name: '选择对话 项目会话 100' })
    expect(lastSession).toBeChecked()
    fireEvent.click(toolbar.getByRole('button', { name: '批量删除' }))
    expect(props.onRequestMixedBatchDeletion).toHaveBeenCalledExactlyOnceWith(props.projects, [])
    // Unchecking a project-covered child must remove project selection, not accidentally add that child.
    fireEvent.click(lastSession)
    expect(screen.getByRole('checkbox', { name: '选择项目 大项目' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: '选择对话 项目会话 100' })).not.toBeChecked()
    fireEvent.click(toolbar.getByRole('button', { name: '批量删除' }))
    expect(vi.mocked(props.onRequestSessionBatchDeletion).mock.lastCall?.[0]).toHaveLength(100)
  })

  it('only removes confirmed deletions for the matching workspace', async () => {
    fixture()
    await enterBatchMode()
    fireEvent.click(screen.getByRole('button', { name: '全选已加载' }))
    const deleted = (workspaceId: string) => act(() => {
      window.dispatchEvent(new CustomEvent('learngraph:sessions-deleted', { detail: { workspaceId, projectIds: ['p1'], sessionIds: ['r1'] } }))
    })
    deleted('other-workspace')
    expect(screen.getByRole('button', { name: '批量删除' })).toBeEnabled()
    deleted('sidebar-test')
    expect(screen.getByRole('button', { name: '批量删除' })).toBeDisabled()
    expect(screen.getAllByRole('checkbox').every(checkbox => checkbox.getAttribute('aria-checked') === 'false')).toBe(true)
  })
})
