import { StrictMode } from 'react'
import { Toaster } from 'sonner'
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
import type { Message } from '@/types/sessions'

// This entry point is an isolated UI fixture; all mutations below use synthetic data.
const workbenchEntries: Array<Record<string, unknown>> = []
const workbenchSettings: Record<string, unknown> = {}
const workbenchCardStates: Record<string, { version: number; records: unknown }> = {}
const workbenchMessages: Message[] = []
const previewBadge = document.createElement('div')
previewBadge.textContent = '交互预览 · 模拟数据'
previewBadge.style.cssText = 'position:fixed;bottom:6px;left:12px;z-index:100;font:10px system-ui;color:#8b8175;pointer-events:none'
document.body.append(previewBadge)
const sampleCard = '<card title="一周学习，从容开始" subtitle="先理解，再实践，最后用自己的话复述" badge="学习计划"><stat label="学习日" value="5 天"/><stat label="每天投入" value="45 分钟"/><trend labels="周一|周二|周三|周四|周五" values="30|45|40|60|45" unit="分钟" style="bar"/><choice name="pace" label="选择适合你的节奏" options="轻松入门|稳步推进|集中突破" required/><input name="focus" label="这周最想学会什么？" placeholder="例如：理解数据库事务"/><button primary submit action="plan.confirm">确认学习计划</button></card>'
apiClient.upload = async <TResponse,>(_path: string, body: FormData): Promise<TResponse> => {
  const file = body.get('file')
  if (!(file instanceof File)) throw new Error('请选择附件')
  return { id: crypto.randomUUID(), original_name: file.name, mime_type: file.type } as TResponse
}
;(apiClient as unknown as { put: (path: string, body: Record<string, unknown>) => Promise<unknown> }).put = async (path, body) => {
  if (path.startsWith('/im/hub/workbench/cards/')) { const state = { version: Number(body.expected_version) + 1, records: body.records }; workbenchCardStates[path] = state; return state }
  if (path === '/im/hub/workbench/ledger') {
    const existing = workbenchEntries.find(e => e.id === body.request_id)
    if (existing) return existing
    const entry = { ...body, amount: Number(body.amount).toFixed(2), id: body.request_id, created_at: new Date().toISOString() }
    workbenchEntries.unshift(entry); return entry
  }
  if (path.startsWith('/settings/')) { const key = decodeURIComponent(path.slice('/settings/'.length)); workbenchSettings[key] = body.value; return { key, value: body.value } }
  return {}
}
;(apiClient as unknown as { postSse: (path: string, body: Record<string, unknown>) => AsyncGenerator<unknown> }).postSse = async function* (_path, body) {
  const id = crypto.randomUUID()
  const message = { id, session_id: 'preview-companion', workspace_id: 'ws-preview', role: 'assistant', content: '', parts: [], version: 1, status: 'completed', provider_trace: {}, parent_message_id: null, created_at: new Date().toISOString() } as Message
  workbenchMessages.push({ ...message, id: crypto.randomUUID(), role: 'user', content: String(body.content) })
  yield { event: 'message.accepted', data: { type: 'message.accepted', message_id: id }, rawData: '' }
  const part = { id: crypto.randomUUID(), type: 'text' as const, status: 'completed' as const, content: workbenchMessages.some(item => item.role === 'assistant') ? '已收到你的选择。我们就按这个节奏，从第一个概念开始。' : sampleCard }
  yield { event: 'part.created', data: { type: 'part.created', message_id: id, part }, rawData: '' }
  message.parts = [part]; workbenchMessages.push(message)
  yield { event: 'message.completed', data: { type: 'message.completed', message_id: id }, rawData: '' }
}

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
  if (path === '/settings') return Object.entries(workbenchSettings).map(([key, value]) => ({ key, value }))
  if (path === '/im/hub/workbench/ledger') return { entries: workbenchEntries }
  if (path === '/sandbox/agent-tasks' || path.endsWith('/tasks')) return { tasks: [] }
  if (path.endsWith('/files')) return []
  if (path.startsWith('/im/hub/workbench/cards/')) return workbenchCardStates[path] ?? { version: 0, records: {} }
  if (path === '/sessions/preview-companion/messages') return { items: workbenchMessages, has_more_before: false }
  if (path === '/mcp/servers') return [{ id: 'preview-tools', display_name: '我的工作工具', transport: 'streamable_http', endpoint_url: 'https://tools.example.com/mcp', status: 'enabled', enabled: true, discovered_tools: ['notes.create', 'calendar.list'], required_permissions: ['notes.write', 'calendar.read'], auth_mode: 'none', last_error: null }]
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
      write_scopes: { document: 'docx:document', drive: 'drive:drive' },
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
  if (path === '/im/hub/workbench/assistant') return { session_id: 'preview-companion' }
  if (path.endsWith('/refresh')) return { server: {} }
  if (path.endsWith('/invoke')) return { status: 'succeeded', result: { preview: true, message: '模拟工具执行完成', arguments: body?.arguments } }
  if (path === '/sandbox-net/proxy') {
    document.documentElement.dataset.previewNetworkRelays = String(Number(document.documentElement.dataset.previewNetworkRelays || 0) + 1)
    return { status: 200, content_type: 'text/plain', body_base64: '', size_bytes: 0 }
  }
  if (path === '/im/feishu/oauth/start') {
    const reads = { drive: 'drive:drive:readonly', document: 'docx:document:readonly', task: 'task:task:read', calendar: 'calendar:calendar:readonly' }
    const writes = { document: 'docx:document', drive: 'drive:drive' }
    const scopes = [
      ...(body?.read_features as Array<keyof typeof reads> || []).map(key => reads[key]),
      ...(body?.write_features as Array<keyof typeof writes> || []).map(key => writes[key]),
    ].join(' ')
    const redirect_uri = `${location.origin}/api/v1/im/feishu/oauth/callback`
    return { redirect_uri, developer_url: 'https://open.feishu.cn/app', permissions_url: 'https://open.feishu.cn/app',
      read_scopes: reads, write_scopes: writes, scope: scopes, expires_in: 600,
      authorize_url: `https://accounts.feishu.cn/open-apis/authen/v1/authorize?${new URLSearchParams({ scope: scopes, redirect_uri })}` }
  }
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
    const delay = Math.min(10_000, Math.max(0, Number(new URLSearchParams(window.location.search).get('send-delay')) || 0))
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
    const convId = decodeURIComponent(sendMatch[1])
    const mode = body?.mode === 'direct' ? 'direct' : 'agent'
    const rawText = String(body?.text || '').trim()
    const now = new Date().toISOString()
    const attachments = (body?.attachments ?? []) as { file_id: string; filename: string }[]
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
      parts: attachments.map(({file_id, filename}, ordinal) => ({
        id: crypto.randomUUID(), ordinal, part_type: 'file', file_id, filename,
        mime_type: 'text/plain', payload: null, delivery_status: 'accepted',
        external_item_id: null, error_message: null,
      })),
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
        const retried: ChannelMessageItem = {
          ...target, delivery_status: 'accepted', can_retry: false,
          retry_count: target.retry_count + 1, error_code: null, error_message: null,
          parts: target.parts.map(p => ({ ...p, delivery_status: 'accepted', error_message: null })),
        }
        mockMessagesByConv[target.conversation_id] = list.map(m => m.id === msgId ? retried : m)
        return { ok: true, partial: false, message: retried }
      }
    }
  }
  return { ok: true }
}

