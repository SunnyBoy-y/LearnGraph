import type {
  ComponentArtifact,
  ComponentAuthorization,
  ComponentCheck,
  ComponentEventValidation,
  ComponentManifest,
  ComponentRegistration,
  CurrentUser,
  ManagedAuthSession,
  ManagedUser,
  ManagedUserDetail,
  McpTransportCapability,
  SandboxAgentReadiness,
  SandboxBootstrapPolicy,
  SandboxBootstrapSource,
  SandboxPreviewConfig,
  SandboxBootstrapStartResult,
  SandboxBootstrapStatus,
  SandboxCleanupAllResult,
  SandboxExecution,
  SandboxPoolSummary,
  SandboxProfile,
  SandboxSession,
  SandboxTask,
} from "@/types/control";
import type {
  MCPServer,
  MCPServerCreate,
  MCPCapabilitySnapshot,
  Skill,
} from "@/types/extensions";

import { apiClient } from "./client";

export function getCurrentUser(): Promise<CurrentUser> {
  return apiClient.get<CurrentUser>("/auth/me", { workspace: false });
}

export function listAuthSessions(): Promise<ManagedAuthSession[]> {
  return apiClient.get<ManagedAuthSession[]>("/auth/sessions", {
    workspace: false,
  });
}

export function revokeAuthSession(sessionId: string): Promise<{ status: string }> {
  return apiClient.delete<{ status: string }>(
    `/auth/sessions/${encodeURIComponent(sessionId)}`,
    { workspace: false },
  );
}

export function listManagedUsers(): Promise<ManagedUser[]> {
  return apiClient.get<ManagedUser[]>("/users", { workspace: false });
}

export function getManagedUser(userId: string): Promise<ManagedUserDetail> {
  return apiClient.get<ManagedUserDetail>(`/users/${encodeURIComponent(userId)}`, { workspace: false });
}

export function resetManagedUserPassword(userId: string, currentPassword: string, temporaryPassword: string): Promise<ManagedUser> {
  return apiClient.post<ManagedUser>(`/users/${encodeURIComponent(userId)}/reset-password`, {
    current_password: currentPassword, new_password: temporaryPassword,
  }, { workspace: false });
}

export function revokeManagedUserSessions(userId: string): Promise<ManagedUser> {
  return apiClient.post<ManagedUser>(`/users/${encodeURIComponent(userId)}/revoke-sessions`, undefined, { workspace: false });
}

export function updateManagedUserAdmin(userId: string, isAdmin: boolean): Promise<ManagedUser> {
  return apiClient.patch<ManagedUser, { is_system_admin: boolean }>(
    `/users/${encodeURIComponent(userId)}/admin`, { is_system_admin: isAdmin }, { workspace: false },
  );
}

export function createManagedUser(payload: {
  username: string;
  email?: string;
  display_name: string;
  password: string;
  is_system_admin: boolean;
}): Promise<ManagedUser> {
  return apiClient.post<ManagedUser, typeof payload>("/users", payload, {
    workspace: false,
  });
}

export function updateManagedUserStatus(
  userId: string,
  status: "active" | "disabled",
): Promise<ManagedUser> {
  return apiClient.patch<ManagedUser, { status: "active" | "disabled" }>(
    `/users/${encodeURIComponent(userId)}/status`,
    { status },
    { workspace: false },
  );
}

export function listMcpTransportCapabilities(): Promise<McpTransportCapability[]> {
  return apiClient.get<McpTransportCapability[]>("/mcp/transport-capabilities");
}

export function getMcpServer(serverId: string): Promise<MCPServer> {
  return apiClient.get<MCPServer>(`/mcp/servers/${encodeURIComponent(serverId)}`);
}

export function updateMcpServer(
  serverId: string,
  payload: Partial<Omit<MCPServerCreate, "server_key">> & {
    clear_bearer_token?: boolean;
    merge_headers?: boolean;
    timeout_ms?: number;
    max_input_bytes?: number;
    max_result_bytes?: number;
    max_concurrency?: number;
  },
): Promise<MCPServer> {
  return apiClient.put<MCPServer, typeof payload>(
    `/mcp/servers/${encodeURIComponent(serverId)}`,
    payload,
    { timeoutMs: 90_000 },
  );
}

