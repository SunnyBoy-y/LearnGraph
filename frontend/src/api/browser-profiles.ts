import { apiClient } from "./client";

export interface BrowserProfile {
  id: string;
  workspace_id: string;
  created_by_user_id: string;
  name: string;
  allowed_domains: string[];
  status: string;
  has_session: boolean;
  cookie_count: number;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BrowserProfileListResponse {
  items: BrowserProfile[];
}

export function listBrowserProfiles(): Promise<BrowserProfileListResponse> {
  return apiClient.get<BrowserProfileListResponse>("/browser-profiles");
}

export function createBrowserProfile(payload: {
  name: string;
  allowed_domains: string[];
  storage_state?: Record<string, unknown>;
}): Promise<BrowserProfile> {
  return apiClient.post<BrowserProfile>("/browser-profiles", payload);
}

export function updateBrowserProfileStorageState(
  profileId: string,
  storageState: Record<string, unknown>,
): Promise<BrowserProfile> {
  return apiClient.put<BrowserProfile>(`/browser-profiles/${profileId}/storage-state`, {
    storage_state: storageState,
  });
}

export function revokeBrowserProfile(profileId: string): Promise<BrowserProfile> {
  return apiClient.post<BrowserProfile>(`/browser-profiles/${profileId}/revoke`, undefined);
}

export function deleteBrowserProfile(profileId: string): Promise<void> {
  return apiClient.delete<void>(`/browser-profiles/${profileId}`);
}
