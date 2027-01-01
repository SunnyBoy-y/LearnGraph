import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/api/client'
import { authStore } from '@/api/auth-store'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value'
import { toast } from '@/lib/notifications'
import { renderWithProviders } from '@/test/render'
import type { Provider, ProviderTypeCatalogItem } from '@/types/providers'
import { ProvidersPage } from './provider-pages'

vi.mock('@/lib/notifications', () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    message: vi.fn(),
  },
}))

const WORKSPACE_ID = 'ws-providers-test'

function buildProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'p-1',
    workspace_id: WORKSPACE_ID,
    display_name: '自定义兼容服务',
    provider_type: 'openai_compatible_chat',
    base_url: 'https://relay.example/v1',
    api_key_masked: 'sk-****1111',
    enabled: true,
    remote_capability: true,
    capabilities: { default_model: 'gpt-5.4' },
    status: 'healthy',
    secret_status: 'active',
    secret_version: 1,
    secret_key_provider: 'environment',
    secret_key_version: 1,
    created_at: '2026-11-20T00:00:00Z',
    ...overrides,
  }
}

const CATALOG: ProviderTypeCatalogItem[] = [
  {
    provider_type: 'openai_compatible_chat',
    role: 'model',
    label: 'OpenAI-compatible Chat',
    description: '',
    requires_base_url: true,
    requires_secret: true,
    supports_model_discovery: true,
    supports_probe: true,
    create_allowed: true,
    default_base_url: null,
    probe_notice: null,
    brand_id: 'openai_compatible',
    brand_icon_url: null,
    documentation_url: null,
    key_management_url: null,
    supports_account_balance: false,
    is_free: false,
  },
  {
    provider_type: 'codex_chatgpt',
    role: 'model',
    label: 'Codex 官方直登（ChatGPT 订阅）',
    description: '',
    requires_base_url: false,
    requires_secret: false,
    supports_model_discovery: true,
    supports_probe: true,
    create_allowed: true,
    default_base_url: null,
    probe_notice: null,
    brand_id: 'openai',
    brand_icon_url: null,
    documentation_url: null,
    key_management_url: null,
    supports_account_balance: false,
    is_free: false,
  },
  {
    provider_type: 'openai_responses',
    role: 'model',
    label: 'OpenAI Responses',
    description: '',
    requires_base_url: true,
    requires_secret: true,
    supports_model_discovery: true,
    supports_probe: true,
    create_allowed: true,
    default_base_url: 'https://api.openai.com/v1',
    probe_notice: null,
    brand_id: 'openai',
    brand_icon_url: null,
    documentation_url: null,
    key_management_url: null,
    supports_account_balance: false,
    is_free: false,
  },
  {
    provider_type: 'tavily_search',
    role: 'search',
    label: 'Tavily Search',
    description: '',
    requires_base_url: false,
    requires_secret: true,
    supports_model_discovery: false,
    supports_probe: true,
    create_allowed: true,
    default_base_url: null,
    probe_notice: null,
    brand_id: null,
    brand_icon_url: null,
    documentation_url: null,
    key_management_url: null,
    supports_account_balance: false,
    is_free: false,
  },
]

function renderProvidersPage(entry = '/') {
  const auth = {
    workspaceId: WORKSPACE_ID,
    username: 'tester',
    workspaceName: '测试空间',
    effectivePermissions: ['workspace.manage'],
    authenticated: true,
  } as unknown as AuthContextValue
  return renderWithProviders(
    <AuthContext.Provider value={auth}>
      <TooltipProvider>
        <ProvidersPage />
      </TooltipProvider>
    </AuthContext.Provider>,
    { initialEntries: [entry] },
  )
}

