import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ACPSessionBar } from './acp-session-bar'
import { ACPPermissionBanner } from './acp-permission-banner'
import { ACPSlashMenu } from './acp-slash-menu'
import { ACPToolContent } from './acp-tool-content'
import type { ACPAgent, ACPSessionBinding } from '@/api/acp'

vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ tx: (zh: string) => zh, locale: 'zh' }),
  tx: (zh: string) => zh,
  getLocale: () => 'zh',
}))

const agent: ACPAgent = {
  id: 'agent-agy',
  workspace_id: 'ws-1',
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
  launch_status: 'approved',
  launch_spec_hash: 'h',
  launch_approved_by: 'u1',
  launch_approved_at: null,
  capabilities_json: {},
  last_error: null,
  last_probed_at: null,
  created_at: '2026-12-21T00:00:00Z',
  updated_at: '2026-12-21T00:00:00Z',
}

const binding: ACPSessionBinding = {
  id: 'b-1',
  workspace_id: 'ws-1',
  chat_session_id: 'chat-1',
  acp_agent_id: 'agent-agy',
  external_session_id: 'ext-1',
  cwd: 'C:\\Users\\Peyton\\gits\\LearnGraph',
  current_mode: 'default',
  current_model: 'gemini-4-neon',
  modes_json: {
    currentModeId: 'default',
    availableModes: [{ id: 'default', name: 'Default' }],
  },
  models_json: {},
  config_options_json: [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: 'gemini-4-neon',
      options: [
        { value: 'gemini-4-neon', name: 'Gemini Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
      ],
    },
    {
      id: 'mode',
      name: 'Mode',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ],
  available_commands_json: [
    { name: 'compact', description: 'Compact history' },
    { name: 'goal', description: 'Run goal' },
  ],
  usage_json: { used: 250000, size: 1000000 },
  status: 'active',
  created_at: '2026-12-21T00:00:00Z',
  updated_at: '2026-12-21T00:00:00Z',
}

describe('ACP Zed-style UI components', () => {
  it('renders ACPSessionBar controls, usage percentage, and stop button', () => {
    const onUpdateConfig = vi.fn()
    const onDetach = vi.fn()
    const onCancel = vi.fn()

    render(
      <ACPSessionBar
        agents={[agent]}
        binding={binding}
        isStreaming={true}
        attaching={false}
        error={null}
        onSelectAgent={vi.fn()}
        onDetach={onDetach}
        onUpdateConfig={onUpdateConfig}
        onCancel={onCancel}
      />,
    )

    expect(screen.getByRole('option', { name: 'LearnGraph' })).toBeInTheDocument()
    expect(screen.getByTitle(binding.cwd)).toHaveTextContent('LearnGraph')
    expect(screen.getByText('25%')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('switches config options when not streaming', () => {
    const onUpdateConfig = vi.fn()
    render(
      <ACPSessionBar
        agents={[agent]}
        binding={binding}
        isStreaming={false}
        attaching={false}
        error={null}
        onSelectAgent={vi.fn()}
        onDetach={vi.fn()}
        onUpdateConfig={onUpdateConfig}
        onCancel={vi.fn()}
      />,
    )

    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gemini-4-carbon' } })
    expect(onUpdateConfig).toHaveBeenCalledWith({ config_id: 'model', value: 'gemini-4-carbon' })

    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'plan' } })
    expect(onUpdateConfig).toHaveBeenCalledWith({ config_id: 'mode', value: 'plan' })
  })

  it('resolves pending permissions via ACPPermissionBanner', () => {
    const onResolve = vi.fn()
    render(
      <ACPPermissionBanner
        permissions={[
          {
            session_id: 'chat-1',
            request_id: 'req-1',
            tool_call: { title: 'Write README.md', kind: 'edit' },
            options: [
              { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'reject_once', kind: 'reject_once', name: 'Deny' },
            ],
          },
        ]}
        onResolve={onResolve}
      />,
    )

    expect(screen.getByText('Write README.md')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
    expect(onResolve).toHaveBeenCalledWith('req-1', 'selected', 'allow_once')
  })

  it('filters and selects slash commands in ACPSlashMenu', () => {
    const onSelect = vi.fn()
    render(
      <ACPSlashMenu
        query="/co"
        commands={binding.available_commands_json}
        onSelect={onSelect}
      />,
    )

    expect(screen.getByText('/compact')).toBeInTheDocument()
    expect(screen.queryByText('/goal')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('option'))
    expect(onSelect).toHaveBeenCalledWith('compact')
  })

  it('edits and commits cwd inline in ACPSessionBar', () => {
    const onChangeCwd = vi.fn()
    render(
      <ACPSessionBar
        agents={[agent]}
        binding={binding}
        isStreaming={false}
        attaching={false}
        error={null}
        onSelectAgent={vi.fn()}
        onDetach={vi.fn()}
        onUpdateConfig={vi.fn()}
        onChangeCwd={onChangeCwd}
        onCancel={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTitle(binding.cwd))
    const input = screen.getByLabelText('工作目录')
    fireEvent.change(input, { target: { value: 'C:\\Projects\\Demo' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChangeCwd).toHaveBeenCalledWith('C:\\Projects\\Demo')
  })

  it('renders locations, diff, and terminal blocks in ACPToolContent', () => {
    render(
      <ACPToolContent
        data={{
          locations: [{ path: 'src/app.ts', line: 10 }],
          content: [
            { type: 'diff', path: 'src/app.ts', oldText: 'const a = 1', newText: 'const a = 2' },
            { type: 'terminal', terminalId: 'term-42', output: 'tests passed' },
          ],
        }}
      />,
    )

    expect(screen.getByText('src/app.ts:10')).toBeInTheDocument()
    expect(screen.getByText('-const a = 1')).toBeInTheDocument()
    expect(screen.getByText('+const a = 2')).toBeInTheDocument()
    expect(screen.getByText('term-42')).toBeInTheDocument()
    expect(screen.getByText('tests passed')).toBeInTheDocument()
  })

  it('shows connecting status and selected agent while attaching', () => {
    render(
      <ACPSessionBar
        agents={[agent]}
        binding={null}
        isStreaming={false}
        attaching={true}
        attachingAgentId={agent.id}
        error={null}
        onSelectAgent={vi.fn()}
        onDetach={vi.fn()}
        onUpdateConfig={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    const select = screen.getByLabelText('会话引擎') as HTMLSelectElement
    expect(select.disabled).toBe(true)
    expect(select.value).toBe(agent.id)
    expect(screen.getByRole('status')).toHaveTextContent('连接中…')
  })
})
