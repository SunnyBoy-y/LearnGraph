import { apiClient, type ApiRequestOptions } from './client'
import type { MessagePart } from '@/types/sessions'

export type ChannelPlatform = 'wechat' | 'feishu' | string

export type ChannelDeliveryStatus =
  | 'pending'
  | 'sending'
  | 'accepted'
  | 'delivered'
  | 'partial_failed'
  | 'failed'

export interface ChannelBoundAgentSummary {
  id: string
  identity_name: string
  avatar_color: string
  persona_archetype: string
  companion_style: string
  bio_text: string
  enabled: boolean
}

export interface ChannelConversationSummary {
  id: string
  platform: ChannelPlatform
  title: string
  connection: string
  external_conversation_id: string
  agent_identity_id?: string | null
  agent_identity?: ChannelBoundAgentSummary | null
  configured: boolean
  bound: boolean
  connected: boolean
  connection_status: 'connected' | 'retrying' | 'error' | 'expired' | 'disconnected' | string
  session_expired: boolean
  can_send: boolean
  can_send_reason: string | null
  has_context_token: boolean
  last_error: string | null
  default_session_id: string | null
  preferred_provider_id: string | null
  preferred_model_id: string | null
  active_reply_in_progress: boolean
  last_message_at: string | null
  last_message_preview: string
  message_count: number
}

export interface ChannelHubConversationsResponse {
  personal_workspace: boolean
  durable_queue_enabled: boolean
  conversations: ChannelConversationSummary[]
  platforms?: Record<string, Record<string, unknown>>
}

export interface ChannelMessagePartItem {
  id: string
  ordinal: number
  part_type: 'text' | 'image' | 'file' | 'audio' | 'video' | 'card' | string
  file_id: string | null
  filename: string | null
  mime_type: string | null
  payload: Record<string, unknown> | null
  delivery_status: ChannelDeliveryStatus | string
  external_item_id: string | null
  error_message: string | null
}

export interface ChannelMessageItem {
  id: string
  conversation_id: string
  direction: 'inbound' | 'outbound'
  sender_role: 'user' | 'assistant' | 'operator' | 'system' | string
  external_message_id: string | null
  source_kind: 'channel_chat' | 'agent_session' | 'scheduled_task' | 'direct_send' | 'system' | string
  sender_agent_identity_id?: string | null
  delivery_mode?: 'relay' | 'notify' | 'delegate' | string
  source_session_id: string | null
  source_session_exists: boolean
  source_message_id: string | null
  source_title: string | null
  text: string
  /** Web-only answer snapshot; native delivery still uses text and attachments. */
  rich_parts?: MessagePart[]
  reply_to_message_id: string | null
  reply_to_preview: Record<string, unknown> | null
  delivery_status: ChannelDeliveryStatus | string
  error_code: string | null
  error_message: string | null
  retry_count: number
  platform_receipt: string | null
  can_retry: boolean
  created_at: string | null
  updated_at: string | null
  parts: ChannelMessagePartItem[]
}

export interface ChannelHubMessagesResponse {
  conversation_id: string
  platform: ChannelPlatform
  title: string
  default_session_id: string | null
  messages: ChannelMessageItem[]
}

export interface ChannelHubSendPayload {
  mode: 'direct' | 'agent'
  intelligent_ui?: boolean
  text?: string
  file_ids?: string[]
  attachments?: Array<{
    file_id: string
    kind?: 'auto' | 'image' | 'file' | 'audio' | 'video'
    filename?: string
  }>
  provider_id?: string | null
  model_id?: string | null
  idempotency_key?: string
}

export interface ChannelHubSendResponse {
  mode: 'direct' | 'agent'
  ok: boolean
  partial: boolean
  session_id?: string | null
  channel_result?: Record<string, unknown>
  message: ChannelMessageItem | null
}

export function listChannelHubConversations(options?: ApiRequestOptions) {
  return apiClient.get<ChannelHubConversationsResponse>('/im/hub/conversations', options)
}

export function deleteChannelHubConversation(conversationId: string, options?: ApiRequestOptions) {
  return apiClient.delete<{ ok: boolean }>(
    `/im/hub/conversations/${encodeURIComponent(conversationId)}`,
    options,
  )
}

export function updateChannelHubConversationModel(
  conversationId: string,
  selection: { provider_id: string | null; model_id: string | null },
  options?: ApiRequestOptions,
) {
  return apiClient.patch<Pick<ChannelConversationSummary, 'preferred_provider_id' | 'preferred_model_id'>>(
    '/im/hub/conversations/' + encodeURIComponent(conversationId) + '/model',
    selection,
    options,
  )
}

export function listChannelHubMessages(
  conversationId: string,
  params?: { q?: string; limit?: number },
  options?: ApiRequestOptions,
) {
  const search = new URLSearchParams()
  if (params?.q && params.q.trim()) search.set('q', params.q.trim())
  if (params?.limit) search.set('limit', String(params.limit))
  const qs = search.toString()
  return apiClient.get<ChannelHubMessagesResponse>(
    `/im/hub/conversations/${encodeURIComponent(conversationId)}/messages${qs ? `?${qs}` : ''}`,
    options,
  )
}

export function sendChannelHubMessage(
  conversationId: string,
  payload: ChannelHubSendPayload,
  options?: ApiRequestOptions,
) {
  return apiClient.post<ChannelHubSendResponse>(
    `/im/hub/conversations/${encodeURIComponent(conversationId)}/send`,
    payload,
    options,
  )
}

export function retryChannelHubMessage(messageId: string, options?: ApiRequestOptions) {
  return apiClient.post<ChannelHubSendResponse>(
    `/im/hub/messages/${encodeURIComponent(messageId)}/retry`,
    {},
    options,
  )
}

export function bindChannelConversationAgent(
  conversationId: string,
  agentIdentityId: string | null,
  options?: ApiRequestOptions,
) {
  return apiClient.patch<{
    platform: string
    conversation_id: string | null
    agent_identity_id: string | null
    agent_identity: ChannelBoundAgentSummary | null
  }>(
    `/im/hub/conversations/${encodeURIComponent(conversationId)}/agent`,
    { agent_identity_id: agentIdentityId },
    options,
  )
}