export function listMcpSnapshots(
  serverId: string,
): Promise<MCPCapabilitySnapshot[]> {
  return apiClient.get<MCPCapabilitySnapshot[]>(
    `/mcp/servers/${encodeURIComponent(serverId)}/snapshots`,
  );
}

export function getSkill(skillId: string): Promise<Skill> {
  return apiClient.get<Skill>(`/skills/${encodeURIComponent(skillId)}`);
}

export function updateSkill(
  skillId: string,
  payload: {
    name?: string;
    source: string;
    version: string;
    manifest: Skill["manifest_json"];
  },
): Promise<Skill> {
  return apiClient.put<Skill, typeof payload>(
    `/skills/${encodeURIComponent(skillId)}`,
    payload,
  );
}

export function registerComponent(
  payload: Record<string, unknown>,
): Promise<ComponentRegistration> {
  return apiClient.post<ComponentRegistration, Record<string, unknown>>(
    "/plugins/components",
    payload,
  );
}

export function listComponentManifests(pluginId: string): Promise<ComponentManifest[]> {
  return apiClient.get<ComponentManifest[]>(
    `/plugins/components/${encodeURIComponent(pluginId)}/manifests`,
  );
}

export function listComponentAuthorizations(
  pluginId: string,
): Promise<ComponentAuthorization[]> {
  return apiClient.get<ComponentAuthorization[]>(
    `/plugins/components/${encodeURIComponent(pluginId)}/authorizations`,
  );
}

export function authorizeComponent(
  pluginId: string,
  manifestVersionId: string,
): Promise<ComponentAuthorization> {
  return apiClient.post<ComponentAuthorization, {
    manifest_version_id: string;
    scope: "current_workspace";
  }>(`/plugins/components/${encodeURIComponent(pluginId)}/authorizations`, {
    manifest_version_id: manifestVersionId,
    scope: "current_workspace",
  });
}

export function revokeComponentAuthorization(
  pluginId: string,
  reason: string,
): Promise<ComponentAuthorization> {
  return apiClient.post<ComponentAuthorization, { reason: string }>(
    `/plugins/components/${encodeURIComponent(pluginId)}/authorizations/revoke`,
    { reason },
  );
}

export function listComponentChecks(pluginId: string): Promise<ComponentCheck[]> {
  return apiClient.get<ComponentCheck[]>(
    `/plugins/components/${encodeURIComponent(pluginId)}/checks`,
  );
}

export function runComponentCheck(
  pluginId: string,
  payload: {
    manifest_version_id: string;
    check_type: "health" | "render";
    sample_data?: Record<string, unknown>;
  },
): Promise<ComponentCheck> {
  return apiClient.post<ComponentCheck, typeof payload>(
    `/plugins/components/${encodeURIComponent(pluginId)}/checks`,
    payload,
  );
}

export function prepareComponentArtifact(
  pluginId: string,
  payload: { manifest_version_id: string; data: Record<string, unknown> },
): Promise<ComponentArtifact> {
  return apiClient.post<ComponentArtifact, typeof payload>(
    `/plugins/components/${encodeURIComponent(pluginId)}/artifacts`,
    payload,
  );
}

export function validateComponentEvent(
  pluginId: string,
  payload: { manifest_version_id: string; event: Record<string, unknown> },
): Promise<ComponentEventValidation> {
  return apiClient.post<ComponentEventValidation, typeof payload>(
    `/plugins/components/${encodeURIComponent(pluginId)}/events/validate`,
    payload,
  );
}

export function listSandboxProfiles(): Promise<SandboxProfile[]> {
  return apiClient.get<SandboxProfile[]>("/sandbox/profiles");
}

export function getSandboxBootstrapStatus(): Promise<SandboxBootstrapStatus> {
  return apiClient.get<SandboxBootstrapStatus>("/sandbox/bootstrap/status");
}

export function getSandboxBootstrapPolicy(): Promise<SandboxBootstrapPolicy> {
  return apiClient.get<SandboxBootstrapPolicy>("/sandbox/bootstrap/policy");
}

export function updateSandboxBootstrapPolicy(
  memberAllowed: boolean,
): Promise<SandboxBootstrapPolicy> {
  return apiClient.put<SandboxBootstrapPolicy, { member_allowed: boolean }>(
    "/sandbox/bootstrap/policy",
    { member_allowed: memberAllowed },
  );
}

