import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/api/client'
import { authStore } from '@/api/auth-store'
import { TooltipProvider } from '@/components/ui/tooltip'
import { renderWithProviders } from '@/test/render'
import type { Provider, ProviderModelsResponse } from '@/types/providers'
import { ModelCapabilitiesDialog } from './provider-pages'

const authState = vi.hoisted(() => ({
  workspaceId: 'ws-a',
  workspaceName: '学习区 A',
  userId: 'user-a',
  effectivePermissions: ['workspace.manage'],
}))
vi.mock('@/features/auth/auth-context-value', () => ({ useAuth: () => authState }))

function buildProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'provider-a',
    workspace_id: 'ws-a',
    display_name: '测试供应商',
    provider_type: 'openai_compatible_chat',
    base_url: 'https://relay.invalid/v1',
    api_key_masked: 'sk-****',
    enabled: true,
    remote_capability: true,
    capabilities: {
      discovered_model_ids: ['gpt-5.4', 'gpt-5.4-mini'],
      model_states: { 'gpt-5.4': true, 'gpt-5.4-mini': false },
      default_model: 'gpt-5.4',
    },
    status: 'healthy',
    secret_status: 'active',
    secret_version: 1,
    secret_key_provider: 'environment',
    secret_key_version: 1,
    created_at: '2026-11-20T00:00:00Z',
    ...overrides,
  }
}

