import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import './src/index.css'
import { apiClient } from '@/api/client'
import { AuthContext, type AuthContextValue } from '@/features/auth/auth-context-value'
import { ChannelHubPage } from '@/features/channels/channel-hub-page'
import { IMChannelsSettings } from '@/features/settings/im-channels-settings'
import type { ChannelConversationSummary, ChannelMessageItem } from '@/api/channels'
import type { AgentIdentitySummary } from '@/types/living-agent'

const mockIdentities: AgentIdentitySummary[] = [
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
    current_status: 'curious',
    bound_channels: ['wechat', 'feishu'],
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

let mockConversations: ChannelConversationSummary[] = [
  {
    id: 'conv-feishu',
    platform: 'feishu',
    title: '飞书 · 学习助手',
    connection: 'feishu:cli_a999',
    external_conversation_id: 'ou_feishu_001',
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
    default_session_id: 'sess-fs-main',
    preferred_provider_id: null,
    preferred_model_id: 'gpt-5',
    active_reply_in_progress: false,
    last_message_at: '2026-11-29T00:57:00Z',
    last_message_preview: '[图片] mmexport1795776263002.jpg',
    message_count: 10,
  },
  {
    id: 'conv-wechat',
    platform: 'wechat',
    title: '微信 · 学习助手',
    connection: 'wechat:bot-wx-01',
    external_conversation_id: 'wx_user_001',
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
    default_session_id: 'sess-wx-main',
    preferred_provider_id: null,
    preferred_model_id: 'gpt-5',
    active_reply_in_progress: false,
    last_message_at: '2026-11-29T00:56:00Z',
    last_message_preview: '整理好的三篇论文已经发给你。',
    message_count: 4,
  },
]

const mockMessagesByConv: Record<string, ChannelMessageItem[]> = {
  'conv-wechat': [
    {
      id: 'msg-1',
      conversation_id: 'conv-wechat',
      direction: 'inbound',
      sender_role: 'user',
      external_message_id: 'wx-in-1',
      source_kind: 'channel_chat',
      source_session_id: 'sess-wx-main',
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
      created_at: '2026-11-28T01:20:00Z',
      updated_at: '2026-11-28T01:20:00Z',
      parts: [],
    },
    {
      id: 'msg-2',
      conversation_id: 'conv-wechat',
      direction: 'outbound',
      sender_role: 'assistant',
      external_message_id: 'wx-out-1',
      source_kind: 'channel_chat',
      source_session_id: 'sess-wx-main',
      source_session_exists: true,
      source_message_id: 'a-1',
      source_title: '微信 · 学习助手',
      text: '杭州目前晴，气温 7.8°C，体感 5.7°C，湿度 66%，降水概率 0%。',
      reply_to_message_id: null,
      reply_to_preview: null,
      delivery_status: 'accepted',
      error_code: null,
      error_message: null,
      retry_count: 0,
      platform_receipt: 'rcpt-wx-1',
      can_retry: false,
      created_at: '2026-11-28T01:20:15Z',
      updated_at: '2026-11-28T01:20:15Z',
      parts: [],
    },
    {
      id: 'msg-3',
      conversation_id: 'conv-wechat',
      direction: 'outbound',
      sender_role: 'assistant',
      external_message_id: 'wx-out-2',
      source_kind: 'agent_session',
      source_session_id: 'sess-java',
      source_session_exists: true,
      source_message_id: 'a-2',
      source_title: 'Java 学习会话',
      text: '这是你今天的 Java 学习路线。',
      reply_to_message_id: null,
      reply_to_preview: null,
      delivery_status: 'accepted',
      error_code: null,
      error_message: null,
      retry_count: 0,
      platform_receipt: 'rcpt-wx-2',
      can_retry: false,
      created_at: '2026-11-28T06:20:00Z',
      updated_at: '2026-11-28T06:20:00Z',
      parts: [
        {
          id: 'p-java',
          ordinal: 0,
          part_type: 'file',
          file_id: null,
          filename: 'Java 学习路线.pdf',
          mime_type: 'application/pdf',
          payload: null,
          delivery_status: 'accepted',
          external_item_id: 'item-1',
          error_message: null,
        },
      ],
    },
    {
      id: 'msg-4',
      conversation_id: 'conv-wechat',
      direction: 'outbound',
      sender_role: 'assistant',
      external_message_id: 'wx-out-3',
      source_kind: 'agent_session',
      source_session_id: 'sess-papers',
      source_session_exists: false,
      source_message_id: 'a-3',
      source_title: '论文研究会话',
      text: '整理好的三篇论文已经发给你。',
      reply_to_message_id: null,
      reply_to_preview: null,
      delivery_status: 'partial_failed',
      error_code: 'wechat_upload_failed',
      error_message: 'Multi-Agent.pdf 上传超时',
      retry_count: 0,
      platform_receipt: 'rcpt-wx-3',
      can_retry: true,
      created_at: '2026-11-28T06:32:00Z',
      updated_at: '2026-11-28T06:32:00Z',
      parts: [
        {
          id: 'p-1',
          ordinal: 0,
          part_type: 'file',
          file_id: null,
          filename: 'Agent Memory.pdf',
          mime_type: 'application/pdf',
          payload: null,
          delivery_status: 'accepted',
          external_item_id: 'i-1',
          error_message: null,
        },
        {
          id: 'p-2',
          ordinal: 1,
          part_type: 'file',
          file_id: null,
          filename: 'Agent Harness.pdf',
          mime_type: 'application/pdf',
          payload: null,
          delivery_status: 'accepted',
          external_item_id: 'i-2',
          error_message: null,
        },
        {
          id: 'p-3',
          ordinal: 2,
          part_type: 'file',
          file_id: null,
          filename: 'Multi-Agent.pdf',
          mime_type: 'application/pdf',
          payload: null,
          delivery_status: 'failed',
          external_item_id: null,
          error_message: '上传超时',
        },
      ],
    },
  ],
  'conv-feishu': [
    {
      id: 'fs-0',
      conversation_id: 'conv-feishu',
      direction: 'inbound',
      sender_role: 'user',
      external_message_id: 'fs-in-0',
      source_kind: 'channel_chat',
      source_session_id: 'sess-fs-main',
      source_session_exists: true,
      source_message_id: null,
      source_title: '飞书 · 学习助手',
      text: '你好',
      reply_to_message_id: null,
      reply_to_preview: null,
      delivery_status: 'delivered',
      error_code: null,
      error_message: null,
      retry_count: 0,
      platform_receipt: null,
      can_retry: false,
      created_at: '2026-11-28T16:44:00Z',
      updated_at: '2026-11-28T16:44:00Z',
      parts: [],
    },
    {
      id: 'fs-0b',
      conversation_id: 'conv-feishu',
      direction: 'outbound',
      sender_role: 'assistant',
      external_message_id: 'fs-out-0',
      source_kind: 'channel_chat',
      source_session_id: 'sess-fs-main',
      source_session_exists: true,
      source_message_id: 'am-fs-0',
      source_title: '飞书 · 学习助手',
      text: '你好！今天想学点什么，还是有什么具体问题需要一起梳理？随时告诉我。',
      reply_to_message_id: null,
      reply_to_preview: null,
      delivery_status: 'accepted',
      error_code: null,
      error_message: null,
      retry_count: 0,
      platform_receipt: 'rcpt-fs-0',
      can_retry: false,
      created_at: '2026-11-28T16:45:00Z',
      updated_at: '2026-11-28T16:45:00Z',
      parts: [],
    },
    {
      id: 'fs-0c',
      conversation_id: 'conv-feishu',
      direction: 'inbound',
      sender_role: 'user',
      external_message_id: 'fs-in-1',
      source_kind: 'channel_chat',
      source_session_id: 'sess-fs-main',
      source_session_exists: true,
      source_message_id: null,
      source_title: '飞书 · 学习助手',
      text: '@_user_1 我不艾特你你就不理我了？',
      reply_to_message_id: null,
      reply_to_preview: { sender_name: '飞书 · 学习助手', text: '你好！今天想学点什么，还是有什么具体问题需要一起梳理？' },
      delivery_status: 'delivered',
      error_code: null,
      error_message: null,
      retry_count: 0,
      platform_receipt: null,
      can_retry: false,
      created_at: '2026-11-28T16:45:20Z',
      updated_at: '2026-11-28T16:45:20Z',
      parts: [],
    },
    {
      id: 'fs-0d',
      conversation_id: 'conv-feishu',
      direction: 'outbound',
      sender_role: 'assistant',
      external_message_id: 'fs-out-1b',
      source_kind: 'channel_chat',
      source_session_id: 'sess-fs-main',
      source_session_exists: true,
      source_message_id: 'am-fs-1',
      source_title: '飞书 · 学习助手',
      text: '哪能呢，我一直都在！不用特意艾特，直接发消息我就能看到。刚才有什么想问或想聊的？尽管说~',
      reply_to_message_id: null,
      reply_to_preview: null,
      delivery_status: 'accepted',
      error_code: null,
      error_message: null,
      retry_count: 0,
      platform_receipt: 'rcpt-fs-1b',
      can_retry: false,
      created_at: '2026-11-28T16:45:35Z',
      updated_at: '2026-11-28T16:45:35Z',
      parts: [],
    },
    {
      id: 'fs-cron',
      conversation_id: 'conv-feishu',
      direction: 'outbound',
      sender_role: 'assistant',
      external_message_id: 'fs-out-1',
      source_kind: 'scheduled_task',
      source_session_id: 'sess-cron-1',
      source_session_exists: true,
      source_message_id: 'am-cron-1',
      source_title: 'AI Agent 每周资讯',
      text: '本周 AI Agent 工程领域共有 5 项值得关注的重要进展：长程记忆检索、多智能体路由与沙箱评测框架均有更新。',
      reply_to_message_id: null,
      reply_to_preview: null,
      delivery_status: 'accepted',
      error_code: null,
      error_message: null,
      retry_count: 0,
      platform_receipt: 'rcpt-fs-1',
      can_retry: false,
      created_at: '2026-11-29T00:10:00Z',
      updated_at: '2026-11-29T00:10:00Z',
      parts: [],
    },
    {
      id: 'fs-cross',
      conversation_id: 'conv-feishu',
      direction: 'outbound',
      sender_role: 'assistant',
      external_message_id: 'fs-out-cross',
      source_kind: 'agent_session',
      source_session_id: 'sess-arch',
      source_session_exists: true,
      source_message_id: 'am-arch-9',
      source_title: 'LearnGraph 架构优化',
      text: '架构优化报告已经生成。',
      reply_to_message_id: null,
      reply_to_preview: null,
      delivery_status: 'accepted',
      error_code: null,
      error_message: null,
      retry_count: 0,
      platform_receipt: 'rcpt-fs-cross',
      can_retry: false,
      created_at: '2026-11-29T00:30:00Z',
      updated_at: '2026-11-29T00:30:00Z',
      parts: [
        {
          id: 'p-arch-md',
          ordinal: 0,
          part_type: 'file',
          file_id: 'file-arch-md',
          filename: '架构优化报告.md',
          mime_type: 'text/markdown',
          payload: null,
          delivery_status: 'accepted',
          external_item_id: 'f-arch',
          error_message: null,
        },
      ],
    },
    {
      id: 'fs-2',
      conversation_id: 'conv-feishu',
      direction: 'inbound',
      sender_role: 'user',
      external_message_id: 'fs-in-2',
      source_kind: 'channel_chat',
      source_session_id: 'sess-fs-main',
      source_session_exists: true,
      source_message_id: null,
      source_title: '飞书 · 学习助手',
      text: '发我个文件鹈鹕骑自行车',
      reply_to_message_id: null,
      reply_to_preview: null,
      delivery_status: 'delivered',
      error_code: null,
      error_message: null,
      retry_count: 0,
      platform_receipt: null,
      can_retry: false,
      created_at: '2026-11-29T00:54:00Z',
      updated_at: '2026-11-29T00:54:00Z',
      parts: [],
    },
    {
      id: 'fs-3',
      conversation_id: 'conv-feishu',
      direction: 'outbound',
      sender_role: 'assistant',
      external_message_id: 'fs-out-3',
      source_kind: 'channel_chat',
      source_session_id: 'sess-fs-main',
      source_session_exists: true,
      source_message_id: 'am-fs-3',
      source_title: '飞书 · 学习助手',
      text: '画好了！这是你要的矢量图文件。也可以继续修改细节，或者转换成 PNG。',
      reply_to_message_id: null,
      reply_to_preview: null,
      delivery_status: 'partial_failed',
      error_code: 'feishu_upload_failed',
      error_message: 'SVG 格式需要作为文件投递',
      retry_count: 1,
      platform_receipt: 'rcpt-fs-3',
      can_retry: true,
      created_at: '2026-11-29T00:54:12Z',
      updated_at: '2026-11-29T00:54:12Z',
      parts: [
        {
          id: 'p-svg',
          ordinal: 0,
          part_type: 'file',
          file_id: 'file-svg-1',
          filename: 'pelican_bicycle.svg',
          mime_type: 'image/svg+xml',
          payload: null,
          delivery_status: 'failed',
          external_item_id: null,
          error_message: '图片接口不支持 SVG，重试将转为文件投递',
        },
      ],
    },
    {
      id: 'fs-4',
      conversation_id: 'conv-feishu',
      direction: 'outbound',
      sender_role: 'operator',
      external_message_id: 'fs-out-4',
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
      platform_receipt: 'rcpt-fs-4',
      can_retry: false,
      created_at: '2026-11-29T00:57:00Z',
      updated_at: '2026-11-29T00:57:00Z',
      parts: [
        {
          id: 'p-jpg',
          ordinal: 0,
          part_type: 'image',
          file_id: 'file-missing-jpg',
          filename: 'mmexport1795776263002.jpg',
          mime_type: 'image/jpeg',
          payload: null,
          delivery_status: 'accepted',
          external_item_id: 'img-fs-1',
          error_message: null,
        },
      ],
    },
  ],
}

// Wire local preview mock handlers onto apiClient for standalone interactive preview
;(apiClient as unknown as { get: (path: string) => Promise<unknown> }).get = async (path: string) => {
  if (path === '/settings') return []
  if (path === '/living-agent/identities') {
    return mockIdentities.map((agent) => ({
      ...agent,
      bound_channels: mockConversations
        .filter((c) => c.agent_identity_id === agent.id)
        .map((c) => c.platform),
    }))
  }
  if (path === '/im/hub/conversations') {
    return {
      personal_workspace: true,
      durable_queue_enabled: true,
      conversations: mockConversations,
    }
  }
  if (path.startsWith('/im/hub/conversations/')) {
    const match = path.match(/^\/im\/hub\/conversations\/([^/?]+)\/messages(?:\?(.*))?$/)
    if (match) {
      const convId = decodeURIComponent(match[1])
      const qs = new URLSearchParams(match[2] || '')
      const q = (qs.get('q') || '').trim().toLowerCase()
      const conv = mockConversations.find((c) => c.id === convId)
      const all = mockMessagesByConv[convId] || []
      const filtered = q
        ? all.filter(
            (m) =>
              m.text.toLowerCase().includes(q) ||
              (m.source_title || '').toLowerCase().includes(q) ||
              m.parts.some((p) => (p.filename || '').toLowerCase().includes(q)),
          )
        : all
      return {
        conversation_id: convId,
        platform: conv?.platform || 'wechat',
        title: conv?.title || '渠道',
        default_session_id: conv?.default_session_id || null,
        messages: filtered,
      }
    }
  }
  if (path === '/im/feishu/oauth/setup') {
    return {
      redirect_uri: `${location.origin}/api/v1/im/feishu/oauth/callback`,
      developer_url: 'https://open.feishu.cn/app', permissions_url: 'https://open.feishu.cn/app',
      read_scopes: { drive: 'drive:drive:readonly', document: 'docx:document:readonly', task: 'task:task:read', calendar: 'calendar:calendar:readonly' },
    }
  }
  if (path === '/im/feishu') {
    return { configured: true, personal_workspace: true, bound: true, connection_status: 'connected', app_id: 'cli_preview', config_source: 'user',
      oauth_status: { authorized: true, scope: 'auth:user.id:read', read_permissions: {} } }
  }
  if (path === '/im/wechat') {
    return { configured: true, personal_workspace: true, bound: true, connection_status: 'connected', session_expired: false }
  }
  return {}
}

;(apiClient as unknown as { post: (path: string, body?: Record<string, unknown>) => Promise<unknown> }).post = async (
  path: string,
  body?: Record<string, unknown>,
) => {
  if (path === '/living-agent/identities') {
    const id = `cat-${Date.now()}`
    const created: AgentIdentitySummary = {
      id,
      identity_name: String(body?.identity_name || '新小猫'),
      avatar_color: String(body?.avatar_color || 'emerald'),
      is_default: false,
      user_callname: String(body?.user_callname || '主人'),
      relationship_mode: String(body?.relationship_mode || 'pet'),
      persona_archetype: String(body?.persona_archetype || 'mischievous'),
      companion_style: String(body?.companion_style || 'humorous'),
      bio_text: String(body?.bio_text || '新创建的独立小猫'),
      enabled: true,
      current_status: 'resting',
      bound_channels: [],
    }
    mockIdentities.push(created)
    return created
  }
  const sendMatch = path.match(/^\/im\/hub\/conversations\/([^/?]+)\/send$/)
  if (sendMatch) {
    const convId = decodeURIComponent(sendMatch[1])
    const mode = body?.mode === 'direct' ? 'direct' : 'agent'
    const rawText = String(body?.text || '').trim()
    const now = new Date().toISOString()
    const newMsg: ChannelMessageItem = {
      id: `msg-${Date.now()}`,
      conversation_id: convId,
      direction: 'outbound',
      sender_role: mode === 'direct' ? 'operator' : 'assistant',
      external_message_id: `ext-${Date.now()}`,
      source_kind: mode === 'direct' ? 'direct_send' : 'channel_chat',
      source_session_id: mode === 'direct' ? null : 'sess-wx-main',
      source_session_exists: mode !== 'direct',
      source_message_id: null,
      source_title: mode === 'direct' ? '渠道中心 · 直接发送' : '微信 · 学习助手',
      text: mode === 'direct' ? rawText : `（Agent 已生成并适配渠道格式）${rawText}`,
      reply_to_message_id: null,
      reply_to_preview: null,
      delivery_status: 'accepted',
      error_code: null,
      error_message: null,
      retry_count: 0,
      platform_receipt: `rcpt-${Date.now()}`,
      can_retry: false,
      created_at: now,
      updated_at: now,
      parts: [],
    }
    mockMessagesByConv[convId] = [...(mockMessagesByConv[convId] || []), newMsg]
    return { mode, ok: true, partial: false, message: newMsg }
  }
  const retryMatch = path.match(/^\/im\/hub\/messages\/([^/?]+)\/retry$/)
  if (retryMatch) {
    const msgId = decodeURIComponent(retryMatch[1])
    for (const list of Object.values(mockMessagesByConv)) {
      const target = list.find((m) => m.id === msgId)
      if (target) {
        target.delivery_status = 'accepted'
        target.can_retry = false
        target.retry_count += 1
        target.error_code = null
        target.error_message = null
        target.parts.forEach((p) => {
          p.delivery_status = 'accepted'
          p.error_message = null
        })
        return { ok: true, partial: false, message: target }
      }
    }
  }
  return { ok: true }
}

;(apiClient as unknown as { getBlob: (path: string) => Promise<Blob> }).getBlob = async (path: string) => {
  if (path.includes('file-missing-jpg')) {
    throw new Error('404 File expired locally')
  }
  return new Blob(['# 架构优化报告\n\n渠道中心统一消息工作台改造完成。'], { type: 'text/markdown' })
}

apiClient.delete = async <TResponse,>(path: string): Promise<TResponse> => {
  const match = path.match(/^\/im\/hub\/conversations\/([^/?]+)$/)
  if (!match) throw new Error('预览不支持此操作')
  const conversationId = decodeURIComponent(match[1])
  mockConversations = mockConversations.filter((conv) => conv.id !== conversationId)
  delete mockMessagesByConv[conversationId]
  return { ok: true } as TResponse
}

const mockAuth: AuthContextValue = {
  authenticated: true,
  username: 'preview',
  avatarUrl: null,
  updateProfile: () => {},
  workspaceId: 'ws-preview',
  userId: 'u-preview',
  isSystemAdmin: false,
  effectivePermissions: ['workspace.read', 'workspace.write'],
  workspaceName: '个人工作区',
  mustChangePassword: false,
  setWorkspaceId: async () => {},
  login: async () => ({ workspaceId: 'ws-preview', mustChangePassword: false }),
  demoLogin: async () => ({ workspaceId: 'ws-preview', mustChangePassword: false }),
  register: async () => ({ workspaceId: 'ws-preview', mustChangePassword: false }),
  changePassword: async () => {},
  deleteAccount: async () => {},
  logout: async () => {},
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
})

