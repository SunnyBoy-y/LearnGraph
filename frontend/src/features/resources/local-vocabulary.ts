import { useMemo, useSyncExternalStore } from "react";
import { resolveFilePreviewKind } from "@/lib/file-preview";
import type { FileRecord } from "@/types/files";
import { parseReaderMarks, readerMarksKeyForUser, subscribeReaderMarkChanges, type ReaderMark } from "./reader-marks";
import { readerVocabularyContext } from "./reader-vocabulary";

export interface LocalVocabularyEntry { key: string; file: FileRecord; mark: ReaderMark }

function allowedFiles(workspaceId: string, files: FileRecord[]) {
  const seen = new Set<string>();
  return files.filter(file => {
    if (seen.has(file.id) || file.workspace_id !== workspaceId || file.storage_status !== "stored" || resolveFilePreviewKind(file.original_name, file.mime_type) !== "pdf") return false;
    seen.add(file.id);
    return true;
  });
}

export function readLocalVocabularySnapshot(userId: string, workspaceId: string, files: FileRecord[]) {
  const items = userId && workspaceId ? allowedFiles(workspaceId, files).map(file => {
    try { return { id: file.id, raw: localStorage.getItem(readerMarksKeyForUser(userId, workspaceId, file.id)), failed: false }; }
    catch { return { id: file.id, raw: null, failed: true }; }
  }) : [];
  return JSON.stringify({ scope: [userId, workspaceId], items });
}

export function parseLocalVocabularySnapshot(snapshot: string, files: FileRecord[]) {
  const entries: LocalVocabularyEntry[] = [];
  let unreadableFiles = 0;
  try {
    const data = JSON.parse(snapshot) as { scope: [string, string]; items: Array<{ id: string; raw: string | null; failed: boolean }> };
    if (!Array.isArray(data.scope) || !data.scope[0] || !data.scope[1] || !Array.isArray(data.items)) return { entries, unreadableFiles };
    const byId = new Map(allowedFiles(data.scope[1], files).map(file => [file.id, file]));
    for (const item of data.items) {
      const file = byId.get(item.id);
      if (!file) continue;
      if (item.failed) { unreadableFiles++; continue; }
      if (item.raw === null) continue;
      let raw: unknown;
      try { raw = JSON.parse(item.raw); } catch { unreadableFiles++; continue; }
      if (!Array.isArray(raw)) { unreadableFiles++; continue; }
      const marks = parseReaderMarks(item.raw);
      if (marks.length !== raw.length) unreadableFiles++;
      marks.forEach((mark, index) => {
        if (readerVocabularyContext(mark) && mark.note?.trim()) entries.push({ key: JSON.stringify([...data.scope, file.id, mark.id, index]), file, mark });
      });
    }
  } catch { unreadableFiles++; }
  entries.sort((a, b) => a.file.original_name.localeCompare(b.file.original_name) || a.file.id.localeCompare(b.file.id) || a.mark.page - b.mark.page || (a.mark.rects[0]?.y ?? 1) - (b.mark.rects[0]?.y ?? 1));
  return { entries, unreadableFiles };
}

export function useLocalVocabulary(userId: string, workspaceId: string, files: FileRecord[]) {
  const store = useMemo(() => {
    const keys = new Set(userId && workspaceId ? allowedFiles(workspaceId, files).map(file => readerMarksKeyForUser(userId, workspaceId, file.id)) : []);
    const listeners = new Set<() => void>();
    let cached: string | undefined;
    const read = () => cached ??= readLocalVocabularySnapshot(userId, workspaceId, files);
    const refresh = () => { cached = undefined; listeners.forEach(notify => notify()); };
    const subscribe = (notify: () => void) => {
      // Recheck the render-to-subscribe gap, including changes without an event.
      cached = undefined;
      listeners.add(notify);
      const unsubscribe = subscribeReaderMarkChanges(keys, refresh);
      return () => { listeners.delete(notify); unsubscribe(); };
    };
    return { read, refresh, subscribe };
  }, [userId, workspaceId, files]);
  const snapshot = useSyncExternalStore(store.subscribe, store.read, () => "{}");
  return useMemo(() => ({ ...parseLocalVocabularySnapshot(snapshot, files), refresh: store.refresh }), [snapshot, files, store]);
}
