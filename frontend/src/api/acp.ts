import { apiClient } from './client'
import type { ApiRequestOptions, ApiStreamOptions } from './client'
import type { SseEvent } from './sse'

export interface ACPAgent {
  id: string
  workspace_id: string
  agent_key: string
  display_name: string
  transport: string
  command: string[]
  args: string[]
  env_keys: string[]
  default_cwd: string | null
  enabled: boolean
  inject_learngraph_mcp: boolean
  passthrough_external_mcp: boolean
  launch_status: 'unapproved' | 'approved' | 'revoked' | string
  launch_spec_hash: string | null
  launch_approved_by: string | null
  launch_approved_at: string | null
  capabilities_json: {
    protocol_version?: number
    agent_info?: { name?: string; version?: string }
    agent_capabilities?: {
      loadSession?: boolean
      mcpCapabilities?: { http?: boolean; sse?: boolean }
      mcp_capabilities?: { http?: boolean; sse?: boolean }
      [key: string]: unknown
    }
    auth_methods?: Array<{ id: string; name: string; description?: string }>
    session_models?: {
      current_model?: string | null
      models?: Array<{ id: string; name: string }>
    }
    [key: string]: unknown
  }
  last_error: string | null
  last_probed_at: string | null
  created_at: string
  updated_at: string
}

export interface ACPAgentCreateInput {
  agent_key: string
  display_name: string
  transport?: 'stdio'
  command: string[]
  args?: string[]
  env?: Record<string, string>
  default_cwd?: string | null
  enabled?: boolean
  inject_learngraph_mcp?: boolean
  passthrough_external_mcp?: boolean
}

export interface ACPAgentUpdateInput {
  display_name?: string
  command?: string[]
  args?: string[]
  env?: Record<string, string>
  clear_env?: boolean
  default_cwd?: string | null
  enabled?: boolean
  inject_learngraph_mcp?: boolean
  passthrough_external_mcp?: boolean
}

export interface ACPDetectedAgent {
  agent_key: string
  display_name: string
  command: string[]
  args: string[]
  executable_path: string
  transport: 'stdio'
}

export interface ACPProbeResult {
  protocol_version: number
  agent_info: { name?: string; version?: string; [key: string]: unknown }
  agent_capabilities: Record<string, unknown>
  auth_methods: Array<{ id: string; name: string; description?: string }>
}

export interface ACPModeOption {
  id: string
  name: string
  description?: string
}

export interface ACPModelOption {
  modelId: string
  name: string
  description?: string
}

export interface ACPAgentModels {
  agent_id: string
  current_model: string | null
  models: Array<{ id: string; name: string }>
}

export interface ACPConfigPatch {
  mode_id?: string | null
  model_id?: string | null
  config_id?: string | null
  value?: string | null
}

export interface ACPConfigOptionChoice {
  value?: string
  name: string
  description?: string
  group?: string
  options?: ACPConfigOptionChoice[]
}

export interface ACPConfigOption {
  id: string
  name: string
  category?: string
  type: string
  currentValue: string
  options?: ACPConfigOptionChoice[]
}

export interface ACPSlashCommand {
  name: string
  description?: string
}

export interface ACPSessionBinding {
  id: string
  workspace_id: string
  chat_session_id: string
  acp_agent_id: string
  external_session_id: string
  cwd: string
  current_mode: string | null
  current_model: string | null
  modes_json: {
    currentModeId?: string
    availableModes?: ACPModeOption[]
  }
  models_json: {
    currentModelId?: string
    availableModels?: ACPModelOption[]
  }
  config_options_json: ACPConfigOption[]
  available_commands_json: ACPSlashCommand[]
  usage_json: {
    used?: number
    size?: number
    cost?: unknown
  }
  status: string
  created_at: string
  updated_at: string
}

export interface ACPPermissionOption {
  optionId?: string
  option_id?: string
  kind?: string
  name?: string
}

export interface ACPPendingPermission {
  type?: string
  session_id: string
  external_session_id?: string
  request_id: string
  tool_call: {
    title?: string
    kind?: string
    rawInput?: unknown
    locations?: Array<{ path?: string }>
    [key: string]: unknown
  }
  options: ACPPermissionOption[]
}

export interface ACPStreamEvent {
  type: string
  session_id?: string
  message_id?: string
  user_message_id?: string
  session_title?: string
  title?: string
  part?: Record<string, unknown>
  status?: string
  parts?: Array<Record<string, unknown>>
  provider_trace?: Record<string, unknown>
  key?: string
  value?: unknown
  request_id?: string
  tool_call?: ACPPendingPermission['tool_call']
  options?: ACPPermissionOption[]
  error?: string
  [key: string]: unknown
}