describe('ModelCapabilitiesDialog selection and discovery', () => {
  beforeEach(() => {
    authStore.setSession({ accessToken: 'test', userId: 'user-a', workspaceId: 'ws-a' })
    vi.restoreAllMocks()
    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      if (path === '/providers/catalog') return []
      if (path.endsWith('/balance-status')) {
        return { provider_id: 'provider-a', supported: false, state: 'unsupported', reason: 'not_applicable' }
      }
      throw new Error(`Unexpected GET ${path}`)
    })
  })

  function renderConfiguration(provider = buildProvider()) {
    const onClose = vi.fn()
    const onConfigureBalance = vi.fn()
    renderWithProviders(
      <TooltipProvider>
        <ModelCapabilitiesDialog
          modelId="gpt-5.4"
          models={{ provider_id: provider.id, status: 'persisted_discovery', models: [] }}
          onClose={onClose}
          onConfigureBalance={onConfigureBalance}
          onSaved={() => {}}
          onSetDefault={async () => {}}
          onStatesSaved={() => {}}
          provider={provider}
        />
      </TooltipProvider>,
    )
    return { onClose, onConfigureBalance }
  }

  it('reopens local Ollama in its saved format and only patches the protocol when switching back', async () => {
    const user = userEvent.setup()
    const provider = buildProvider({ provider_type: 'ollama', base_url: 'http://127.0.0.1:11434/v1',
      api_key_masked: null, secret_status: 'missing', capabilities: { model_protocol: 'openai_responses' } })
    vi.mocked(apiClient.get).mockImplementation(async path => path === '/providers/catalog' ? [
      { provider_type: 'ollama', label: 'Ollama', model_protocols: ['openai_compatible_chat', 'openai_responses'] },
      { provider_type: 'openai_responses', label: 'OpenAI Responses', requires_secret: true },
      { provider_type: 'openai_compatible_chat', label: 'OpenAI-compatible Chat', requires_secret: true },
      { provider_type: 'qwen', label: 'Qwen' },
    ].map(item => ({ role: 'model', create_allowed: true, ...item })) : { supported: false })
    const patch = vi.spyOn(apiClient, 'patch').mockResolvedValue(provider)
    const { onClose } = renderConfiguration(provider)
    const protocol = screen.getByLabelText('协议类型')
    await waitFor(() => expect(protocol).toHaveTextContent('OpenAI Responses'))
    protocol.focus()
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('option', { name: 'Qwen' })).not.toBeInTheDocument()
    await user.click(await screen.findByRole('option', { name: 'OpenAI-compatible Chat' }))
    await user.click(screen.getByRole('button', { name: '保存配置' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(patch).toHaveBeenCalledWith('/providers/provider-a', {
      model_protocol: 'openai_compatible_chat', base_url: provider.base_url, extra_headers: {},
    }, expect.anything())
  })

  it('blocks saving when connection URL is invalid and keeps unsaved sections on close', async () => {
    const { onClose } = renderConfiguration()
    const patch = vi.spyOn(apiClient, 'patch').mockResolvedValue({ states: { 'gpt-5.4': true, 'gpt-5.4-mini': true } })
    const post = vi.spyOn(apiClient, 'post')
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'invalid-url' } })
    fireEvent.change(screen.getByLabelText('Secret'), { target: { value: 'draft-secret' } })
    fireEvent.click(screen.getByRole('switch', { name: '启用模型 gpt-5.4-mini' }))
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))
    expect(patch).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Base URL')).toHaveValue('invalid-url')
    expect(screen.getByLabelText('Secret')).toHaveValue('draft-secret')
    fireEvent.click(screen.getByRole('button', { name: '关闭', exact: true }))
    expect(screen.getByText('尚未保存：模型开关、连接配置、Secret。')).toBeVisible()
  })

  it('saves connection and model switches together via the footer save button and keeps advanced balance behind its disclosure', async () => {
    const { onClose, onConfigureBalance } = renderConfiguration()
    const patch = vi.spyOn(apiClient, 'patch').mockImplementation(async (url) => {
      if (url === '/providers/provider-a/models') {
        return { states: { 'gpt-5.4': true, 'gpt-5.4-mini': true } }
      }
      return buildProvider()
    })
    expect(screen.queryByLabelText('请求头')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '配置余额查询' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存连接' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '更新密钥' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '高级余额配置' }))
    fireEvent.click(screen.getByRole('button', { name: '配置余额查询' }))
    expect(onConfigureBalance).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: /高级连接配置/ }))
    fireEvent.change(screen.getByLabelText('请求头'), { target: { value: '{"X-Test":"value"}' } })
    fireEvent.click(screen.getByRole('button', { name: /高级连接配置/ }))
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://changed.invalid/v1' } })
    fireEvent.click(screen.getByRole('switch', { name: '启用模型 gpt-5.4-mini' }))
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(patch).toHaveBeenCalledTimes(1)
    expect(patch).toHaveBeenCalledWith('/providers/provider-a', {
      base_url: 'https://changed.invalid/v1', extra_headers: { 'X-Test': 'value' }, model_states: { 'gpt-5.4-mini': true },
    }, expect.anything())
  })

  it('rotates only the Secret via the footer save button and closes directly after the update', async () => {
    const { onClose } = renderConfiguration()
    const post = vi.spyOn(apiClient, 'post').mockResolvedValue({})
    const patch = vi.spyOn(apiClient, 'patch').mockResolvedValue(buildProvider())
    fireEvent.change(screen.getByLabelText('Secret'), { target: { value: 'new-secret' } })
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(patch).toHaveBeenCalledWith('/providers/provider-a', { api_key: 'new-secret' }, expect.anything())
    expect(post).not.toHaveBeenCalled()
  })

  it('blocks discovery on connection drafts and retries the entire atomic patch after a failure', async () => {
    const { onClose } = renderConfiguration()
    const patch = vi.spyOn(apiClient, 'patch').mockRejectedValueOnce(new Error('写入失败')).mockResolvedValue(buildProvider())
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://new.invalid/v1' } })
    expect(screen.getByRole('button', { name: '刷新模型' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Secret'), { target: { value: 'new-secret' } })
    fireEvent.click(screen.getByRole('switch', { name: '启用模型 gpt-5.4-mini' }))
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))
    expect(await screen.findByText('写入失败')).toBeVisible()
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(patch.mock.calls[0]).toEqual(patch.mock.calls[1])
    expect(patch.mock.calls[0][1]).toEqual({ base_url: 'https://new.invalid/v1', extra_headers: {}, api_key: 'new-secret', model_states: { 'gpt-5.4-mini': true } })
  })

  it('leaves manually added models unchecked and supports enabling all in selection mode', async () => {
    const provider = buildProvider({
      capabilities: {
        discovered_model_ids: ['gpt-5.4', 'gpt-5.4-mini'],
        model_states: { 'gpt-5.4': false, 'gpt-5.4-mini': false },
      },
    })
    const initialModels: ProviderModelsResponse = {
      provider_id: provider.id,
      status: 'persisted_discovery',
      models: [
        { id: 'gpt-5.4', roles: ['llm'], streaming: true, remote: true, enabled: false },
        { id: 'gpt-5.4-mini', roles: ['llm'], streaming: true, remote: true, enabled: false },
      ],
    }

    vi.spyOn(apiClient, 'post').mockResolvedValue({
      provider_id: provider.id,
      models: [
        {
          provider_id: provider.id,
          model_id: 'custom-model-1',
          enabled: false,
          capabilities: { context_window_tokens: 128000 },
        },
      ],
    })
    const patchSpy = vi.spyOn(apiClient, 'patch').mockResolvedValue(buildProvider({
      capabilities: { model_states: {
        'gpt-5.4': true,
        'gpt-5.4-mini': true,
        'custom-model-1': true,
      },
      default_model: 'gpt-5.4' },
    }))

    const onStatesSaved = vi.fn()
    renderWithProviders(
      <TooltipProvider>
        <ModelCapabilitiesDialog
          modelId="gpt-5.4"
          models={initialModels}
          onClose={() => {}}
          onConfigureBalance={() => {}}
          onSaved={() => {}}
          onSetDefault={async () => {}}
          onStatesSaved={onStatesSaved}
          provider={provider}
        />
      </TooltipProvider>,
    )

    expect(screen.getByText('已启用 0 / 2 个模型')).toBeInTheDocument()

    expect(screen.queryByLabelText('批量添加模型')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '全部启用' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '添加模型' }))
    // 手动添加模型后默认未启用
    fireEvent.change(screen.getByLabelText('批量添加模型'), {
      target: { value: 'custom-model-1' },
    })
    fireEvent.click(screen.getByRole('button', { name: '手动添加' }))
    await screen.findByText('custom-model-1')
    expect(screen.getByText('已启用 0 / 3 个模型')).toBeInTheDocument()

    // 多选中的批量启用只改开关，不勾选批量删除的复选框。
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(screen.getByRole('button', { name: '全部启用' }))
    expect(screen.getByRole('checkbox', { name: '全选当前可见模型' })).not.toBeChecked()
    expect(screen.getByText('已启用 3 / 3 个模型')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))
    await waitFor(() => expect(onStatesSaved).toHaveBeenCalledOnce())
    expect(patchSpy).toHaveBeenCalledWith(
      '/providers/provider-a',
      {
        model_states: {
          'gpt-5.4': true,
          'gpt-5.4-mini': true,
          'custom-model-1': true,
        },
      },
      expect.anything(),
    )
  })

  it('sorts newly discovered models to the front, marks them 新增, and leaves them unchecked', async () => {
    const provider = buildProvider()
    const initialModels: ProviderModelsResponse = {
      provider_id: provider.id,
      status: 'persisted_discovery',
      models: [
        { id: 'gpt-5.4', roles: ['llm'], streaming: true, remote: true, enabled: true },
        { id: 'gpt-5.4-mini', roles: ['llm'], streaming: true, remote: true, enabled: false },
      ],
    }

    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      if (path === '/providers/catalog') return []
      if (path.endsWith('/balance-status')) {
        return { provider_id: 'provider-a', supported: false, state: 'unsupported', reason: 'not_applicable' }
      }
      if (path === '/providers/provider-a/models') {
        return {
          provider_id: 'provider-a',
          status: 'discovered',
          models: [
            { id: 'gpt-5.6-terra', roles: ['llm'], streaming: true, remote: true, enabled: false, is_new: true },
            { id: 'gpt-5.4', roles: ['llm'], streaming: true, remote: true, enabled: true, is_new: false },
            { id: 'gpt-5.4-mini', roles: ['llm'], streaming: true, remote: true, enabled: false, is_new: false },
          ],
        }
      }
      throw new Error(`Unexpected GET ${path}`)
    })

    renderWithProviders(
      <TooltipProvider>
        <ModelCapabilitiesDialog
          modelId="gpt-5.4"
          models={initialModels}
          onClose={() => {}}
          onConfigureBalance={() => {}}
          onSaved={() => {}}
          onSetDefault={async () => {}}
          onStatesSaved={() => {}}
          provider={provider}
        />
      </TooltipProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '刷新模型' }))

    await screen.findByText('新增')
    expect(screen.getByText('发现 1 个新增模型（已置顶，默认未启用）')).toBeInTheDocument()
    expect(screen.getByText('已启用 1 / 3 个模型')).toBeInTheDocument()

    // 验证置顶顺序与默认未启用状态
    const rows = [...document.body.querySelectorAll('.divide-y > div')]
    expect(rows.map((row) => row.querySelector('.font-mono')?.textContent)).toEqual([
      'gpt-5.6-terra',
      'gpt-5.4',
      'gpt-5.4-mini',
    ])
    const switches = screen.getAllByRole('switch')
    expect(switches[0]).toHaveAttribute('aria-checked', 'false')
    expect(switches[1]).toHaveAttribute('aria-checked', 'true')
    expect(switches[2]).toHaveAttribute('aria-checked', 'false')
  })
})
