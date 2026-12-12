import { useCallback, useMemo, useSyncExternalStore } from "react";

import { authStore } from "@/api/auth-store";
import type { PdfPageRect } from "@/components/resources/document-previewers";
import { toast } from "@/lib/notifications";
import { createUuid } from "@/lib/uuid";
import { tx } from "@/lib/i18n";

export interface ReaderVocabularyContext {
  version: 1;
  context: string;
  source_title?: string;
  document_revision_id?: string;
  chunk_id?: string;
}

export interface ReaderMark {
  id: string;
  page: number;
  kind: "highlight" | "note" | "bookmark";
  text: string;
  note?: string;
  vocabulary?: ReaderVocabularyContext;
  rects: PdfPageRect[];
}

const changedEvent = "lg:pdf-marks:changed";
class ReaderMarkEditError extends Error {}

function validRect(value: unknown): value is PdfPageRect {
  if (!value || typeof value !== "object") return false;
  const rect = value as Record<string, unknown>;
  return [rect.x, rect.y, rect.width, rect.height].every(item => typeof item === "number" && Number.isFinite(item)) &&
    (rect.width as number) >= 0 && (rect.height as number) >= 0;
}

function validMark(value: unknown): value is ReaderMark {
  if (!value || typeof value !== "object") return false;
  const mark = value as Record<string, unknown>;
  return typeof mark.id === "string" && Boolean(mark.id) && typeof mark.page === "number" && Number.isSafeInteger(mark.page) && mark.page > 0 &&
    ["highlight", "note", "bookmark"].includes(mark.kind as string) && typeof mark.text === "string" &&
    (mark.note === undefined || typeof mark.note === "string") && Array.isArray(mark.rects) && mark.rects.every(validRect);
}

export function readerMarksKey(workspaceId: string, fileId: string) {
  return readerMarksKeyForUser(authStore.getSession()?.userId ?? "local", workspaceId, fileId);
}

export function readerMarksKeyForUser(userId: string, workspaceId: string, fileId: string) {
  return "lg:pdf-marks:" + JSON.stringify([userId, workspaceId, fileId]);
}

export function subscribeReaderMarkChanges(keys: ReadonlySet<string>, notify: () => void) {
  const changed = (event: StorageEvent) => { if (event.key === null || keys.has(event.key)) notify(); };
  const localChanged = (event: Event) => {
    const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
    const key = detail && typeof detail === "object" ? (detail as { key?: unknown }).key : undefined;
    if (typeof key !== "string" || keys.has(key)) notify();
  };
  window.addEventListener("storage", changed);
  window.addEventListener(changedEvent, localChanged);
  return () => {
    window.removeEventListener("storage", changed);
    window.removeEventListener(changedEvent, localChanged);
  };
}

export function createSelectionMark(kind: ReaderMark["kind"], text: string, locator: Record<string, unknown>): ReaderMark | undefined {
  if (typeof locator.page !== "number" || !Number.isSafeInteger(locator.page) || locator.page < 1) return;
  const rects = kind !== "bookmark" && Array.isArray(locator.bounding_rects) ? locator.bounding_rects.filter(validRect) : [];
  if (kind !== "bookmark" && !rects.length) return;
  return { id: createUuid(), page: locator.page, kind, text, rects };
}

function readRaw(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function parseReaderMarks(raw: string | null): ReaderMark[] {
  try {
    const saved: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(saved) ? saved.filter(validMark) : [];
  } catch {
    return [];
  }
}

export function useReaderMarks(workspaceId: string, fileId: string) {
  const key = readerMarksKey(workspaceId, fileId);
  const subscribe = useCallback((notify: () => void) => {
    return subscribeReaderMarkChanges(new Set([key]), notify);
  }, [key]);
  const raw = useSyncExternalStore(subscribe, () => readRaw(key), () => null);
  const marks = useMemo(() => parseReaderMarks(raw), [raw]);

  function saveMarks(next: ReaderMark[] | ((current: ReaderMark[]) => ReaderMark[])) {
    try {
      const current: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      // Never replace malformed legacy storage with a filtered, incomplete copy.
      if (!Array.isArray(current) || !current.every(validMark)) {
        toast.error(tx("阅读标记数据异常，未覆盖本机记录", "Reading mark data is invalid. Local records were not overwritten."));
        return false;
      }
      const updated = typeof next === "function" ? next(current) : next;
      if (!updated.every(validMark)) return false;
      localStorage.setItem(key, JSON.stringify(updated));
      window.dispatchEvent(new CustomEvent(changedEvent, { detail: { key } }));
      return true;
    } catch (error) {
      toast.error(error instanceof ReaderMarkEditError ? error.message : tx("无法保存阅读标记，本机记录未更新", "Cannot save reading marks. Local records were not updated."));
      return false;
    }
  }

  function toggleBookmark(page: number, text = "") {
    if (!Number.isSafeInteger(page) || page < 1) return false;
    return saveMarks(current => current.some(mark => mark.kind === "bookmark" && mark.page === page)
      ? current.filter(mark => mark.kind !== "bookmark" || mark.page !== page)
      : [...current, { id: createUuid(), page, kind: "bookmark", text, rects: [] }]);
  }

  function saveNote(mark: ReaderMark, note: string, isNew: boolean) {
    if (!note.trim()) return false;
    return saveMarks(current => {
      const existing = current.find(item => item.id === mark.id);
      const exists = Boolean(existing);
      if (!isNew && !exists) throw new ReaderMarkEditError(tx("此标记已被删除，未重新创建批注", "This mark was deleted. The note was not recreated."));
      const limit = isNew ? 4000 : Math.max(4000, mark.note?.length ?? 0, existing?.note?.length ?? 0);
      if (note.trim().length > limit) throw new ReaderMarkEditError(tx(`批注最多 ${limit} 个字符`, `Notes can contain up to ${limit} characters.`));
      return exists ? current.map(item => item.id === mark.id ? { ...item, note: note.trim() } : item)
        : [...current, { ...mark, note: note.trim() }];
    });
  }

  const highlightsByPage = useMemo(() => {
    const byPage: Record<number, PdfPageRect[]> = {};
    for (const mark of marks) (byPage[mark.page] ??= []).push(...mark.rects);
    return byPage;
  }, [marks]);
  return { marks, saveMarks, highlightsByPage, toggleBookmark, saveNote };
}