export function listACPAgents(options?: ApiRequestOptions): Promise<ACPAgent[]> {
  return apiClient.get<ACPAgent[]>('/acp/agents', options)
}

export function detectLocalACPAgents(options?: ApiRequestOptions): Promise<ACPDetectedAgent[]> {
  return apiClient.post<ACPDetectedAgent[]>('/acp/agents/detect-local', undefined, options)
}

export function createACPAgent(
  payload: ACPAgentCreateInput,
  options?: ApiRequestOptions,
): Promise<ACPAgent> {
  return apiClient.post<ACPAgent, ACPAgentCreateInput>('/acp/agents', payload, options)
}

export function updateACPAgent(
  agentId: string,
  payload: ACPAgentUpdateInput,
  options?: ApiRequestOptions,
): Promise<ACPAgent> {
  return apiClient.patch<ACPAgent, ACPAgentUpdateInput>(`/acp/agents/${agentId}`, payload, options)
}

export function deleteACPAgent(agentId: string, options?: ApiRequestOptions): Promise<void> {
  return apiClient.delete<void>(`/acp/agents/${agentId}`, options)
}

export function approveACPAgent(agentId: string, options?: ApiRequestOptions): Promise<ACPAgent> {
  return apiClient.post<ACPAgent>(`/acp/agents/${agentId}/approve`, undefined, options)
}

export function revokeACPAgent(agentId: string, options?: ApiRequestOptions): Promise<ACPAgent> {
  return apiClient.post<ACPAgent>(`/acp/agents/${agentId}/revoke`, undefined, options)
}

export function probeACPAgent(agentId: string, options?: ApiRequestOptions): Promise<ACPProbeResult> {
  return apiClient.post<ACPProbeResult>(`/acp/agents/${agentId}/probe`, undefined, options)
}

export function discoverACPAgentModels(agentId: string, options?: ApiRequestOptions): Promise<ACPAgentModels> {
  return apiClient.get<ACPAgentModels>(`/acp/agents/${agentId}/models`, options)
}

export function getACPSessionBinding(
  sessionId: string,
  options?: ApiRequestOptions,
): Promise<ACPSessionBinding | null> {
  return apiClient.get<ACPSessionBinding | null>(`/acp/sessions/${sessionId}`, options)
}

export function attachACPSession(
  sessionId: string,
  payload: { agent_id: string; cwd?: string | null; additional_directories?: string[] },
  options?: ApiRequestOptions,
): Promise<ACPSessionBinding> {
  return apiClient.post<ACPSessionBinding>(`/acp/sessions/${sessionId}/attach`, payload, options)
}

export function detachACPSession(sessionId: string, options?: ApiRequestOptions): Promise<void> {
  return apiClient.delete<void>(`/acp/sessions/${sessionId}`, options)
}

export function streamACPPrompt(
  sessionId: string,
  payload: { content: string; context_blocks?: Array<Record<string, unknown>> },
  options: ApiStreamOptions = {},
): AsyncGenerator<SseEvent<ACPStreamEvent>> {
  return apiClient.postSse<ACPStreamEvent>(`/acp/sessions/${sessionId}/prompt`, payload, {
    idleTimeoutMs: 0,
    ...options,
  })
}

export function cancelACPPrompt(
  sessionId: string,
  options?: ApiRequestOptions,
): Promise<{ cancelled: boolean }> {
  return apiClient.post<{ cancelled: boolean }>(`/acp/sessions/${sessionId}/cancel`, undefined, options)
}

export function updateACPSessionConfig(
  sessionId: string,
  payload: ACPConfigPatch,
  options?: ApiRequestOptions,
): Promise<ACPSessionBinding> {
  return apiClient.patch<ACPSessionBinding>(`/acp/sessions/${sessionId}/config`, payload, options)
}

export function listACPPermissions(
  sessionId: string,
  options?: ApiRequestOptions,
): Promise<ACPPendingPermission[]> {
  return apiClient.get<ACPPendingPermission[]>(`/acp/sessions/${sessionId}/permissions`, options)
}

export function resolveACPPermission(
  sessionId: string,
  requestId: string,
  payload: { outcome: 'selected' | 'cancelled'; option_id?: string | null },
  options?: ApiRequestOptions,
): Promise<{ request_id: string; resolved: boolean }> {
  return apiClient.post<{ request_id: string; resolved: boolean }>(
    `/acp/sessions/${sessionId}/permissions/${requestId}`,
    payload,
    options,
  )
}
