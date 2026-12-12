import { apiClient, type ApiRequestOptions } from './client'
import type { SessionFile } from '@/types/files'

export interface NativeFileEntry {
  name:string;path:string;kind:'file'|'directory';hidden:boolean;size_bytes:number;
  mime_type:string|null;modified_at:string;
}
export interface NativeDirectory {
  root:string;root_name:string;scope_key:string;path:string;entries:NativeFileEntry[];
  has_more:boolean;next_offset:number|null;scan_truncated:boolean;can_reveal:boolean;
}
export function getNativeDirectory(sessionId:string,path='',showHidden=false,offset=0,options:ApiRequestOptions={}) {
  return apiClient.get<NativeDirectory>(`/sessions/${encodeURIComponent(sessionId)}/files/native-directory`,{
    timeoutMs:45_000,...options,query:{path,show_hidden:String(showHidden),offset},
  })
}
export function getDesktopAttachments(sessionId:string,options:ApiRequestOptions={}) {
  return apiClient.get<SessionFile[]>(`/sessions/${encodeURIComponent(sessionId)}/files`,{...options,query:{include_native:'false'}})
}
export function openNativeDirectory(sessionId:string,path='') {
  return apiClient.post<{opened:boolean}>(`/sessions/${encodeURIComponent(sessionId)}/files/native-directory/open`,{path},{timeoutMs:45_000})
}
