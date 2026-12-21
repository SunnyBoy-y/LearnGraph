import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSession } from '@/api/sessions'
import { getSession } from '@/api/session-browser'
import { getFile, listFiles } from '@/api/files'
import { authStore } from '@/api/auth-store'
import { apiClient } from '@/api/client'
import type { SavedWorkbenchTab } from './workspace-tabs-state'
import { WorkspaceTabs } from './workspace-tabs'
import { chatTab, ensureWorkspaceTabs, launcherTab, moveWorkspaceTab, openWorkspaceTab, readWorkspaceTabs, removeWorkspaceTabs, toolTab, workspaceTabsKey } from './workspace-tabs-state'

vi.mock('@/api/sessions', () => ({ createSession: vi.fn() }))
vi.mock('@/components/resources/file-preview-content', () => ({ FilePreviewContent: () => <p>Preview content</p> }))
vi.mock('@/api/node-resources', () => ({ getMaterialReadingSummary: vi.fn().mockResolvedValue({ state: {} }), updateMaterialReadingState: vi.fn().mockResolvedValue({}) }))
vi.mock('@/api/session-browser', () => ({ getSession: vi.fn() }))
vi.mock('@/api/graphs', () => ({
  listGraphs: vi.fn().mockResolvedValue([
    { id: 'g1', title: 'AI 应用开发学习图谱', status: 'published', updated_at: '2026-11-28T10:00:00Z' },
  ]),
}))
vi.mock('@/api/files', () => ({
  listFiles: vi.fn().mockResolvedValue([
    { id: 'f1', original_name: '简历_violet.pdf', mime_type: 'application/pdf', size_bytes: 1024, storage_status: 'ready', created_at: '2026-11-28T09:00:00Z', source_session_id: 'main' },
    { id: 'f2', original_name: 'architecture.png', mime_type: 'image/png', size_bytes: 2048, storage_status: 'ready', created_at: '2026-11-29T04:30:00Z', source_session_id: 'main' },
    { id: 'f3', original_name: 'voice_note.ogg', mime_type: 'audio/ogg', size_bytes: 4096, storage_status: 'ready', created_at: '2026-11-27T08:00:00Z', source_session_id: 'main' },
  ]),
  getFile: vi.fn(),
}))
vi.mock('@/api/artifacts', () => ({
  listArtifactCards: vi.fn().mockResolvedValue([
    { card_id: 'c1', title: '学习路线卡片', updated_at: '2026-11-28T08:00:00Z' },
  ]),
  getArtifactCardPreview: vi.fn(),
}))
vi.mock('@/api/workspace-search', () => ({
  searchWorkspace: vi.fn().mockResolvedValue({ items: [], has_more: false, next_offset: 0 }),
}))
vi.mock('@/lib/session-queries', () => ({
  useSessionPicker: () => ({
    data: [
      { id: 'main', title: '主区会话', session_kind: 'main', project_id: 'p', updated_at: '2026-11-28T10:30:00Z' },
      { id: 'a', title: '算法分析', session_kind: 'side', project_id: 'p', updated_at: '2026-11-28T10:20:00Z' },
      { id: 'b', title: '微信助手', session_kind: 'standalone', updated_at: '2026-11-28T10:10:00Z' },
    ],
    isPending: false,
  }),
  cacheCreatedSession: vi.fn(),
}))
vi.mock('./right-rail-panels', () => ({ SideConversationRail: ({ focusSessionId, workspaceTab }: {
  focusSessionId?: string; workspaceTab: { onRunning(running: boolean): void }
}) => <div data-testid={`session-${focusSessionId}`}><input aria-label="独立草稿" /><button onClick={() => workspaceTab.onRunning(true)}>开始生成</button><button onClick={() => workspaceTab.onRunning(false)}>结束生成</button></div> }))

afterEach(() => { cleanup(); localStorage.clear() })

function setup(entry = '/') {
  return render(<MemoryRouter initialEntries={[entry]}><QueryClientProvider client={new QueryClient()}><WorkspaceTabs workspaceId="w" sessionId="main" projectId="p" projectTitle="测试项目" voiceEnabled={false} settingsReady railVisible renderTool={kind => <p>{kind}</p>} /></QueryClientProvider></MemoryRouter>)
}

