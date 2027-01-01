import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { apiClient } from '@/api/client'
import { toast } from '@/lib/notifications'
import { ChannelHubPage } from './channel-hub-page'
import { workspaceQueryKey } from '@/lib/query-keys'
import { LIVING_AGENT_EXPERIMENT_KEY } from '@/lib/workspace-settings'

vi.mock('@/features/auth/auth-context-value', () => ({
  useAuth: () => ({ workspaceId: 'ws-1', user: { id: 'u-1', username: 'alice' } }),
}))

vi.mock('@/features/settings/im-channels-settings', () => ({
  IMChannelsSettings: () => <div data-testid="mock-im-settings">IM Settings</div>,
}))

function renderHub(initialPath = '/w/ws-1/channels') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  queryClient.setQueryDefaults(workspaceQueryKey('ws-1', 'settings'), { staleTime: Infinity })
  queryClient.setQueryData(workspaceQueryKey('ws-1', 'settings'), [{ key: LIVING_AGENT_EXPERIMENT_KEY, value: true }])
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route element={<ChannelHubPage />} path="/w/:workspaceId/channels" />
          <Route element={<ChannelHubPage />} path="/w/:workspaceId/channels/:conversationId" />
          <Route element={<div>Chat Target</div>} path="/w/:workspaceId/chat/:sessionId" />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function mockModelPreferences() {
  const conversations = [
    { id: 'wx-model', platform: 'wechat', title: '模型测试微信', bound: true, can_send: true, preferred_provider_id: null as string | null, preferred_model_id: null as string | null },
    { id: 'fs-model', platform: 'feishu', title: '模型测试飞书', bound: true, can_send: true, preferred_provider_id: null as string | null, preferred_model_id: null as string | null },
  ]
  vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
    if (path === '/im/hub/conversations') return { conversations: conversations.map((conversation) => ({ ...conversation })) }
    if (path.startsWith('/im/hub/conversations/')) return { conversation_id: path.split('/')[4], messages: [] }
    if (path === '/providers') return [{
      id: 'model-provider', display_name: 'Test Provider', provider_type: 'openai_compatible_chat',
      enabled: true, remote_capability: true, capabilities: { discovered_model_ids: ['model-alpha', 'model-beta'] },
    }]
    if (path === '/providers/model-provider/models') return {
      provider_id: 'model-provider', status: 'ok', models: ['model-alpha', 'model-beta'].map((id) => ({ id, enabled: true, roles: ['llm'] })),
    }
    return []
  })
  const save = async (path: string, body?: unknown) => {
    const conversation = conversations.find((item) => path === '/im/hub/conversations/' + item.id + '/model')!
    const selection = body as { provider_id: string | null; model_id: string | null }
    conversation.preferred_provider_id = selection.provider_id
    conversation.preferred_model_id = selection.model_id
    return { preferred_provider_id: selection.provider_id, preferred_model_id: selection.model_id }
  }
  const patch = vi.spyOn(apiClient, 'patch').mockImplementation(save)
  return { conversations, patch, save }
}

