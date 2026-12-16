import type { SessionFile } from "@/types/files";
import type { NativeFileEntry } from "@/api/desktop-files";

export function workspaceFilesPath(scope: string) {
  return scope.startsWith('project:')
    ? `/projects/${encodeURIComponent(scope.slice('project:'.length))}/files`
    : `/sessions/${encodeURIComponent(scope)}/files`;
}

export function nativeSessionFile(entry: NativeFileEntry): SessionFile {
  return {
    file_id: null, filename: entry.name, path: entry.path, mime_type: entry.mime_type ?? 'application/octet-stream',
    size_bytes: entry.size_bytes, origin: 'agent_workspace_file', source: 'desktop_project', relation: null, message_id: null,
    is_image: Boolean(entry.mime_type?.startsWith('image/')), storage_status: 'stored', prompt_summary: null, created_at: entry.modified_at,
  };
}

export function sessionFileKey(file: SessionFile) {
  return file.file_id ?? `${file.path ?? ""}:${file.filename}`;
}

export function sessionFilePath(file: SessionFile) {
  return (file.path || file.filename).replace(/\\/g, "/").split("/").filter(segment => segment && segment !== ".").join("/");
}
