import { apiClient } from "./client";
import type { FileRecord } from "@/types/files";

export interface LibraryFolder {
  id: string;
  path: string;
}

export interface OrganizationEntry {
  file_id: string;
  original_name: string;
  original_folder_id: string | null;
  original_folder_path: string;
  name: string;
  folder_path: string;
  reason: string;
  basis: "content" | "filename";
}

export interface OrganizationRequest {
  file_ids: string[];
  rename: boolean;
  categorize: boolean;
  instruction: string;
}

const root = "/files/library";
export const listLibraryFolders = () => apiClient.get<LibraryFolder[]>(`${root}/folders`);
export const createLibraryFolder = (path: string) => apiClient.post<LibraryFolder>(`${root}/folders`, { path });
export const renameLibraryFolder = (id: string, path: string) => apiClient.patch<LibraryFolder>(`${root}/folders/${encodeURIComponent(id)}`, { path });
export const deleteLibraryFolder = (id: string) => apiClient.delete(`${root}/folders/${encodeURIComponent(id)}`);
export const moveLibraryFiles = (fileIds: string[], folderId: string | null) => apiClient.post<FileRecord[]>(`${root}/move`, { file_ids: fileIds, folder_id: folderId });
export const previewLibraryOrganization = (request: OrganizationRequest) => apiClient.post<{ items: OrganizationEntry[] }>(`${root}/organize-preview`, request, { timeoutMs: 180_000 });
export const applyLibraryOrganization = (items: OrganizationEntry[]) => apiClient.post<FileRecord[]>(`${root}/organize-apply`, { items });

export interface CleanupFile {
  id: string;
  kind: 'work' | 'orphan' | 'unregistered' | 'duplicate' | 'redundant';
  size_bytes: number;
  name: string;
  session: string | null;
}

export interface StorageReport {
  items: CleanupFile[];
  missing: Array<{id: string; name: string; size_bytes: number; references: number; recoverable: boolean}>;
  managed_bytes: number | null;
  library_bytes: number | null;
}

export async function scanLibrary(signal: AbortSignal): Promise<StorageReport> {
  const result = await apiClient.get<StorageReport | CleanupFile[]>(`${root}/cleanup?details=true`, {signal, timeoutMs: 120_000});
  return Array.isArray(result) ? { items: result, missing: [], managed_bytes: null, library_bytes: null } : result;
}
export function restoreLibraryFile({id, file}: {id: string; file?: File}) {
  const form = new FormData();
  if (file) form.set('file', file);
  return apiClient.upload(`${root}/restore/${encodeURIComponent(id)}`, form, {timeoutMs: 120_000});
}
export const cleanLibrary = (ids: string[]) => apiClient.post<{
  count: number; released_bytes: number; pending: number;
}>(`${root}/cleanup`, { ids }, { timeoutMs: 120_000 });
