import { apiClient, type ApiRequestOptions } from './client'
import type { SessionFile } from '@/types/files'
import { workspaceFilesPath } from '@/lib/session-files'

export interface NativeFileEntry {
  name:string;path:string;kind:'file'|'directory';hidden:boolean;size_bytes:number;
  mime_type:string|null;modified_at:string;revision?:string;
}
export interface NativeDirectory {
  root:string;root_name:string;scope_key:string;path:string;entries:NativeFileEntry[];
  has_more:boolean;next_offset:number|null;scan_truncated:boolean;can_reveal:boolean;
}
export function getNativeDirectory(sessionId:string,path='',showHidden=false,offset=0,options:ApiRequestOptions={}) {
  return apiClient.get<NativeDirectory>(`${workspaceFilesPath(sessionId)}/native-directory`,{
    timeoutMs:45_000,...options,query:{path,show_hidden:String(showHidden),offset},
  })
}
export type NativeFileAction = 'open' | 'rename' | 'delete'

export function performNativeFileAction(scope: string, entry: NativeFileEntry, operation: NativeFileAction, newName?: string) {
  return apiClient.post<{ok: boolean}>(`${workspaceFilesPath(scope)}/native-action`, {
    operation, path: entry.path, revision: entry.revision, new_name: newName,
  }, {timeoutMs: 45_000})
}

export function createNativeFolder(scope: string, path: string, name: string) {
  return apiClient.post<{ok: boolean}>(`${workspaceFilesPath(scope)}/native-action`, {
    operation: 'mkdir', path, new_name: name,
  }, {timeoutMs: 45_000})
}

export function readNativeText(scope: string, path: string) {
  return apiClient.post<{content: string; sha256: string}>(`${workspaceFilesPath(scope)}/native-action`, {
    operation: 'read_text', path,
  }, {timeoutMs: 45_000})
}

export function saveNativeText(scope: string, path: string, sha256: string, content: string) {
  return apiClient.post<{sha256: string; size_bytes: number}>(`${workspaceFilesPath(scope)}/native-action`, {
    operation: 'save_text', path, expected_sha256: sha256, content,
  }, {timeoutMs: 45_000, noRetry: true})
}

export function getDesktopAttachments(sessionId:string,options:ApiRequestOptions={}) {
  return apiClient.get<SessionFile[]>(`/sessions/${encodeURIComponent(sessionId)}/files`,{...options,query:{include_native:'false'}})
}
export function openNativeDirectory(sessionId:string,path='') {
  return apiClient.post<{opened:boolean}>(`${workspaceFilesPath(sessionId)}/native-directory/open`,{path},{timeoutMs:45_000})
}
