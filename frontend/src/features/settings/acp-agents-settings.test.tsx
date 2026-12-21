import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ACPAgentsSettings } from './acp-agents-settings'
import * as acpApi from '@/api/acp'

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
  return render(
    <QueryClientProvider client={client}>
      <ACPAgentsSettings />
    </QueryClientProvider>,
  )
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
})
