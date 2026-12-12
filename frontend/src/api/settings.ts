import type {
  AccessAllowlist,
  ResearchPolicy,
  SandboxEgress,
  SettingUpdateRequest,
  WorkspaceSetting,
} from "@/types/settings";

import { apiClient, type ApiRequestOptions } from "./client";
import { authStore } from "./auth-store";
import { notifyNativeThinkingChainDefaultSaved } from "@/lib/native-bridge";
import { CHAT_THINKING_CHAIN_DEFAULT_SETTING_KEY, readChatThinkingChainDefault } from "@/lib/workspace-settings";

export function listSettings(options?: ApiRequestOptions): Promise<WorkspaceSetting[]> {
  return apiClient.get<WorkspaceSetting[]>("/settings", options);
}

export async function updateSetting(
  key: string,
  value: unknown,
  options?: ApiRequestOptions,
): Promise<WorkspaceSetting> {
  const payload: SettingUpdateRequest = { value };
  const requestedAs = authStore.getSession();
  const setting = await apiClient.put<WorkspaceSetting, SettingUpdateRequest>(
    `/settings/${encodeURIComponent(key)}`,
    payload,
    options,
  );
  const current = authStore.getSession();
  if (key === CHAT_THINKING_CHAIN_DEFAULT_SETTING_KEY && setting.key === key && requestedAs && current &&
      requestedAs.accessToken === current.accessToken && requestedAs.workspaceId === current.workspaceId &&
      options?.auth !== false && options?.workspace !== false) {
    const headers = new Headers(options?.headers);
    if ((!headers.has('Authorization') || headers.get('Authorization') === `Bearer ${requestedAs.accessToken}`) &&
        (!headers.has('X-Workspace-ID') || headers.get('X-Workspace-ID') === requestedAs.workspaceId)) {
      notifyNativeThinkingChainDefaultSaved(requestedAs, readChatThinkingChainDefault([setting]));
    }
  }
  return setting;
}

export function patchUiPreferences(value: Record<string, unknown>, options?: ApiRequestOptions): Promise<WorkspaceSetting> {
  return apiClient.patch<WorkspaceSetting>('/settings/ui.preferences', value, options);
}

export async function getResearchPolicy(): Promise<ResearchPolicy> {
  const settings = await listSettings();
  const raw = settings.find((item) => item.key === "research.policy")?.value;
  if (!raw || typeof raw !== "object") return { allowed_domains: [] };
  const domains = (raw as Partial<ResearchPolicy>).allowed_domains;
  return {
    allowed_domains: Array.isArray(domains)
      ? domains.filter((item): item is string => typeof item === "string")
      : [],
  };
}

export async function updateResearchPolicy(
  policy: ResearchPolicy,
): Promise<ResearchPolicy> {
  const setting = await updateSetting("research.policy", policy);
  const raw = setting.value;
  if (!raw || typeof raw !== "object") return { allowed_domains: [] };
  const domains = (raw as Partial<ResearchPolicy>).allowed_domains;
  return {
    allowed_domains: Array.isArray(domains)
      ? domains.filter((item): item is string => typeof item === "string")
      : [],
  };
}

export async function getAccessAllowlist(): Promise<AccessAllowlist> {
  const settings = await listSettings();
  const raw = settings.find((item) => item.key === "access.allowlist")?.value;
  if (!raw || typeof raw !== "object") {
    // 未保存统一白名单：并集旧的 research.policy / web_fetch.policy，
    // 首次保存时会把它们迁移进统一列表。
    const legacy = new Set<string>();
    for (const key of ["research.policy", "web_fetch.policy"]) {
      const value = settings.find((item) => item.key === key)?.value;
      if (!value || typeof value !== "object") continue;
      const domains = (value as Partial<AccessAllowlist>).allowed_domains;
      if (Array.isArray(domains)) {
        for (const item of domains) {
          if (typeof item === "string" && item.trim()) legacy.add(item.trim());
        }
      }
    }
    return { allowed_domains: [...legacy], allow_all: true };
  }
  const value = raw as Partial<AccessAllowlist>;
  const domains = value.allowed_domains;
  return {
    allowed_domains: Array.isArray(domains)
      ? domains.filter((item): item is string => typeof item === "string")
      : [],
    allow_all: value.allow_all !== false,
  };
}

export async function updateAccessAllowlist(
  policy: AccessAllowlist,
): Promise<AccessAllowlist> {
  const setting = await updateSetting("access.allowlist", policy);
  const raw = setting.value;
  if (!raw || typeof raw !== "object") {
    return { allowed_domains: [], allow_all: true };
  }
  const value = raw as Partial<AccessAllowlist>;
  const domains = value.allowed_domains;
  return {
    allowed_domains: Array.isArray(domains)
      ? domains.filter((item): item is string => typeof item === "string")
      : [],
    allow_all: value.allow_all !== false,
  };
}

export async function getSandboxEgress(): Promise<SandboxEgress> {
  const settings = await listSettings();
  const raw = settings.find((item) => item.key === "sandbox.egress")?.value;
  if (!raw || typeof raw !== "object") return { allow_public_network: false };
  const value = raw as Partial<SandboxEgress>;
  return { allow_public_network: value.allow_public_network === true };
}

export async function updateSandboxEgress(
  policy: SandboxEgress,
): Promise<SandboxEgress> {
  const setting = await updateSetting("sandbox.egress", policy);
  const raw = setting.value;
  if (!raw || typeof raw !== "object") return { allow_public_network: false };
  const value = raw as Partial<SandboxEgress>;
  return { allow_public_network: value.allow_public_network === true };
}

export function exportWorkspace(): Promise<Blob> {
  return apiClient.getBlob("/workspace/export");
}
