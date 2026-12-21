import type { SessionFile } from "@/types/files";
import type { NativeFileEntry } from "@/api/desktop-files";

export type SessionFileSortBy = "name" | "time" | "size" | "type";
export type SessionFileSortDirection = "asc" | "desc";

export interface SessionFileSort {
  by: SessionFileSortBy;
  direction: SessionFileSortDirection;
}

export const DEFAULT_SESSION_FILE_SORT: SessionFileSort = {
  by: "name",
  direction: "asc",
};

const SESSION_FILE_SORT_STORAGE_KEY = "learngraph:session-files-sort:v1";

export function readSessionFileSort(): SessionFileSort {
  try {
    const raw = localStorage.getItem(SESSION_FILE_SORT_STORAGE_KEY);
    if (!raw) return DEFAULT_SESSION_FILE_SORT;
    const parsed = JSON.parse(raw) as Partial<SessionFileSort>;
    const by: SessionFileSortBy =
      parsed.by === "name" || parsed.by === "time" || parsed.by === "size" || parsed.by === "type"
        ? parsed.by
        : "name";
    const direction: SessionFileSortDirection =
      parsed.direction === "asc" || parsed.direction === "desc" ? parsed.direction : "asc";
    return { by, direction };
  } catch {
    return DEFAULT_SESSION_FILE_SORT;
  }
}

export function writeSessionFileSort(sort: SessionFileSort): void {
  try {
    localStorage.setItem(SESSION_FILE_SORT_STORAGE_KEY, JSON.stringify(sort));
  } catch {
    // Optional UI state.
  }
}

function fileExtension(name: string): string {
  const base = name.split("/").at(-1) ?? name;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

function timestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

export function compareSessionFileNames(
  a: string,
  b: string,
  locale: string,
  direction: SessionFileSortDirection = "asc",
): number {
  const cmp = a.localeCompare(b, locale, { numeric: true });
  return direction === "desc" ? -cmp : cmp;
}

export function compareSessionFiles(
  a: SessionFile,
  b: SessionFile,
  sort: SessionFileSort,
  locale: string,
): number {
  const factor = sort.direction === "desc" ? -1 : 1;
  let diff = 0;
  if (sort.by === "time") {
    diff = timestampMs(a.created_at) - timestampMs(b.created_at);
  } else if (sort.by === "size") {
    diff = (a.size_bytes ?? 0) - (b.size_bytes ?? 0);
  } else if (sort.by === "type") {
    const typeA = fileExtension(a.filename) || (a.mime_type ?? "").toLowerCase();
    const typeB = fileExtension(b.filename) || (b.mime_type ?? "").toLowerCase();
    diff = typeA.localeCompare(typeB, locale, { numeric: true });
  }
  if (diff !== 0) return diff * factor;
  const nameA = sessionFilePath(a);
  const nameB = sessionFilePath(b);
  return compareSessionFileNames(nameA, nameB, locale, sort.by === "name" ? sort.direction : "asc");
}

export function compareNativeEntries(
  a: NativeFileEntry,
  b: NativeFileEntry,
  sort: SessionFileSort,
  locale: string,
): number {
  if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
  const factor = sort.direction === "desc" ? -1 : 1;
  if (a.kind === "directory") {
    if (sort.by === "time") {
      const diff = timestampMs(a.modified_at) - timestampMs(b.modified_at);
      if (diff !== 0) return diff * factor;
    }
    return compareSessionFileNames(a.name, b.name, locale, sort.by === "name" ? sort.direction : "asc");
  }
  let diff = 0;
  if (sort.by === "time") {
    diff = timestampMs(a.modified_at) - timestampMs(b.modified_at);
  } else if (sort.by === "size") {
    diff = (a.size_bytes ?? 0) - (b.size_bytes ?? 0);
  } else if (sort.by === "type") {
    const typeA = fileExtension(a.name) || (a.mime_type ?? "").toLowerCase();
    const typeB = fileExtension(b.name) || (b.mime_type ?? "").toLowerCase();
    diff = typeA.localeCompare(typeB, locale, { numeric: true });
  }
  if (diff !== 0) return diff * factor;
  return compareSessionFileNames(a.name, b.name, locale, sort.by === "name" ? sort.direction : "asc");
}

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