it.each([false, true])('returns from a file preview to sources without closing or duplicating tabs (existing launcher: %s)', async existingLauncher => {
  const user = userEvent.setup()
  vi.mocked(getFile).mockResolvedValueOnce({ id: 'return-file', original_name: 'return.txt', mime_type: 'text/plain', size_bytes: 12, source_session_id: 'main', storage_status: 'ready' } as Awaited<ReturnType<typeof getFile>>)
  setup('/w/w/chat/main?previewFile=return-file')
  // The first preview loads the file renderer through React.lazy.
  await screen.findByRole('button', { name: '返回文件资料' }, { timeout: 5000 })
  if (existingLauncher) {
    await user.click(screen.getByRole('button', { name: '打开工作台标签' }))
    await user.click(screen.getByRole('tab', { name: 'return.txt' }))
  }
  await user.click(await screen.findByRole('button', { name: '返回文件资料' }))
  expect(await screen.findByRole('heading', { name: '资料' })).toBeVisible()
  expect(screen.getByRole('tablist', { name: '资料分类筛选' })).toBeVisible()
  expect(screen.getAllByRole('tab', { name: '新标签页' })).toHaveLength(1)
  await user.click(screen.getByRole('tab', { name: 'return.txt' }))
  expect(await screen.findByRole('button', { name: '返回文件资料' })).toBeVisible()
  await user.click(screen.getByRole('button', { name: '返回文件资料' }))
  expect(await screen.findByRole('heading', { name: '资料' })).toBeVisible()
  expect(screen.getAllByRole('tab', { name: 'return.txt' })).toHaveLength(1)
  expect(screen.getAllByRole('tab', { name: '新标签页' })).toHaveLength(1)
})

async function chooseSession(user: ReturnType<typeof userEvent.setup>, title: RegExp) {
  await user.click(screen.getByRole('button', { name: '打开工作台标签' }))
  const panel = screen.getByRole('tabpanel', { name: '新标签页' })
  await user.click(await within(panel).findByRole('button', { name: title }))
}

it('browses project and recent chats without a search', async () => {
  const user = userEvent.setup()
  setup()
  await user.click(screen.getByRole('button', { name: '打开工作台标签' }))
  await user.click(screen.getByRole('button', { name: '打开已有会话' }))
  const list = screen.getByRole('region', { name: '打开已有会话' })
  expect(within(list).getByText('当前项目')).toBeVisible()
  expect(within(list).getByText('最近会话')).toBeVisible()
  expect(within(list).getByRole('button', { name: /微信助手/ })).toBeVisible()
  await user.click(within(list).getByRole('button', { name: /算法分析/ }))
  expect(screen.getByRole('tab', { name: '算法分析', selected: true })).toBeInTheDocument()
})

it('opens the sidebar target beside the main conversation and reuses an existing tab', async () => {
  localStorage.setItem(workspaceTabsKey('w'), JSON.stringify({ tabs: [toolTab('learning'), chatTab({ id: 'a', title: '算法分析' })], activeId: 'learning' }))
  vi.mocked(getSession).mockResolvedValueOnce({ id: 'a', title: '算法分析' } as Awaited<ReturnType<typeof getSession>>)
  setup('/w/w/chat/main?splitSession=a')
  expect(await screen.findByRole('tab', { name: '算法分析', selected: true })).toBeVisible()
  expect(screen.getAllByRole('tab', { name: '算法分析' })).toHaveLength(1)
  expect(screen.queryByRole('tab', { name: '主区会话' })).not.toBeInTheDocument()
})