export function getSandboxBootstrapSource(): Promise<SandboxBootstrapSource> {
  return apiClient.get<SandboxBootstrapSource>("/sandbox/bootstrap/source");
}

export function updateSandboxBootstrapSource(
  mode: "auto" | "prebuilt" | "build",
  prebuiltImage: string | null,
): Promise<SandboxBootstrapSource> {
  return apiClient.put<
    SandboxBootstrapSource,
    { mode: "auto" | "prebuilt" | "build"; prebuilt_image: string | null }
  >("/sandbox/bootstrap/source", {
    mode,
    prebuilt_image: prebuiltImage,
  });
}

export function getSandboxPreviewConfig(): Promise<SandboxPreviewConfig> {
  return apiClient.get<SandboxPreviewConfig>("/sandbox/preview-config");
}

export function updateSandboxPreviewConfig(
  origin: string,
): Promise<SandboxPreviewConfig> {
  return apiClient.put<SandboxPreviewConfig, { origin: string }>(
    "/sandbox/preview-config",
    { origin },
  );
}

export function getAgentSandboxReadiness(): Promise<SandboxAgentReadiness> {
  return apiClient.get<SandboxAgentReadiness>("/sandbox/agent/readiness");
}

export function startSandboxBootstrap(): Promise<SandboxBootstrapStartResult> {
  return apiClient.post<SandboxBootstrapStartResult>("/sandbox/bootstrap");
}

export function listSandboxSessions(chatSessionId?: string): Promise<SandboxSession[]> {
  return apiClient.get<SandboxSession[]>("/sandbox/sessions", {
    query: chatSessionId ? { chat_session_id: chatSessionId } : undefined,
  });
}

export function createSandboxTask(payload: {
  chat_session_id: string;
  file_id: string;
  task_type: "file_inspect" | "extract_inert_text";
  output_format: "metadata_json" | "text_bundle";
  sandbox_session_id?: string;
}): Promise<SandboxTask> {
  return apiClient.post<SandboxTask, typeof payload>("/sandbox/tasks", payload);
}

export function listSandboxTasks(chatSessionId?: string): Promise<SandboxTask[]> {
  return apiClient.get<SandboxTask[]>("/sandbox/tasks", {
    query: chatSessionId ? { chat_session_id: chatSessionId } : undefined,
  });
}

export function getSandboxTask(taskId: string): Promise<SandboxTask> {
  return apiClient.get<SandboxTask>(`/sandbox/tasks/${encodeURIComponent(taskId)}`);
}

export function listSandboxExecutions(taskId: string): Promise<SandboxExecution[]> {
  return apiClient.get<SandboxExecution[]>(
    `/sandbox/tasks/${encodeURIComponent(taskId)}/executions`,
  );
}

export function cancelSandboxTask(taskId: string): Promise<SandboxTask> {
  return apiClient.post<SandboxTask>(
    `/sandbox/tasks/${encodeURIComponent(taskId)}/cancel`,
  );
}

export function cleanupSandboxSession(sessionId: string): Promise<SandboxSession> {
  return apiClient.post<SandboxSession>(
    `/sandbox/sessions/${encodeURIComponent(sessionId)}/cleanup`,
  );
}

export function cleanupAllSandboxSessions(): Promise<SandboxCleanupAllResult> {
  return apiClient.post<SandboxCleanupAllResult>("/sandbox/sessions/cleanup-all");
}

export function getSandboxPoolSummary(): Promise<SandboxPoolSummary> {
  return apiClient.get<SandboxPoolSummary>("/sandbox/pool/summary");
}

export function destroySandboxPoolInstance(instanceId: string): Promise<{ id: string; state: string }> {
  return apiClient.post<{ id: string; state: string }>(
    `/sandbox/pool/instances/${encodeURIComponent(instanceId)}/destroy`,
  );
}

export function createSandboxDestructiveGrant(payload: {
  chat_session_id: string;
  path_prefix: string;
  action?: "delete_path";
  sandbox_session_id: string;
  command_intent_digest: string;
  ttl_seconds?: number;
  reason?: string;
}): Promise<{
  id: string;
  path_prefix: string;
  status: string;
  expires_at: string;
}> {
  return apiClient.post("/sandbox/authorizations", payload);
}