describe('ChannelHubPage', () => {
  it.each(['wechat', 'feishu'])('shows %s direct messages before the request completes and keeps the accepted response visible', async (platform) => {
    const user = userEvent.setup()
    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      if (path === '/im/hub/conversations') return { conversations: [{ id: 'conv', platform, title: '测试渠道', can_send: true, bound: true }] }
      if (path.startsWith('/im/hub/conversations/')) return { conversation_id: 'conv', messages: [] }
      return []
    })
    let finish!: (value: unknown) => void
    vi.spyOn(apiClient, 'post').mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    renderHub()
    await screen.findByTestId('channel-composer')
    await user.click(screen.getByRole('button', { name: /AI 处理后发送/ }))
    await user.click(screen.getByText('直接发送', { exact: true }))
    await user.type(screen.getByPlaceholderText(`直接发送消息到${platform === 'wechat' ? '微信' : '飞书'}…`), '即时显示测试')
    await user.click(screen.getByRole('button', { name: '发送', exact: true }))
    expect(await screen.findByText('即时显示测试', { exact: true, selector: 'span' })).toBeInTheDocument()
    expect(screen.getByText('排队中')).toBeInTheDocument()
    finish({ ok: true, partial: false, mode: 'direct', message: {
      id: 'accepted', conversation_id: 'conv', direction: 'outbound', sender_role: 'operator',
      text: '即时显示测试', source_kind: 'direct_send', delivery_status: 'accepted', parts: [], created_at: new Date().toISOString(),
    } })
    expect(await screen.findByText('平台已接受')).toBeInTheDocument()
    expect(screen.queryByText('排队中')).not.toBeInTheDocument()
  })

  beforeEach(() => {
    vi.restoreAllMocks()
    Element.prototype.scrollIntoView = vi.fn()
  })

  it('persists model selection immediately and restores each conversation and the default after remount', async () => {
    const user = userEvent.setup()
    const { patch } = mockModelPreferences()
    let hub = renderHub('/w/ws-1/channels/wx-model')
    const picker = () => screen.getByRole('button', { name: '选择渠道对话模型' })
    await waitFor(() => expect(picker()).toBeEnabled())
    await user.click(picker())
    await user.click(await screen.findByRole('menuitemradio', { name: /model-beta/ }))
    await waitFor(() => expect(picker()).toHaveTextContent('model-beta'))
    expect(patch).toHaveBeenLastCalledWith('/im/hub/conversations/wx-model/model', { provider_id: 'model-provider', model_id: 'model-beta' }, undefined)
    await user.click(screen.getByText('模型测试飞书', { exact: true }))
    expect(picker()).toHaveTextContent('默认模型')
    await user.click(picker())
    await user.click(await screen.findByRole('menuitemradio', { name: /model-alpha/ }))
    await waitFor(() => expect(picker()).toHaveTextContent('model-alpha'))
    hub.unmount()
    hub = renderHub('/w/ws-1/channels/wx-model')
    await waitFor(() => expect(picker()).toHaveTextContent('model-beta'))
    await waitFor(() => expect(picker()).toBeEnabled())
    await user.click(picker())
    await user.click(await screen.findByRole('menuitem', { name: '默认模型', exact: true }))
    await waitFor(() => expect(picker()).toHaveTextContent('默认模型'))
    expect(patch).toHaveBeenLastCalledWith('/im/hub/conversations/wx-model/model', { provider_id: null, model_id: null }, undefined)
    hub.unmount()
    renderHub('/w/ws-1/channels/wx-model')
    await waitFor(() => expect(picker()).toBeEnabled())
    expect(picker()).toHaveTextContent('默认模型')
    await user.click(screen.getByText('模型测试飞书', { exact: true }))
    expect(picker()).toHaveTextContent('model-alpha')
  }, 15_000)

  it('keeps the saved model on a failed save and allows retry', async () => {
    const user = userEvent.setup()
    const { patch, conversations } = mockModelPreferences()
    conversations[0].preferred_provider_id = 'model-provider'
    conversations[0].preferred_model_id = 'model-alpha'
    const error = vi.spyOn(toast, 'error')
    patch.mockRejectedValueOnce(new Error('database unavailable'))
    renderHub('/w/ws-1/channels/wx-model')
    const picker = await screen.findByRole('button', { name: '选择渠道对话模型' })
    await user.click(picker)
    await user.click(await screen.findByRole('menuitemradio', { name: /model-beta/ }))
    await waitFor(() => expect(error).toHaveBeenCalledWith('模型选择保存失败，请重试'))
    expect(picker).toHaveTextContent('model-alpha')
    await user.click(picker)
    await user.click(await screen.findByRole('menuitemradio', { name: /model-beta/ }))
    await waitFor(() => expect(picker).toHaveTextContent('model-beta'))
  })

  it('applies a delayed save to its original conversation after switching channels', async () => {
    const user = userEvent.setup()
    const { patch, save } = mockModelPreferences()
    let finish!: () => Promise<void>
    patch.mockImplementationOnce((path, body) => new Promise((resolve) => {
      finish = async () => resolve(await save(path, body))
    }))
    renderHub('/w/ws-1/channels/wx-model')
    const picker = () => screen.getByRole('button', { name: '选择渠道对话模型' })
    await waitFor(() => expect(picker()).toBeEnabled())
    await user.click(picker())
    await user.click(await screen.findByRole('menuitemradio', { name: /model-beta/ }))
    await waitFor(() => expect(picker()).toBeDisabled())
    expect(screen.getByPlaceholderText(/输入任务，让 AI 处理并发送到微信/)).toBeDisabled()
    await user.click(screen.getByText('模型测试飞书', { exact: true }))
    await finish()
    await waitFor(() => expect(picker()).toBeEnabled())
    expect(picker()).toHaveTextContent('默认模型')
    await user.click(screen.getByText('模型测试微信', { exact: true }))
    expect(picker()).toHaveTextContent('model-beta')
  })

  it('confirms deletion, preserves the row on failure, and selects the remaining conversation on success', async () => {
    const user = userEvent.setup()
    let conversations = [
      { id: 'old-feishu', platform: 'feishu', title: '飞书旧会话', bound: false },
      { id: 'wechat', platform: 'wechat', title: '微信会话', bound: true },
    ]
    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      if (path === '/im/hub/conversations') {
        return { personal_workspace: true, durable_queue_enabled: true, conversations }
      }
      if (path.startsWith('/im/hub/conversations/')) {
        return { conversation_id: path.split('/')[4], messages: [] }
      }
      return []
    })
    const deleteRequest = vi.spyOn(apiClient, 'delete')
      .mockRejectedValueOnce(new Error('删除失败'))
      .mockImplementationOnce(async () => {
        conversations = conversations.filter((conv) => conv.id !== 'old-feishu')
        return { ok: true }
      })

    renderHub('/w/ws-1/channels/old-feishu')
    const deleteButton = await screen.findByRole('button', { name: '删除会话 飞书旧会话' })
    await user.click(deleteButton)
    expect(screen.getByRole('alertdialog')).toHaveTextContent('飞书旧会话')
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(deleteRequest).not.toHaveBeenCalled()
    expect(deleteButton).toHaveFocus()

    await user.click(deleteButton)
    await user.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '确认删除' })).toBeEnabled())
    expect(deleteRequest).toHaveBeenCalledWith('/im/hub/conversations/old-feishu', undefined)

    await user.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(deleteButton).not.toBeInTheDocument())
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByTestId('channel-conversation-title')).toHaveTextContent('微信会话')
  })

  it('starts batch selection empty and only deletes the confirmed selection', async () => {
    const user = userEvent.setup()
    const conversations = [
      { id: 'first', platform: 'feishu', title: '飞书会话', bound: false },
      { id: 'second', platform: 'wechat', title: '微信会话', bound: true },
    ]
    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      if (path === '/im/hub/conversations') return { conversations }
      if (path.startsWith('/im/hub/conversations/')) return { messages: [] }
      return []
    })
    const deleteRequest = vi.spyOn(apiClient, 'delete').mockImplementation(async (path) => {
      if (path.endsWith('/second')) throw new Error('删除失败')
      conversations.shift()
      return { ok: true }
    })

    renderHub()
    const enter = await screen.findByRole('button', { name: '多选', exact: true })
    await user.click(enter)
    const selectAll = screen.getByRole('checkbox', { name: '全选渠道会话' })
    const first = screen.getByRole('checkbox', { name: '选择渠道会话 飞书会话' })
    const second = screen.getByRole('checkbox', { name: '选择渠道会话 微信会话' })
    expect(first).not.toBeChecked()
    expect(second).not.toBeChecked()
    await user.click(selectAll)
    expect(first).toBeChecked()
    expect(second).toBeChecked()
    const deleteButton = screen.getByRole('button', { name: '删除', exact: true })
    await user.click(deleteButton)
    expect(screen.getByRole('alertdialog')).toHaveTextContent('2 个渠道会话')
    await user.click(screen.getByRole('button', { name: '取消', exact: true }))
    expect(deleteRequest).not.toHaveBeenCalled()
    await user.click(deleteButton)
    await user.click(screen.getByRole('button', { name: '确认删除', exact: true }))
    await waitFor(() => expect(first).not.toBeInTheDocument())
    expect(deleteRequest).toHaveBeenCalledTimes(2)
    expect(second).toBeChecked()
    await user.click(screen.getByRole('button', { name: '退出多选', exact: true }))
    await user.click(enter)
    expect(screen.getByRole('checkbox', { name: '选择渠道会话 微信会话' })).not.toBeChecked()
  })

  it('renders channel list, ledger messages with source attribution, dual-mode send, and retry', async () => {
    const user = userEvent.setup()

    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      if (path === '/living-agent/identities') {
        return [
          {
            id: 'cat-tuanzi',
            identity_name: '团子',
            avatar_color: 'amber',
            is_default: true,
            user_callname: '主人',
            relationship_mode: 'pet',
            persona_archetype: 'mischievous',
            companion_style: 'humorous',
            bio_text: '主动探索、日常陪伴、幽默毒舌',
            enabled: true,
            current_status: 'resting',
            bound_channels: ['wechat'],
          },
          {
            id: 'cat-momo',
            identity_name: '墨墨',
            avatar_color: 'violet',
            is_default: false,
            user_callname: '同学',
            relationship_mode: 'friend',
            persona_archetype: 'gentle_observer',
            companion_style: 'gentle',
            bio_text: '稳重、理性、幽默',
            enabled: true,
            current_status: 'resting',
            bound_channels: [],
          },
        ]
      }
      if (path === '/im/hub/conversations') {
        return {
          personal_workspace: true,
          durable_queue_enabled: true,
          conversations: [
            {
              id: 'conv-wx',
              platform: 'wechat',
              title: '微信 · 学习助手',
              connection: 'wechat:bot1',
              external_conversation_id: 'wx_alice',
              agent_identity_id: 'cat-tuanzi',
              agent_identity: {
                id: 'cat-tuanzi',
                identity_name: '团子',
                avatar_color: 'amber',
                persona_archetype: 'mischievous',
                companion_style: 'humorous',
                bio_text: '主动探索、日常陪伴、幽默毒舌',
                enabled: true,
              },
              configured: true,
              bound: true,
              connected: true,
              connection_status: 'connected',
              session_expired: false,
              can_send: true,
              can_send_reason: null,
              has_context_token: true,
              last_error: null,
              default_session_id: 'sess-wx-default',
              preferred_provider_id: null,
              preferred_model_id: null,
              active_reply_in_progress: false,
              last_message_at: '2026-11-28T14:20:00Z',
              last_message_preview: '这是你今天的 Java 学习路线。',
              message_count: 2,
            },
          ],
        }
      }
      if (path.startsWith('/im/hub/conversations/conv-wx/messages')) {
        return {
          conversation_id: 'conv-wx',
          platform: 'wechat',
          title: '微信 · 学习助手',
          default_session_id: 'sess-wx-default',
          messages: [
            {
              id: 'm-1',
              conversation_id: 'conv-wx',
              direction: 'inbound',
              sender_role: 'user',
              external_message_id: 'ext-1',
              source_kind: 'channel_chat',
              source_session_id: 'sess-wx-default',
              source_session_exists: true,
              source_message_id: null,
              source_title: '微信 · 学习助手',
              text: '帮我看看杭州的天气',
              reply_to_message_id: null,
              reply_to_preview: null,
              delivery_status: 'delivered',
              error_code: null,
              error_message: null,
              retry_count: 0,
              platform_receipt: null,
              can_retry: false,
              created_at: '2026-11-28T14:18:00Z',
              updated_at: '2026-11-28T14:18:00Z',
              parts: [],
            },
            {
              id: 'm-2',
              conversation_id: 'conv-wx',
              direction: 'outbound',
              sender_role: 'assistant',
              external_message_id: 'ext-2',
              source_kind: 'agent_session',
              source_session_id: 'sess-java',
              source_session_exists: true,
              source_message_id: 'am-1',
              source_title: 'Java 学习会话',
              text: '这是你今天的 Java 学习路线。',
              reply_to_message_id: null,
              reply_to_preview: null,
              delivery_status: 'partial_failed',
              error_code: 'wechat_upload_failed',
              error_message: '上传超时',
              retry_count: 0,
              platform_receipt: 'rcpt-1',
              can_retry: true,
              created_at: '2026-11-28T14:20:00Z',
              updated_at: '2026-11-28T14:20:00Z',
              parts: [
                {
                  id: 'p-1',
                  ordinal: 0,
                  part_type: 'file',
                  file_id: 'file-1',
                  filename: 'Java 学习路线.pdf',
                  mime_type: 'application/pdf',
                  payload: null,
                  delivery_status: 'failed',
                  external_item_id: null,
                  error_message: '上传超时',
                },
              ],
            },
          ],
        }
      }
      throw new Error(`Unexpected GET ${path}`)
    })

    const postSpy = vi.spyOn(apiClient, 'post').mockImplementation(async (path: string) => {
      if (path === '/im/hub/messages/m-2/retry') {
        return { ok: true, partial: false, message: null }
      }
      if (path === '/im/hub/conversations/conv-wx/send') {
        return { mode: 'direct', ok: true, partial: false, message: null }
      }
      throw new Error(`Unexpected POST ${path}`)
    })

    renderHub()

    expect(await screen.findByTestId('channel-item-wechat')).toBeInTheDocument()
    expect(await screen.findByText('帮我看看杭州的天气')).toBeInTheDocument()
    expect(screen.getByText('Java 学习路线.pdf')).toBeInTheDocument()
    expect(screen.getByText('部分失败')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '添加渠道' })).not.toBeInTheDocument()

    const sourceLink = screen.getByTestId('channel-source-link')
    expect(sourceLink).toHaveTextContent('来自会话 · Java 学习会话')
    expect(sourceLink).toHaveAttribute('href', '/w/ws-1/chat/sess-java?message=am-1')

    // Retry failed message (button on failed attachment or status row)
    const retryButtons = screen.getAllByRole('button', { name: '重试' })
    await user.click(retryButtons[0])
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith('/im/hub/messages/m-2/retry', {}, undefined)
    })

    // Switch to direct send mode via compact bottom dropdown and send a message
    await user.click(screen.getByTestId('channel-mode-trigger'))
    await user.click(screen.getByTestId('channel-mode-direct'))
    const textarea = screen.getByPlaceholderText(/直接发送消息到微信/)
    await user.type(textarea, '晚上记得复习并发编程')
    await user.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/im/hub/conversations/conv-wx/send',
        expect.objectContaining({
          mode: 'direct',
          text: '晚上记得复习并发编程',
        }),
        undefined,
      )
    })
  })

  it('shows structured fallback card without broken img when image preview fails while delivery is accepted', async () => {
    vi.spyOn(apiClient, 'getBlob').mockRejectedValue(new Error('404 not found'))
    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      if (path === '/im/hub/conversations') {
        return {
          personal_workspace: true,
          durable_queue_enabled: true,
          conversations: [
            {
              id: 'conv-fs',
              platform: 'feishu',
              title: '飞书 · 学习助手',
              connection: 'feishu:bot1',
              external_conversation_id: 'ou_1',
              configured: true,
              bound: true,
              connected: true,
              connection_status: 'connected',
              session_expired: false,
              can_send: true,
              can_send_reason: null,
              has_context_token: true,
              last_error: null,
              default_session_id: 'sess-fs',
              preferred_provider_id: null,
              preferred_model_id: null,
              active_reply_in_progress: false,
              last_message_at: '2026-11-29T00:57:00Z',
              last_message_preview: '[图片] mmexport1795776263002.jpg',
              message_count: 1,
            },
          ],
        }
      }
      if (path.startsWith('/im/hub/conversations/conv-fs/messages')) {
        return {
          conversation_id: 'conv-fs',
          platform: 'feishu',
          title: '飞书 · 学习助手',
          default_session_id: 'sess-fs',
          messages: [
            {
              id: 'm-img',
              conversation_id: 'conv-fs',
              direction: 'outbound',
              sender_role: 'operator',
              external_message_id: 'ext-img',
              source_kind: 'direct_send',
              source_session_id: null,
              source_session_exists: false,
              source_message_id: null,
              source_title: '渠道中心 · 直接发送',
              text: '',
              reply_to_message_id: null,
              reply_to_preview: null,
              delivery_status: 'accepted',
              error_code: null,
              error_message: null,
              retry_count: 0,
              platform_receipt: 'rcpt-img',
              can_retry: false,
              created_at: '2026-11-29T00:57:00Z',
              updated_at: '2026-11-29T00:57:00Z',
              parts: [
                {
                  id: 'p-jpg',
                  ordinal: 0,
                  part_type: 'image',
                  file_id: 'file-missing',
                  filename: 'mmexport1795776263002.jpg',
                  mime_type: 'image/jpeg',
                  payload: null,
                  delivery_status: 'accepted',
                  external_item_id: 'img-1',
                  error_message: null,
                },
              ],
            },
          ],
        }
      }
      throw new Error(`Unexpected GET ${path}`)
    })

    renderHub()

    const card = await screen.findByTestId('channel-attachment-card')
    expect(card).toHaveTextContent('mmexport1795776263002.jpg')
    expect(card).toHaveTextContent('图片 · 本地预览不可用')
    expect(screen.getByText('平台已接受')).toBeInTheDocument()
    expect(card.querySelectorAll('img')).toHaveLength(0)
  })

  it('allows switching channel agent binding and displays My Agents section', async () => {
    const user = userEvent.setup()
    let boundAgentId: string | null = 'cat-tuanzi'

    vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
      if (path === '/living-agent/identities') {
        return [
          {
            id: 'cat-tuanzi',
            identity_name: '团子',
            avatar_color: 'amber',
            is_default: true,
            user_callname: '主人',
            relationship_mode: 'pet',
            persona_archetype: 'mischievous',
            companion_style: 'humorous',
            bio_text: '主动探索、日常陪伴',
            enabled: true,
            current_status: 'resting',
            bound_channels: boundAgentId === 'cat-tuanzi' ? ['wechat'] : [],
          },
          {
            id: 'cat-momo',
            identity_name: '墨墨',
            avatar_color: 'violet',
            is_default: false,
            user_callname: '同学',
            relationship_mode: 'friend',
            persona_archetype: 'gentle_observer',
            companion_style: 'gentle',
            bio_text: '稳重、理性',
            enabled: true,
            current_status: 'resting',
            bound_channels: boundAgentId === 'cat-momo' ? ['wechat'] : [],
          },
        ]
      }
      if (path === '/im/hub/conversations') {
        return {
          personal_workspace: true,
          durable_queue_enabled: true,
          conversations: [
            {
              id: 'conv-wx',
              platform: 'wechat',
              title: '微信 · 学习助手',
              connection: 'wechat:bot1',
              external_conversation_id: 'wx_alice',
              agent_identity_id: boundAgentId,
              agent_identity:
                boundAgentId === 'cat-momo'
                  ? {
                      id: 'cat-momo',
                      identity_name: '墨墨',
                      avatar_color: 'violet',
                      persona_archetype: 'gentle_observer',
                      companion_style: 'gentle',
                      bio_text: '稳重、理性',
                      enabled: true,
                    }
                  : boundAgentId === 'cat-tuanzi'
                    ? {
                        id: 'cat-tuanzi',
                        identity_name: '团子',
                        avatar_color: 'amber',
                        persona_archetype: 'mischievous',
                        companion_style: 'humorous',
                        bio_text: '主动探索、日常陪伴',
                        enabled: true,
                      }
                    : null,
              configured: true,
              bound: true,
              connected: true,
              connection_status: 'connected',
              session_expired: false,
              can_send: true,
              can_send_reason: null,
              has_context_token: true,
              last_error: null,
              default_session_id: 'sess-wx-default',
              preferred_provider_id: null,
              preferred_model_id: null,
              active_reply_in_progress: false,
              last_message_at: '2026-11-28T14:20:00Z',
              last_message_preview: '你好',
              message_count: 0,
            },
          ],
        }
      }
      if (path.startsWith('/im/hub/conversations/conv-wx/messages')) {
        return {
          conversation_id: 'conv-wx',
          platform: 'wechat',
          title: '微信 · 学习助手',
          default_session_id: 'sess-wx-default',
          messages: [],
        }
      }
      throw new Error(`Unexpected GET ${path}`)
    })

    const patchSpy = vi.spyOn(apiClient, 'patch').mockImplementation(async (_path: string, body?: unknown) => {
      const payload = body as { agent_identity_id?: string | null }
      boundAgentId = payload?.agent_identity_id ?? null
      return {
        platform: 'wechat',
        conversation_id: 'conv-wx',
        agent_identity_id: boundAgentId,
        agent_identity:
          boundAgentId === 'cat-momo'
            ? { id: 'cat-momo', identity_name: '墨墨', avatar_color: 'violet', persona_archetype: 'gentle_observer', companion_style: 'gentle', bio_text: '', enabled: true }
            : null,
      }
    })

    renderHub()

    expect(await screen.findByTestId('agent-identity-row-cat-tuanzi')).toHaveTextContent('团子')
    expect(screen.getByTestId('agent-identity-row-cat-momo')).toHaveTextContent('墨墨')

    expect(screen.queryByTestId('channel-agent-selector')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '助手信息' }))
    expect(await screen.findByRole('link', { name: '查看来源会话' })).toHaveAttribute('href', '/w/ws-1/chat/sess-wx-default')
    await user.click(screen.getByTestId('channel-agent-selector'))
    await user.click(await screen.findByTestId('bind-agent-option-cat-momo'))

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(
        '/im/hub/conversations/conv-wx/agent',
        { agent_identity_id: 'cat-momo' },
        undefined,
      )
    })
  })
})
