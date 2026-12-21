import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACPAgentsSettings } from './acp-agents-settings'
import * as acpApi from '@/api/acp'
import { apiClient } from '@/api/client'
import { workspaceQueryKey } from '@/lib/query-keys'

vi.mock('@/features/auth/auth-context-value', () => ({
  useAuth: () => ({ workspaceId: 'ws-test' }),
}))

vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ tx: (zh: string) => zh, locale: 'zh' }),
  tx: (zh: string) => zh,
  getLocale: () => 'zh',
}))

const baseAgent: acpApi.ACPAgent = {
  id: 'agent-1',
  workspace_id: 'ws-test',
  agent_key: 'agy',
  display_name: 'Antigravity CLI (agy)',
  transport: 'stdio',
  command: ['agy'],
  args: ['acp', '--stdio'],
  env_keys: [],
  default_cwd: null,
  enabled: true,
  inject_learngraph_mcp: true,
  passthrough_external_mcp: false,
  launch_status: 'unapproved',
  launch_spec_hash: 'hash-1',
  launch_approved_by: null,
  launch_approved_at: null,
  capabilities_json: {
    agent_info: { name: 'Antigravity ACP Server', version: '1.6.1' },
    agent_capabilities: { mcpCapabilities: { http: true } },
  },
  last_error: null,
  last_probed_at: null,
  created_at: '2026-12-21T00:00:00Z',
  updated_at: '2026-12-21T00:00:00Z',
}

function renderWithClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const result = render(
    <QueryClientProvider client={client}>
      <ACPAgentsSettings />
    </QueryClientProvider>,
  )
  return { ...result, queryClient: client }
}

describe('ACPAgentsSettings', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('detects local agy, approves, and toggles MCP injection', async () => {
    vi.spyOn(acpApi, 'listACPAgents').mockResolvedValue([baseAgent])
    vi.spyOn(acpApi, 'detectLocalACPAgents').mockResolvedValue([
      {
        agent_key: 'agy',
        display_name: 'Antigravity CLI (agy)',
        command: ['agy'],
        args: ['acp', '--stdio'],
        executable_path: 'C:\\agy.exe',
        transport: 'stdio',
      },
    ])
    const approveSpy = vi.spyOn(acpApi, 'approveACPAgent').mockResolvedValue({
      ...baseAgent,
      launch_status: 'approved',
    })
    const updateSpy = vi.spyOn(acpApi, 'updateACPAgent').mockResolvedValue({
      ...baseAgent,
      passthrough_external_mcp: true,
    })

    renderWithClient()
    expect(await screen.findByText('Antigravity CLI (agy)')).toBeInTheDocument()
    expect(screen.getByText('HTTP MCP')).toBeInTheDocument()
    expect(screen.getByText('未审批')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '探测本机CLI' }))
    await waitFor(() => {
      expect(screen.getByText('检测到1个本机代理')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: '审批' }))
    await waitFor(() => {
      expect(approveSpy).toHaveBeenCalledWith('agent-1')
    })

    const switches = screen.getAllByRole('switch')
    fireEvent.click(switches[1])
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith('agent-1', { passthrough_external_mcp: true })
    })
  })

  it('requires approval and enabling before models can be fetched', async () => {
    vi.spyOn(acpApi, 'listACPAgents').mockResolvedValue([baseAgent, {
      ...baseAgent, id: 'agent-disabled', display_name: 'Disabled ACP', launch_status: 'approved', enabled: false,
    }])
    const get = vi.spyOn(apiClient, 'get')
    renderWithClient()
    await screen.findByText(baseAgent.display_name)
    expect(screen.getAllByRole('button', { name: '获取模型' })).toHaveLength(2)
    for (const button of screen.getAllByRole('button', { name: '获取模型' })) expect(button).toBeDisabled()
    expect(get).not.toHaveBeenCalled()
  })

  it('fetches actual models on demand and refreshes the shared agent catalog', async () => {
    const agent = { ...baseAgent, launch_status: 'approved' }
    const catalog = { agent_id: agent.id, current_model: 'model-real', models: [{ id: 'model-real', name: 'Real model' }] }
    const list = vi.spyOn(acpApi, 'listACPAgents').mockResolvedValue([agent])
    let finishFetch!: (value: typeof catalog) => void
    const get = vi.spyOn(apiClient, 'get').mockImplementation(() => new Promise(resolve => { finishFetch = resolve }))
    const { queryClient } = renderWithClient()
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    await screen.findByText(agent.display_name)
    expect(get).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '获取模型' }))
    await waitFor(() => expect(get).toHaveBeenCalledWith('/acp/agents/agent-1/models', { noRetry: true }))
    expect(screen.getByRole('button', { name: '正在获取…' })).toBeDisabled()
    list.mockResolvedValue([{ ...agent, capabilities_json: { ...agent.capabilities_json, session_models: catalog } }])
    finishFetch(catalog)
    expect(await screen.findByText('Real model')).toBeInTheDocument()
    expect(screen.getByText('model-real')).toBeInTheDocument()
    expect(screen.getByText('代理当前模型')).toBeInTheDocument()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: workspaceQueryKey('ws-test', 'acp-agents') })
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    expect(queryClient.getQueryData<acpApi.ACPAgent[]>(workspaceQueryKey('ws-test', 'acp-agents'))?.[0].capabilities_json.session_models).toEqual(catalog)
  })

  it('shows an empty catalog without inventing a default model', async () => {
    const agent = { ...baseAgent, launch_status: 'approved' }
    const catalog = { agent_id: agent.id, current_model: null, models: [] }
    const list = vi.spyOn(acpApi, 'listACPAgents').mockResolvedValue([agent])
    vi.spyOn(apiClient, 'get').mockResolvedValue(catalog)
    renderWithClient()
    await screen.findByText(agent.display_name)
    list.mockResolvedValue([{ ...agent, capabilities_json: { ...agent.capabilities_json, session_models: catalog } }])
    fireEvent.click(screen.getByRole('button', { name: '获取模型' }))
    expect(await screen.findByText('代理未返回可选择的模型，请检查代理配置后重试。')).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: '可用模型' })).not.toBeInTheDocument()
    expect(screen.queryByText('代理当前模型')).not.toBeInTheDocument()
  })

  it('shows cached models after re-entry and retains them with a clear error on refresh failure', async () => {
    vi.spyOn(acpApi, 'listACPAgents').mockResolvedValue([{
      ...baseAgent, launch_status: 'approved', capabilities_json: {
        ...baseAgent.capabilities_json, session_models: { current_model: 'previous-model', models: [{ id: 'previous-model', name: 'Previous model' }] },
      },
    }])
    const get = vi.spyOn(apiClient, 'get').mockRejectedValue(new Error('Agent unavailable'))
    renderWithClient()
    expect(await screen.findByText('Previous model')).toBeInTheDocument()
    expect(get).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '获取模型' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('获取模型失败：Agent unavailable')
    expect(screen.getByText('以下为上次获取的模型。')).toBeInTheDocument()
    expect(screen.getByText('Previous model')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '获取模型' })).toBeEnabled()
  })

  it('surfaces connection-list failures instead of claiming that no agents are configured', async () => {
    vi.spyOn(acpApi, 'listACPAgents').mockRejectedValue(new Error('Access denied'))
    renderWithClient()
    expect(await screen.findByRole('alert')).toHaveTextContent('Access denied')
    expect(screen.queryByText('尚未配置 ACP 接入，请探测本机 CLI 或手动新增代理。')).not.toBeInTheDocument()
  })
})
