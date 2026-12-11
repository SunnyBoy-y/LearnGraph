import { apiClient } from './client'

export interface ChannelTaskSummary {
  id: string
  goal: string
  source_restricted?: boolean
  status: string
  version: number
  delivery_status: string
  updated_at: string
  watch_interval_seconds: number | null
}

export interface ChannelTaskDetail extends ChannelTaskSummary {
  conversation_title: string
  channel: string
  cycle: number
  result: string
  created_at: string
  resources: Array<{ id: string; name: string }>
  completed_files: number
  can_change: boolean
}

const base = (conversationId: string) => `/im/hub/conversations/${encodeURIComponent(conversationId)}/tasks`
export const channelTasks = {
  list: (conv: string) => apiClient.get<{ tasks: ChannelTaskSummary[] }>(base(conv)),
  detail: (conv: string, id: string) => apiClient.get<ChannelTaskDetail>(`${base(conv)}/${encodeURIComponent(id)}`),
  revise: (conv: string, id: string, body: { goal: string; resources?: string[]; request_id: string; expected_version: number }) =>
    apiClient.patch<ChannelTaskDetail>(`${base(conv)}/${encodeURIComponent(id)}`, body),
  cancel: (conv: string, id: string, body: { request_id: string; expected_version: number }) =>
    apiClient.post<ChannelTaskDetail>(`${base(conv)}/${encodeURIComponent(id)}/cancel`, body),
}