const fileBackedHtmlPreview = '<html><body style="font:15px system-ui;padding:18px;color:#234438;background:#eef6f1"><h3>文件中的画布</h3><button id="local-file-action">本地操作</button><script>document.getElementById("local-file-action").onclick=function(){this.textContent="本地操作已完成"}</script></body></html>'
;(apiClient as unknown as { getBlob: (path: string) => Promise<Blob> }).getBlob = async (path: string) => {
  if (path.includes('/files/file-backed-html/')) return new Blob([fileBackedHtmlPreview], { type: 'text/html' })
  if (path.includes('file-missing-jpg')) {
    throw new Error('404 File expired locally')
  }
  return new Blob(['# 架构优化报告\n\n渠道中心统一消息工作台改造完成。'], { type: 'text/markdown' })
}

apiClient.delete = async <TResponse,>(path: string): Promise<TResponse> => {
  if (path.startsWith('/im/hub/workbench/ledger/')) {
    const id = decodeURIComponent(path.slice('/im/hub/workbench/ledger/'.length))
    const index = workbenchEntries.findIndex(entry => entry.id === id)
    if (index >= 0) workbenchEntries.splice(index, 1)
    return { deleted: true } as TResponse
  }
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
if (new URLSearchParams(location.search).has('dark')) document.documentElement.classList.add('dark')
const richPreview = new URLSearchParams(location.search).has('rich-history')
const beforeRich = new URLSearchParams(location.search).has('before')
if (richPreview) {
  const base = mockMessagesByConv['conv-wechat'][0]
  for (const conversation of mockConversations) {
    conversation.last_message_preview = '流程图、数据图表与 HTML 画布'
    conversation.last_message_at = base.created_at
    mockMessagesByConv[conversation.id] = [
      { ...base, id: `${conversation.id}-question`, conversation_id: conversation.id, text: '请用流程图、图表和 HTML 画布说明本周学习安排。' },
      { ...base, id: `${conversation.id}-answer`, conversation_id: conversation.id, direction: 'outbound', sender_role: 'assistant',
        source_message_id: 'preview-answer', source_session_id: conversation.default_session_id,
        source_title: conversation.title, delivery_status: 'accepted',
        parts: [{ id: 'reference-attachment', ordinal: 0, part_type: 'file', file_id: 'reference-file', filename: '参考资料.txt', mime_type: 'text/plain', payload: null, delivery_status: 'accepted', external_item_id: 'synthetic-receipt', error_message: null }],
        text: '本周学习安排已整理：先阅读，再练习，最后复盘。完整图表和画布请查看来源会话。',
        rich_parts: beforeRich ? [] : [
          { id: 'intro', type: 'text', status: 'completed', content: '### 本周学习安排\n\n先阅读，再练习，最后复盘。\n\n[[artifact:block_id:legacy_flow]]\n\n原生画布之后继续正文。', data: { kind: 'final_answer', answer_flow: 'ordinal' } },
          { id: 'flow', type: 'sandbox_artifact', status: 'completed', data: { title: '学习流程', path: 'flow.svg', mime_type: 'image/svg+xml', display_mode: 'block', svg_markup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 112"><rect width="600" height="112" fill="#f5f7f8"/><g font-family="sans-serif" font-size="18" text-anchor="middle"><rect x="16" y="26" width="154" height="60" rx="6" fill="#dcefe9"/><text x="93" y="63" fill="#164e41">阅读材料</text><path d="M182 56h32m-8-6 8 6-8 6" fill="none" stroke="#64748b" stroke-width="2"/><rect x="226" y="26" width="154" height="60" rx="6" fill="#e4ebf7"/><text x="303" y="63" fill="#1e3a5f">完成练习</text><path d="M392 56h32m-8-6 8 6-8 6" fill="none" stroke="#64748b" stroke-width="2"/><rect x="436" y="26" width="148" height="60" rx="6" fill="#f5e8e8"/><text x="510" y="63" fill="#783b44">复盘总结</text></g></svg>' } },
          { id: 'study-chart', type: 'chart', status: 'completed', data: { title: '每日学习时长', chart_type: 'bar', labels: ['周一', '周二', '周三', '周四', '周五'], series: [{ name: '分钟', values: [45, 60, 35, 55, 40] }], data_kind: 'example' } },
          { id: 'study-graph', type: 'ui', status: 'completed', data: { protocol: 'suip/0.1', block_id: 'study-graph', component: 'graph', revision: 1, state: 'completed', props: { title: '学习关系图', interaction: 'explore' }, nodes: [{ id: 'reading', label: '阅读', description: '整理关键概念' }, { id: 'practice', label: '练习', description: '应用与检查' }], edges: [{ id: 'reading-practice', source: 'reading', target: 'practice', label: '应用' }], rows: [], items: [] } },
          { id: 'html-plan', type: 'magic_card', status: 'completed', data: { title: '学习计划画布', display_mode: 'block', preview_html: '<!doctype html><html><body style="margin:0;padding:20px;font:15px system-ui;color:#172e2b;background:#f1f7f5"><h2 style="margin-top:0">今日学习计划</h2><label><input type="checkbox"/> 阅读第 3 章</label><hr style="border:0;border-top:1px solid #b8cfc7;margin:16px 0"/><label><input type="checkbox"/> 完成 2 道练习</label><p id="progress">0 / 2 已完成</p><script>document.addEventListener("change",()=>document.getElementById("progress").textContent=document.querySelectorAll("input:checked").length+" / 2 已完成")</script></body></html>' } },
          { id: 'saved-html', type: 'sandbox_artifact', status: 'completed', data: { title: '归档 HTML 摘要', mime_type: 'text/html', path: 'summary.html', preview_html: '<html><body style="font:15px system-ui;padding:18px;background:#eef3f9;color:#20344c"><h3>本周复盘</h3><p>阅读、练习和复盘形成一个完整循环。</p></body></html>' } },
          { id: 'file-backed-html', type: 'sandbox_artifact', status: 'completed', data: { title: '文件型 HTML 画布', mime_type: 'text/html', path: 'stored-plan.html', file_id: 'file-backed-html', size_bytes: new Blob([fileBackedHtmlPreview]).size } },
          { id: 'outro', type: 'text', status: 'completed', content: '**下一步：** 从第 3 章开始，完成后回到对话继续讨论。\n\n```ts\nconst next = "练习与复盘";\n```' },
          { id: 'saved-quiz', type: 'quiz', status: 'completed', data: { prompt: '以下哪个协议运行在传输层？', options: [{ id: 'a', label: 'TCP', is_correct: true }, { id: 'b', label: 'HTTP' }], explanation: 'TCP 属于传输层协议。', ui_state: { answer: 'a', submitted: true } } },
          { id: 'sources', type: 'source_list', status: 'completed', data: { sources: [{ file_id: 'reference-file', title: '参考资料', filename: '参考资料.txt', locator: '第 1 节' }] } },
          { id: 'legacy-flow', type: 'svg', status: 'completed', data: { block_id: 'legacy_flow', title: '原生画布', display_mode: 'block', view_box: '0 0 360 100', state: 'complete', nodes: [
            { id: 'native-box', tag: 'rect', attrs: { x: '8', y: '8', width: '344', height: '84', rx: '6', fill: '#e8f2ef' }, text: '' },
            { id: 'native-label', tag: 'text', attrs: { x: '180', y: '59', 'text-anchor': 'middle', 'font-size': '20', fill: '#195b4a' }, text: '阅读 → 练习 → 复盘' },
          ] } },
        ],
      },
    ]
  }
  document.documentElement.classList.toggle('dark', new URLSearchParams(location.search).has('dark'))
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Toaster theme={document.documentElement.classList.contains('dark') ? 'dark' : 'light'} />
    <div className={previewFeishuPermissions ? 'h-dvh overflow-auto bg-background' : 'flex h-dvh w-screen flex-col overflow-hidden bg-background'}>
      {richPreview ? <header className="flex shrink-0 flex-wrap items-center gap-3 border-b px-3 py-2 text-xs">
        <span>示例数据预览 · {beforeRich ? '变更前（旧记录数据重建）' : '变更后（真实渠道组件）'}</span>
        <a href={`?rich-history&before${location.search.includes('dark') ? '&dark' : ''}`}>变更前</a>
        <a href={`?rich-history${location.search.includes('dark') ? '&dark' : ''}`}>变更后</a>
      </header> : null}
      <div className="min-h-0 flex-1">
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={mockAuth}>
          {previewFeishuPermissions ? (
            <main className="mx-auto max-w-3xl space-y-4 p-5 sm:p-8">
              <header className="flex items-center justify-between gap-3 border-b border-border/60 pb-4">
                <h1 className="text-lg font-semibold">消息渠道</h1>
                <span className="text-xs text-muted-foreground">本地预览</span>
              </header>
              <IMChannelsSettings channel="feishu" />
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
    </div>
  </StrictMode>,
)