describe('ProvidersPage unified single-layout selection', () => {
  let providerRows: Provider[]

  beforeEach(() => {
    vi.clearAllMocks()
    authStore.setSession({ accessToken: 'test', userId: 'u-1', workspaceId: WORKSPACE_ID })
    providerRows = [
      buildProvider({ id: 'p-1', display_name: '自定义兼容服务', provider_type: 'openai_compatible_chat', enabled: true }),
      buildProvider({ id: 'p-2', display_name: '官方登录', provider_type: 'codex_chatgpt', enabled: false, api_key_masked: 'sk-****2222' }),
      buildProvider({ id: 'p-3', display_name: '章鱼', provider_type: 'openai_responses', enabled: true, api_key_masked: 'sk-****3333' }),
      buildProvider({ id: 'p-4', display_name: 'Tavily', provider_type: 'tavily_search', enabled: true, api_key_masked: 'tvly-****4444' }),
    ]
    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      if (path === '/providers') return providerRows.map((row) => ({ ...row }))
      if (path === '/providers/catalog') return CATALOG
      if (path === '/providers/secret-store/status') return { available: true }
      if (path === '/providers/host-bridge/status') return null
      return []
    })
  })

  it('queries only the DashScope row with a billing reference and shows available cash separately', async () => {
    const base_url = 'https://dashscope-us.aliyuncs.com/compatible-mode/v1'
    providerRows = [
      buildProvider({ id: 'no-ref', display_name: 'No reference', base_url }),
      buildProvider({ id: 'billing', display_name: 'With reference', base_url, provider_type: 'openai_responses',
        capabilities: { balance_access_key_reference: 'billing' } }),
    ]
    const get = vi.mocked(apiClient.get).getMockImplementation()!
    vi.mocked(apiClient.get).mockImplementation(async (path, options) => {
      if (path !== '/providers/billing/balance') return get(path, options)
      return { provider_id: 'billing', vendor: 'dashscope', vendor_label: '阿里云百炼', is_available: true,
        balance_infos: [{ currency: 'CNY', total_balance: '1000.19', granted_balance: '1000.00', topped_up_balance: '0.19' }],
        queried_at: '2026-12-31T00:00:00Z' }
    })
    renderProvidersPage()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '展开 No reference 连接详情' }))
    expect(screen.queryByRole('button', { name: '查询余额' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '展开 With reference 连接详情' }))
    await user.click(await screen.findByRole('button', { name: '查询余额' }))
    const dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByText('可用现金余额')).toBeVisible()
    expect(dialog.getByText('¥1000.19')).toBeVisible()
    expect(dialog.getByText('¥0.19')).toBeVisible()
    expect(dialog.queryByText('赠送余额')).not.toBeInTheDocument()
    expect(dialog.queryByText('¥1000.00')).not.toBeInTheDocument()
    expect(apiClient.get).not.toHaveBeenCalledWith('/providers/no-ref/balance')
  })

  it.each([
    ['search', '搜索'], ['tts', '语音合成'], ['fetch', '网页抓取'], ['unknown', '模型'],
  ])('opens the role deep link before provider queries resolve: %s', async (role, label) => {
    renderProvidersPage(`/w/${WORKSPACE_ID}/settings/providers?role=${role}`)
    expect(await screen.findByRole('tab', { name: label, selected: true })).toBeInTheDocument()
  })

  it('exposes ACP inside model connections on the existing providers route', async () => {
    renderProvidersPage(`/w/${WORKSPACE_ID}/settings/providers?role=model`)
    const summary = await screen.findByText('ACP 接入', { exact: true })
    expect(summary.closest('details')).not.toHaveAttribute('open')
    expect(apiClient.get).not.toHaveBeenCalledWith('/acp/agents', expect.anything())
    const details = summary.closest('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
    expect(await screen.findByRole('button', { name: '探测本机CLI' })).toBeInTheDocument()
    expect(screen.getByText('审批并获取模型后，在对话模型选择器中选择该代理提供的模型。')).toBeInTheDocument()
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith('/acp/agents', undefined))
    expect(screen.getByText('尚未配置 ACP 接入，请探测本机 CLI 或手动新增代理。')).toBeInTheDocument()
  })

  it('keeps ACP configuration out of unrelated connection categories', async () => {
    renderProvidersPage(`/w/${WORKSPACE_ID}/settings/providers?role=search`)
    await screen.findByRole('tab', { name: '搜索', selected: true })
    expect(screen.queryByText('ACP 接入', { exact: true })).not.toBeInTheDocument()
    expect(apiClient.get).not.toHaveBeenCalledWith('/acp/agents', expect.anything())
  })

  it('keeps all quick providers in one scrollable list without moving the selected card', async () => {
    const user = userEvent.setup()
    const modelType = CATALOG[0]
    vi.mocked(apiClient.get).mockImplementation(async (path: string) => {
      if (path === '/providers/catalog') return [
        ...CATALOG,
        { ...modelType, provider_type: 'anthropic_messages', label: 'Anthropic Messages', description: 'Messages protocol description' },
        { ...modelType, provider_type: 'github_copilot', label: 'GitHub Copilot', requires_base_url: false },
      ]
      if (path === '/providers/secret-store/status') return { available: true }
      return []
    })
    renderProvidersPage()
    await user.click(await screen.findByRole('button', { name: '添加连接' }))
    const dialog = within(screen.getByRole('dialog', { name: '添加连接' }))
    expect(dialog.queryByRole('button', { name: /全部厂商|收起厂商/ })).not.toBeInTheDocument()
    const grid = dialog.getByRole('group', { name: '快捷接入' })
    expect(grid).toHaveClass('overflow-y-auto', 'overscroll-y-contain')
    const vendors = within(grid)
    const cards = vendors.getAllByRole('button')
    expect(cards[8]).toHaveAccessibleName(/自定义连接/)
    expect(cards[8]).toBeEnabled()
    expect(vendors.getByRole('button', { name: /MiniMax/ })).toBeEnabled()
    const openRouter = vendors.getByRole('button', { name: /OpenRouter/ })
    expect(cards.indexOf(openRouter)).toBeGreaterThan(8)
    await user.click(openRouter)
    expect(openRouter).toHaveAttribute('aria-pressed', 'true')
    expect(vendors.getAllByRole('button')).toEqual(cards)
    expect(dialog.getByLabelText('显示名称')).toHaveValue('OpenRouter')
    expect(dialog.getByRole('combobox', { name: '协议类型' })).toHaveTextContent('Anthropic Messages')
    expect(dialog.getByLabelText(/^Base URL/)).toHaveValue('https://openrouter.ai/api')

    await user.click(dialog.getByRole('button', { name: /GitHub Copilot/ }))
    expect(dialog.getByLabelText(/^GitHub OAuth 凭据/)).toBeInTheDocument()
    expect(dialog.queryByLabelText(/^API Key/)).not.toBeInTheDocument()
  })

  it('saves editable preset fields and keeps headers when advanced settings are collapsed', async () => {
    const user = userEvent.setup()
    const post = vi.spyOn(apiClient, 'post').mockResolvedValue(buildProvider({ provider_type: 'openai_responses' }))
    renderProvidersPage()
    await user.click(await screen.findByRole('button', { name: '添加连接' }))
    const dialog = within(screen.getByRole('dialog', { name: '添加连接' }))
    await user.click(dialog.getByText('官方 Responses API', { exact: true }))
    const protocol = dialog.getByRole('combobox', { name: '协议类型' })
    expect(protocol).toHaveTextContent('OpenAI Responses')
    expect(dialog.getByLabelText(/^Base URL/)).toHaveValue('https://api.openai.com/v1')
    protocol.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('option', { name: 'OpenAI-compatible Chat' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    const name = dialog.getByLabelText('显示名称')
    await user.clear(name)
    await user.type(name, '测试连接')
    await user.type(dialog.getByLabelText(/^API Key/), 'test-key')
    expect(dialog.queryByLabelText(/^自定义请求头/)).not.toBeInTheDocument()
    const advanced = dialog.getByRole('button', { name: '高级配置' })
    await user.click(advanced)
    const headers = dialog.getByLabelText(/^自定义请求头/)
    await user.click(headers)
    await user.paste('{"X-Test":"value"}')
    await user.click(advanced)
    expect(advanced).toHaveAttribute('aria-expanded', 'false')
    await user.click(dialog.getByRole('button', { name: '保存并连接' }))
    await waitFor(() => expect(post).toHaveBeenCalledWith('/providers', expect.objectContaining({
      display_name: '测试连接', provider_type: 'openai_responses', base_url: 'https://api.openai.com/v1',
      api_key: 'test-key', capabilities: { brand_id: 'openai', extra_headers: { 'X-Test': 'value' } },
    }), expect.anything()))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '添加连接' })).not.toBeInTheDocument())
    expect(toast.success).toHaveBeenCalledWith('Provider 探测健康，已自动启用')
    post.mockRestore()
  })

  it('treats an empty catalog as an advisory and probes without enabling the connection', async () => {
    const user = userEvent.setup()
    const post = vi.spyOn(apiClient, 'post').mockResolvedValue({ status: 'empty', discovered_model_count: 0 })
    renderProvidersPage()
    await user.click(await screen.findByRole('button', { name: '展开 自定义兼容服务 连接详情' }))
    await user.click(screen.getByRole('button', { name: '检查连接' }))
    expect(post).toHaveBeenCalledWith('/providers/p-1/connectivity')
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('目录为空')))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('separates login credentials from API-key presets and labels unconnected drafts', async () => {
    const user = userEvent.setup()
    renderProvidersPage()
    await user.click(await screen.findByRole('button', { name: '添加连接' }))
    const dialog = within(screen.getByRole('dialog', { name: '添加连接' }))
    expect(dialog.getByRole('button', { name: '仅保存配置' })).toBeEnabled()
    await user.click(dialog.getByRole('button', { name: /Xiaomi MiMo/ }))
    await user.type(dialog.getByLabelText(/^API Key/), 'synthetic')
    await user.click(dialog.getByRole('button', { name: /ChatGPT/ }))
    expect(dialog.getByLabelText(/^Codex 凭据/)).toHaveValue('')
    expect(dialog.getByLabelText(/^Base URL/)).toBeDisabled()
    expect(dialog.getByLabelText(/^Base URL/)).not.toHaveValue('https://api.xiaomimimo.com/v1')
  })

  it('uses persistent checkboxes, removes mode toggle and details filler text, and updates the toolbar in-place', async () => {
    const user = userEvent.setup()
    renderProvidersPage()

    expect(await screen.findByText('自定义兼容服务')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '多选' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '退出多选' })).not.toBeInTheDocument()
    expect(screen.queryByText('连接详情与高级操作')).not.toBeInTheDocument()

    const toolbar = screen.getByRole('region', { name: '连接列表工具栏' })
    const selectAll = within(toolbar).getByRole('checkbox', { name: '全选当前列表' })
    expect(selectAll).toHaveAttribute('aria-checked', 'false')
    expect(within(toolbar).getByText('全选')).toBeInTheDocument()
    expect(within(toolbar).getByText('共 3 个 API 连接')).toBeInTheDocument()

    // Every visible row always has a checkbox.
    const row1Box = screen.getByRole('checkbox', { name: '选择供应商 自定义兼容服务' })
    const row2Box = screen.getByRole('checkbox', { name: '选择供应商 官方登录' })
    const row3Box = screen.getByRole('checkbox', { name: '选择供应商 章鱼' })
    expect(row1Box).not.toBeChecked()
    expect(row2Box).not.toBeChecked()
    expect(row3Box).not.toBeChecked()

    // Clicking a row checkbox selects only that row and switches toolbar to partial state without expanding details.
    await user.click(row1Box)
    expect(row1Box).toBeChecked()
    expect(selectAll).toHaveAttribute('aria-checked', 'mixed')
    expect(selectAll).toHaveAttribute('data-state', 'indeterminate')
    expect(selectAll.querySelector('.lucide-minus')).toBeInTheDocument()
    expect(within(toolbar).getByText('已选 1 项')).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: '取消选择' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: '启用' })).toBeDisabled()
    expect(within(toolbar).getByRole('button', { name: '停用' })).toBeEnabled()
    expect(within(toolbar).getByRole('button', { name: '删除' })).toBeEnabled()
    expect(screen.queryByText('sk-****1111')).not.toBeInTheDocument()
    expect(row1Box.closest('[role="listitem"]')).toHaveAttribute('data-selected', 'true')

    // Clicking the indeterminate select-all checkbox selects all visible filtered rows.
    await user.click(selectAll)
    expect(selectAll).toHaveAttribute('aria-checked', 'true')
    expect(within(toolbar).getByText('已选 3 项')).toBeInTheDocument()
    expect(row2Box).toBeChecked()
    expect(row3Box).toBeChecked()
    expect(within(toolbar).getByRole('button', { name: '启用' })).toBeEnabled()
    expect(within(toolbar).getByRole('button', { name: '停用' })).toBeEnabled()

    // Clicking 取消选择 resets back to unselected toolbar state.
    await user.click(within(toolbar).getByRole('button', { name: '取消选择' }))
    expect(selectAll).toHaveAttribute('aria-checked', 'false')
    expect(within(toolbar).getByText('共 3 个 API 连接')).toBeInTheDocument()
    expect(row1Box).not.toBeChecked()
  })

  it('scopes select-all to filtered search results and clears selection when switching category tabs', async () => {
    const user = userEvent.setup()
    renderProvidersPage()

    await screen.findByText('自定义兼容服务')
    const toolbar = screen.getByRole('region', { name: '连接列表工具栏' })

    await user.type(screen.getByRole('textbox', { name: '搜索供应商' }), '章鱼')
    expect(within(toolbar).getByText('共 1 个 API 连接')).toBeInTheDocument()

    await user.click(within(toolbar).getByRole('checkbox', { name: '全选当前列表' }))
    expect(within(toolbar).getByText('已选 1 项')).toBeInTheDocument()

    // Clearing search reveals all 3 items with 1 selected -> indeterminate.
    await user.click(screen.getByRole('button', { name: '清空搜索' }))
    expect(within(toolbar).getByRole('checkbox', { name: '全选当前列表' })).toHaveAttribute('aria-checked', 'mixed')
    expect(within(toolbar).getByText('已选 1 项')).toBeInTheDocument()

    // Switching category tab clears selection so hidden selections from another tab cannot be accidentally mutated.
    await user.click(screen.getByRole('tab', { name: '搜索' }))
    expect(within(toolbar).getByText('共 1 个连接')).toBeInTheDocument()
    expect(screen.getByText('Tavily')).toBeInTheDocument()
  })

  it('opens connection details from clicking the connection body or the right chevron without selecting the row', async () => {
    const user = userEvent.setup()
    renderProvidersPage()

    await screen.findByText('自定义兼容服务')
    const row1Box = screen.getByRole('checkbox', { name: '选择供应商 自定义兼容服务' })

    // Click connection body -> expands details, does not check box.
    await user.click(screen.getByRole('button', { name: /自定义兼容服务 OpenAI-compatible Chat/ }))
    expect(await screen.findByText('sk-****1111')).toBeInTheDocument()
    expect(row1Box).not.toBeChecked()

    // Click right chevron -> collapses details.
    await user.click(screen.getByRole('button', { name: '收起 自定义兼容服务 连接详情' }))
    expect(screen.queryByText('sk-****1111')).not.toBeInTheDocument()
    expect(row1Box).not.toBeChecked()

    // Click right chevron again -> expands details.
    await user.click(screen.getByRole('button', { name: '展开 自定义兼容服务 连接详情' }))
    expect(await screen.findByText('sk-****1111')).toBeInTheDocument()
  })

  it('executes batch enable, batch disable, and confirmed batch delete with toast feedback', async () => {
    const user = userEvent.setup()
    const patchSpy = vi.spyOn(apiClient, 'patch').mockImplementation(async (path: string, body) => {
      const id = path.split('/').pop()!
      const target = providerRows.find((row) => row.id === id)!
      Object.assign(target, body)
      return { ...target }
    })
    const deleteSpy = vi.spyOn(apiClient, 'delete').mockImplementation(async (path: string) => {
      const id = path.split('/').pop()!
      providerRows = providerRows.filter((row) => row.id !== id)
      return {}
    })

    renderProvidersPage()
    await screen.findByText('自定义兼容服务')
    const toolbar = screen.getByRole('region', { name: '连接列表工具栏' })

    await user.click(within(toolbar).getByRole('checkbox', { name: '全选当前列表' }))
    await user.click(within(toolbar).getByRole('button', { name: '启用' }))
    await waitFor(() => expect(patchSpy).toHaveBeenCalledWith('/providers/p-2', { enabled: true }, undefined))
    expect(toast.success).toHaveBeenCalledWith('已启用 1 个供应商')

    await user.click(within(toolbar).getByRole('button', { name: '停用' }))
    await waitFor(() => expect(patchSpy).toHaveBeenCalledWith('/providers/p-1', { enabled: false }, undefined))
    expect(toast.success).toHaveBeenCalledWith('已停用 3 个供应商')

    // Batch delete requires confirmation dialog before sending DELETE requests.
    await user.click(within(toolbar).getByRole('button', { name: '删除' }))
    const dialog = await screen.findByRole('alertdialog', { name: '删除选中的 3 个供应商实例？' })
    expect(deleteSpy).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: '删除 3 项' }))

    await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(3))
    expect(toast.success).toHaveBeenCalledWith('已删除 3 个供应商')
    await waitFor(() => expect(within(toolbar).getByText('共 0 个 API 连接')).toBeInTheDocument())
  })

  it('reports partial failure toast and isolates single-row enable toggle from selection or details', async () => {
    const user = userEvent.setup()
    const patchSpy = vi.spyOn(apiClient, 'patch').mockImplementation(async (path: string, body) => {
      if (path === '/providers/p-3') throw new Error('拒绝停用')
      const id = path.split('/').pop()!
      const target = providerRows.find((row) => row.id === id)!
      Object.assign(target, body)
      return { ...target }
    })

    renderProvidersPage()
    await screen.findByText('自定义兼容服务')

    const row2 = screen.getByRole('checkbox', { name: '选择供应商 官方登录' }).closest('[role="listitem"]')!
    await user.click(within(row2 as HTMLElement).getByRole('button', { name: '启用' }))
    await waitFor(() => expect(patchSpy).toHaveBeenCalledWith('/providers/p-2', expect.objectContaining({ enabled: true }), undefined))
    expect(screen.getByRole('checkbox', { name: '选择供应商 官方登录' })).not.toBeChecked()
    expect(screen.queryByText('sk-****2222')).not.toBeInTheDocument()

    const toolbar = screen.getByRole('region', { name: '连接列表工具栏' })
    await user.click(within(toolbar).getByRole('checkbox', { name: '全选当前列表' }))
    await user.click(within(toolbar).getByRole('button', { name: '停用' }))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('已停用 2 个供应商，1 个失败'))
  })
})