;(apiClient as unknown as { patch: (path: string, body?: Record<string, unknown>) => Promise<unknown> }).patch = async (
  path: string,
  body?: Record<string, unknown>,
) => {
  const bindMatch = path.match(/^\/im\/hub\/conversations\/([^/?]+)\/agent$/)
  if (bindMatch) {
    const convId = decodeURIComponent(bindMatch[1])
    const nextAgentId = (body?.agent_identity_id as string | null) ?? null
    const conv = mockConversations.find((c) => c.id === convId)
    const agent = nextAgentId ? mockIdentities.find((a) => a.id === nextAgentId) ?? null : null
    if (conv) {
      conv.agent_identity_id = agent?.id ?? null
      conv.agent_identity = agent
        ? {
            id: agent.id,
            identity_name: agent.identity_name,
            avatar_color: agent.avatar_color,
            persona_archetype: agent.persona_archetype,
            companion_style: agent.companion_style,
            bio_text: agent.bio_text,
            enabled: agent.enabled,
          }
        : null
    }
    return {
      platform: conv?.platform ?? 'wechat',
      conversation_id: convId,
      agent_identity_id: conv?.agent_identity_id ?? null,
      agent_identity: conv?.agent_identity ?? null,
    }
  }
  return {}
}

const previewFeishuPermissions = new URLSearchParams(location.search).has('feishu-permissions')

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <div className={previewFeishuPermissions ? 'h-dvh overflow-auto bg-background' : 'h-dvh w-screen overflow-hidden bg-background'}>
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={mockAuth}>
          {previewFeishuPermissions ? (
            <main className="mx-auto max-w-3xl space-y-4 p-5 sm:p-8">
              <h1 className="text-lg font-semibold">飞书读取权限 · 演示</h1>
              <IMChannelsSettings />
            </main>
          ) : (
          <MemoryRouter initialEntries={['/w/ws-preview/channels']}>
            <Routes>
              <Route element={<ChannelHubPage />} path="/w/:workspaceId/channels" />
              <Route element={<ChannelHubPage />} path="/w/:workspaceId/channels/:conversationId" />
              <Route
                element={
                  <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
                    来源会话页面（预览占位）
                  </div>
                }
                path="/w/:workspaceId/chat/:sessionId"
              />
            </Routes>
          </MemoryRouter>
          )}
        </AuthContext.Provider>
      </QueryClientProvider>
    </div>
  </StrictMode>,
)