describe('workspace tabs', () => {
  it('deduplicates conversation identity regardless of tab key and restores order and alias', () => {
    const initial = { tabs: [toolTab('learning')], activeId: 'learning' }
    const a = { ...chatTab({ id: 'a', title: '算法' }), alias: '收藏' }
    const b = chatTab({ id: 'b', title: '微信' })
    let state = openWorkspaceTab(openWorkspaceTab(initial, a), b)
    state = openWorkspaceTab(state, { ...a, id: 'chat:other' })
    expect(state.activeId).toBe(a.id)
    expect(state.tabs).toHaveLength(3)
    state = moveWorkspaceTab(state, b.id, a.id)
    localStorage.setItem(workspaceTabsKey('w'), JSON.stringify(state))
    expect(readWorkspaceTabs('w')).toEqual(state)
    expect(readWorkspaceTabs('other')).toEqual(initial)
    expect(removeWorkspaceTabs(state, tab => tab.id === a.id).activeId).toBe(b.id)
    expect(ensureWorkspaceTabs(removeWorkspaceTabs(initial, tab => tab.id === 'learning'), () => launcherTab('launcher:test')).tabs[0].kind).toBe('launcher')
  })

  it('restores pinned files and renamed artifacts from the server and saves their order', async () => {
    authStore.setSession({ workspaceId: 'w', userId: 'tab-owner', accessToken: 'test' })
    let revision = 1
    let tabs: SavedWorkbenchTab[] = [
      { id: 'file:f1', kind: 'file', resource_id: 'f1', alias: '复习资料', pinned: true },
      { id: 'artifact:c1', kind: 'artifact', resource_id: 'c1', alias: '已命名的产物' },
    ]
    vi.mocked(getFile).mockResolvedValue({ id: 'f1', original_name: '原名.pdf', mime_type: 'application/pdf', size_bytes: 1024, source_session_id: 'main', storage_status: 'ready' } as Awaited<ReturnType<typeof getFile>>)
    const get = vi.spyOn(apiClient, 'get').mockImplementation(async path => path === '/user-preferences/workbench-tabs'
      ? { value: tabs, revision } : { card_id: 'c1', title: '原始产物' })
    const put = vi.spyOn(apiClient, 'put').mockImplementation(async (_path, payload) => {
      tabs = (payload as { tabs: SavedWorkbenchTab[] }).tabs
      return { value: tabs, revision: ++revision }
    })
    try {
      const first = setup()
      const file = await screen.findByRole('tab', { name: '复习资料' })
      expect(screen.queryByRole('button', { name: '关闭 复习资料' })).not.toBeInTheDocument()
      const artifact = screen.getByRole('tab', { name: '已命名的产物' })
      const dataTransfer = { setData: vi.fn() }
      fireEvent.dragStart(artifact.parentElement!, { dataTransfer })
      fireEvent.drop(file.parentElement!, { dataTransfer })
      await waitFor(() => expect(tabs.map(tab => tab.id)).toEqual(['artifact:c1', 'file:f1']))
      first.unmount()
      setup()
      await screen.findByRole('tab', { name: '复习资料' })
      expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('title')).filter(title => title !== '新标签页')).toEqual(['已命名的产物', '复习资料'])
    } finally { get.mockRestore(); put.mockRestore(); authStore.clear() }
  })

  it('creates a NewTabPage on + click, replaces it in-place on selection, and opens a NewTabPage when closing the last tab', async () => {
    const user = userEvent.setup()
    setup()
    const add = screen.getByRole('button', { name: '打开工作台标签' })
    await user.click(add)
    const launcher = screen.getByRole('tabpanel', { name: '新标签页' })
    expect(screen.getAllByRole('tab', { name: '新标签页' })).toHaveLength(1)
    expect(within(launcher).getByRole('textbox', { name: '搜索会话、图谱、文件或产物' })).toBeInTheDocument()
    expect(within(launcher).getByRole('button', { name: '基于当前会话追问' })).toBeInTheDocument()
    expect(within(launcher).getByRole('button', { name: '知识图谱' })).toBeInTheDocument()
    expect(within(launcher).getByRole('button', { name: '资料' })).toBeInTheDocument()
    expect(within(launcher).getByRole('button', { name: '产物' })).toBeInTheDocument()
    expect(within(launcher).getByRole('button', { name: '会话文件', exact: true })).toBeInTheDocument()
    expect(within(launcher).getByRole('button', { name: '学习笔记', exact: true })).toBeInTheDocument()
    expect(createSession).not.toHaveBeenCalled()

    // Selecting 知识图谱 replaces the NewTabPage and activates the existing 图谱 tab
    await user.click(within(launcher).getByRole('button', { name: '知识图谱' }))
    expect(screen.getAllByRole('tab')).toHaveLength(1)
    expect(screen.getByRole('tab', { name: '图谱', selected: true })).toBeInTheDocument()

    // Closing the last tab automatically creates and activates a NewTabPage (no empty state)
    await user.click(screen.getByRole('button', { name: '关闭 图谱' }))
    expect(screen.queryByText('工作台暂无标签')).not.toBeInTheDocument()
    expect(screen.getAllByRole('tab', { name: '新标签页' })).toHaveLength(1)
    expect(screen.getByRole('tab', { name: '新标签页', selected: true })).toBeInTheDocument()

    // Opening 资料 -> 当前会话文件 replaces NewTabPage in-place
    await user.click(screen.getByRole('button', { name: '资料' }))
    await user.click(await screen.findByRole('button', { name: /当前会话文件/ }))
    expect(screen.getAllByRole('tab')).toHaveLength(1)
    expect(screen.getByRole('tabpanel', { name: '会话文件' })).toHaveTextContent('files')
  })

  it('opens session files directly from the launcher and reuses its existing tab', async () => {
    const user = userEvent.setup()
    setup()
    await user.click(screen.getByRole('button', { name: '打开工作台标签' }))
    await user.click(screen.getByRole('button', { name: '会话文件', exact: true }))
    await waitFor(() => expect(screen.getByRole('tab', { name: '会话文件', selected: true })).toBeVisible())
    expect(screen.getByRole('tabpanel', { name: '会话文件' })).toHaveTextContent('files')
    expect(screen.queryByRole('tab', { name: '新标签页' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '打开工作台标签' }))
    await user.click(screen.getByRole('button', { name: '会话文件', exact: true }))
    expect(screen.getAllByRole('tab', { name: '会话文件' })).toHaveLength(1)
    await waitFor(() => expect(screen.getByRole('tab', { name: '会话文件', selected: true })).toBeVisible())
  })

  it('opens study notes as an independent tab from the launcher', async () => {
    const user = userEvent.setup()
    setup()
    await user.click(screen.getByRole('button', { name: '打开工作台标签' }))
    await user.click(screen.getByRole('button', { name: '学习笔记', exact: true }))
    await waitFor(() => expect(screen.getByRole('tab', { name: '学习笔记', selected: true })).toBeVisible())
    expect(screen.getByRole('tabpanel', { name: '学习笔记' })).toHaveTextContent('notes')
    expect(screen.queryByRole('tab', { name: '新标签页' })).not.toBeInTheDocument()
  })

  it('renders the redesigned files subview without duplicate headings and filters by segmented tabs and sort', async () => {
    vi.mocked(listFiles).mockResolvedValue([
      { id: 'f1', original_name: '简历_violet.pdf', mime_type: 'application/pdf', size_bytes: 1024, storage_status: 'ready', created_at: '2026-11-28T09:00:00Z', source_session_id: 'main' },
      { id: 'f2', original_name: 'architecture.png', mime_type: 'image/png', size_bytes: 2048, storage_status: 'ready', created_at: '2026-11-29T04:30:00Z', source_session_id: 'main' },
      { id: 'f3', original_name: 'voice_note.ogg', mime_type: 'audio/ogg', size_bytes: 4096, storage_status: 'ready', created_at: '2026-11-27T08:00:00Z', source_session_id: 'main' },
    ] as Awaited<ReturnType<typeof listFiles>>)
    const user = userEvent.setup()
    setup()
    await user.click(screen.getByRole('button', { name: '打开工作台标签' }))
    await user.click(screen.getByRole('button', { name: '资料' }))

    const launcher = screen.getByRole('tabpanel', { name: '新标签页' })
    // Only one heading named 资料 (no duplicate section subheading)
    expect(within(launcher).getAllByRole('heading', { name: '资料' })).toHaveLength(1)
    expect(within(launcher).getByRole('button', { name: '返回' })).toBeInTheDocument()

    const tablist = within(launcher).getByRole('tablist', { name: '资料分类筛选' })
    const allTab = await within(tablist).findByRole('tab', { name: /全部\s*3/ })
    const docTab = within(tablist).getByRole('tab', { name: /文档\s*1/ })
    const imgTab = within(tablist).getByRole('tab', { name: /图片\s*1/ })
    const otherTab = within(tablist).getByRole('tab', { name: /其他\s*1/ })
    expect(allTab).toHaveAttribute('aria-selected', 'true')

    await user.click(docTab)
    expect(docTab).toHaveAttribute('aria-selected', 'true')
    expect(within(launcher).getByRole('button', { name: /简历_violet\.pdf/ })).toBeInTheDocument()
    expect(within(launcher).queryByRole('button', { name: /architecture\.png/ })).not.toBeInTheDocument()

    await user.click(imgTab)
    expect(within(launcher).getByRole('button', { name: /architecture\.png/ })).toBeInTheDocument()
    expect(within(launcher).queryByRole('button', { name: /简历_violet\.pdf/ })).not.toBeInTheDocument()

    await user.click(otherTab)
    expect(within(launcher).getByRole('button', { name: /voice_note\.ogg/ })).toBeInTheDocument()

    await user.click(allTab)
    await user.click(within(launcher).getByRole('button', { name: '按名称排序' }))
    expect(within(launcher).getByText(/按名称排序/)).toBeInTheDocument()
  })

  it('creates a side conversation only on explicit selection and replaces the NewTabPage', async () => {
    vi.mocked(createSession).mockResolvedValueOnce({ id: 'created', title: '侧边对话' } as Awaited<ReturnType<typeof createSession>>)
    const user = userEvent.setup()
    setup()
    await user.click(screen.getByRole('button', { name: '打开工作台标签' }))
    await user.click(screen.getByRole('button', { name: '基于当前会话追问' }))
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ session_kind: 'side', parent_session_id: 'main', project_id: 'p', reference_session_id: 'main' }))
    expect(await screen.findByRole('tab', { name: '侧边对话', selected: true })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: '新标签页' })).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '图谱' })).toBeInTheDocument()
  })

  it('opens teach back with the current chat as source', async () => {
    vi.mocked(createSession).mockResolvedValueOnce({ id: 'teach', title: '换我来讲' } as Awaited<ReturnType<typeof createSession>>)
    const user = userEvent.setup()
    setup()
    await chooseSession(user, /换我来讲/)
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
      teach_back: true, resume_teach_back: true, parent_session_id: 'main', reference_session_id: 'main',
    }))
    await waitFor(() => expect(screen.getByRole('tab', { name: '换我来讲', selected: true })).toBeVisible())
    expect(await screen.findByTestId('session-teach')).toBeVisible()
  })

  it('labels the main session, keeps independent drafts, and switches via tabs', async () => {
    const user = userEvent.setup()
    setup()
    await user.click(screen.getByRole('button', { name: '打开工作台标签' }))
    expect(await screen.findByRole('button', { name: /主区会话.*当前主会话/ })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: /算法分析/ }))
    await user.type(await screen.findByRole('textbox', { name: '独立草稿' }), 'draft a')
    await chooseSession(user, /微信助手/)
    await user.type(await screen.findByRole('textbox', { name: '独立草稿' }), 'draft b')
    await chooseSession(user, /算法分析/)
    expect(screen.getByRole('textbox', { name: '独立草稿' })).toHaveValue('draft a')
    expect(screen.getAllByRole('tab', { name: /算法分析/ })).toHaveLength(1)

    // All-tabs dropdown trigger is removed; switch directly via the tab strip
    expect(screen.queryByRole('button', { name: '全部已打开标签' })).toBeNull()
    await user.click(screen.getByRole('tab', { name: /微信助手/ }))
    expect(screen.getByRole('textbox', { name: '独立草稿' })).toHaveValue('draft b')
  })

  it('retains the running session after its tab is closed and releases it when finished', async () => {
    const user = userEvent.setup()
    setup()
    await chooseSession(user, /算法分析/)
    await user.click(await screen.findByRole('button', { name: '开始生成' }))
    expect(screen.getByRole('tab', { name: /算法分析/ })).toContainElement(screen.getByLabelText('正在生成'))
    await user.click(screen.getByRole('button', { name: '关闭 算法分析' }))
    expect(screen.queryByRole('tab', { name: /算法分析/ })).toBeNull()
    expect(screen.getByTestId('session-a')).toBeInTheDocument()
    fireEvent.click(within(screen.getByTestId('session-a')).getByText('结束生成'))
    await waitFor(() => expect(screen.queryByTestId('session-a')).toBeNull())
  })
})
