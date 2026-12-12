import { tx as translateUi } from '@/lib/i18n'
import { authStore } from "@/api/auth-store";
import {
  findSelectionRange,
  type SelectionExplanationMark,
  type SelectionTextRange,
} from "./selection-explanation";

export type SelectionTranslationStatus = "loading" | "ready" | "error";

export type SelectionTranslationRecord = {
  id: string;
  sessionId: string;
  sourceMessageId: string;
  selectedText: string;
  prefix: string;
  suffix: string;
  translatedText: string;
  status: SelectionTranslationStatus;
  error?: string;
  createdAt: string;
};

const STORAGE_KEY_PREFIX = "learngraph:selection-translations";
const RECORDS_EVENT = "learngraph:selection-translation-records";

type StorageMap = Record<string, SelectionTranslationRecord[]>;
const pendingTranslations = new Set<string>();

const MAX_SESSIONS = 200;
const MAX_RECORDS_PER_SESSION = 80;
const MAX_TOTAL_RECORDS = 4_000;
const MAX_STORAGE_BYTES = 1 * 1024 * 1024;

function namespaceScope(): { userId: string; workspaceId: string } {
  const session = authStore.getSession();
  return {
    userId: session?.userId ?? "__anon__",
    workspaceId: session?.workspaceId ?? "__default__",
  };
}

function currentStorageKey(): string {
  const { userId, workspaceId } = namespaceScope();
  return `${STORAGE_KEY_PREFIX}:${userId}:${workspaceId}`;
}

function readAll(): StorageMap {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(currentStorageKey());
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as StorageMap;
  } catch {
    return {};
  }
}

function boundStorage(map: StorageMap): StorageMap {
  const entries = Object.entries(map)
    .filter(([, records]) => Array.isArray(records))
    .map(([sessionId, records]) => [
      sessionId,
      records.slice(0, MAX_RECORDS_PER_SESSION),
    ] as [string, SelectionTranslationRecord[]]);

  const flat: Array<[string, SelectionTranslationRecord]> = entries
    .flatMap(([sessionId, records]) =>
      records.map((record) => [sessionId, record] as [string, SelectionTranslationRecord]),
    )
    .sort((a, b) => (a[1].createdAt ?? "").localeCompare(b[1].createdAt ?? ""));

  const keptSessions = new Set(
    flat.slice(-MAX_SESSIONS).map(([sessionId]) => sessionId),
  );

  const kept: StorageMap = {};
  let bytes = 2;
  let totalCount = 0;
  for (const [sessionId, record] of flat) {
    if (!keptSessions.has(sessionId)) continue;
    if (totalCount >= MAX_TOTAL_RECORDS) continue;
    let bucket = kept[sessionId];
    if (!bucket) {
      bucket = [];
      kept[sessionId] = bucket;
    }
    const candidate = [...bucket, record];
    const delta =
      JSON.stringify(candidate).length - JSON.stringify(bucket).length + 1;
    if (bytes + delta > MAX_STORAGE_BYTES) continue;
    bucket.push(record);
    bytes += delta;
    totalCount += 1;
  }
  return kept;
}

function writeAll(map: StorageMap) {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(
      currentStorageKey(),
      JSON.stringify(boundStorage(map)),
    );
  } catch {
    // Ignore quota / private-mode errors.
  }
}

function notifyRecordsChanged(sessionId: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(RECORDS_EVENT, {
      detail: { sessionId },
    }),
  );
}

export function selectionTranslationRecordsEventName(): string {
  return RECORDS_EVENT;
}

export function createSelectionTranslationId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `seltr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function listSelectionTranslations(
  sessionId: string | null | undefined,
): SelectionTranslationRecord[] {
  if (!sessionId) return [];
  const raw = readAll()[sessionId];
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    if (item.status === "loading" && !pendingTranslations.has(item.id)) {
      return {
        ...item,
        status: "error" as const,
        error: item.error ?? translateUi("翻译未完成，点击重试", "Translation incomplete. Click to retry"),
      };
    }
    return item;
  });
}

export function getSelectionTranslation(
  sessionId: string | null | undefined,
  recordId: string | null | undefined,
): SelectionTranslationRecord | null {
  if (!sessionId || !recordId) return null;
  return (
    listSelectionTranslations(sessionId).find((item) => item.id === recordId) ??
    null
  );
}

export function upsertSelectionTranslation(
  record: SelectionTranslationRecord,
): SelectionTranslationRecord {
  const map = readAll();
  const current = Array.isArray(map[record.sessionId])
    ? map[record.sessionId]!
    : [];
  const index = current.findIndex((item) => item.id === record.id);
  const next =
    index >= 0
      ? current.map((item, itemIndex) => (itemIndex === index ? record : item))
      : [record, ...current].slice(0, MAX_RECORDS_PER_SESSION);
  map[record.sessionId] = next;
  writeAll(map);
  notifyRecordsChanged(record.sessionId);
  return record;
}

export async function runSelectionTranslationRequest(
  record: SelectionTranslationRecord,
  translate: () => Promise<string>,
): Promise<void> {
  if (pendingTranslations.has(record.id)) return;
  const scope = currentStorageKey();
  pendingTranslations.add(record.id);
  upsertSelectionTranslation({ ...record, status: "loading", error: undefined });
  let result: SelectionTranslationRecord;
  try {
    result = { ...record, status: "ready", translatedText: await translate(), error: undefined };
  } catch (error) {
    result = {
      ...record,
      status: "error",
      error: error instanceof Error ? error.message : translateUi("翻译失败，请重试", "Translation failed. Please retry"),
    };
  } finally {
    pendingTranslations.delete(record.id);
  }
  // A completed request must not recreate a mark the user cleared, or copy it
  // into a different account/workspace after a switch.
  if (currentStorageKey() === scope && readAll()[record.sessionId]?.some((item) => item.id === record.id)) {
    upsertSelectionTranslation(result);
  }
}

export function removeSelectionTranslation(
  sessionId: string,
  recordId: string,
): void {
  const map = readAll();
  const current = Array.isArray(map[sessionId]) ? map[sessionId]! : [];
  const next = current.filter((item) => item.id !== recordId);
  if (next.length === current.length) return;
  if (next.length) {
    map[sessionId] = next;
  } else {
    delete map[sessionId];
  }
  writeAll(map);
  notifyRecordsChanged(sessionId);
}

export function clearSelectionTranslations(): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.removeItem(currentStorageKey());
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Wrap anchored occurrences under `root` with clickable underline buttons for
 * in-place translation. Supports selections that span multiple inline elements
 * (e.g. bold or code spans inside a sentence).
 */
export function decorateSelectionTranslationMarks(
  root: HTMLElement,
  marks: SelectionExplanationMark[],
  onOpen: (recordId: string, anchorEl: HTMLElement) => void,
): () => void {
  const previous = root.querySelectorAll<HTMLElement>(
    "[data-selection-translate-id]",
  );
  previous.forEach((node) => {
    const parent = node.parentNode;
    if (!parent) return;
    while (node.firstChild) parent.insertBefore(node.firstChild, node);
    parent.removeChild(node);
    parent.normalize();
  });

  if (!marks.length) return () => {};

  type Piece = { node: Text; start: number; end: number };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const pieces: Piece[] = [];
  let content = "";
  let node = walker.nextNode();
  while (node) {
    const textNode = node as Text;
    const value = textNode.nodeValue ?? "";
    const parent = textNode.parentElement;
    if (value && !parent?.closest("button, a, input, textarea")) {
      const start = content.length;
      content += value;
      pieces.push({ node: textNode, start, end: content.length });
    }
    node = walker.nextNode();
  }

  const selected: Array<SelectionTextRange & { id: string; needle: string }> =
    [];
  const usedRanges: SelectionTextRange[] = [];
  for (const mark of marks) {
    const range = findSelectionRange(content, mark, usedRanges);
    if (!range) continue;
    selected.push({ id: mark.id, needle: mark.selectedText.trim(), ...range });
    usedRanges.push(range);
  }

  const handlers: Array<{ node: HTMLElement; handler: (event: Event) => void }> =
    [];

  // Process in reverse document order so splitting Text nodes never invalidates
  // earlier pieces' offsets.
  for (const hit of selected.sort((left, right) => right.start - left.start)) {
    const overlapping = pieces.filter(
      (piece) => piece.end > hit.start && piece.start < hit.end,
    );
    for (let i = overlapping.length - 1; i >= 0; i -= 1) {
      const piece = overlapping[i]!;
      const localStart = Math.max(0, hit.start - piece.start);
      const localEnd = Math.min(
        piece.end - piece.start,
        hit.end - piece.start,
      );
      if (localEnd <= localStart) continue;

      const range = document.createRange();
      range.setStart(piece.node, localStart);
      range.setEnd(piece.node, localEnd);

      const span = document.createElement("button");
      span.type = "button";
      span.className = "selection-translate-mark";
      span.dataset.selectionTranslateId = hit.id;
      span.setAttribute(
        "aria-label",
        `查看划词翻译：${hit.needle.slice(0, 40)}`,
      );
      span.title = translateUi("点击查看翻译", "Click to view translation");

      try {
        range.surroundContents(span);
      } catch {
        continue;
      }

      const handler = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpen(hit.id, span);
      };
      span.addEventListener("click", handler);
      handlers.push({ node: span, handler });
    }
  }

  return () => {
    for (const { node: el, handler } of handlers) {
      el.removeEventListener("click", handler);
    }
  };
}

export type RectBox = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

export type PopoverPosition = {
  left: number;
  top: number;
  placement: "bottom" | "top" | "right" | "left";
  maxHeight?: number;
  visible: boolean;
};

/**
 * Position the translation popover adjacent to `anchorRect` without covering
 * the translated text and without overflowing `bounds`.
 */
export function computeTranslationPopoverPosition(
  anchorRect: RectBox,
  popoverSize: { width: number; height: number },
  bounds: RectBox,
  options: { gap?: number; padding?: number } = {},
): PopoverPosition {
  const gap = options.gap ?? 8;
  const padding = options.padding ?? 12;

  const minLeft = bounds.left + padding;
  const maxLeft = Math.max(minLeft, bounds.right - padding - popoverSize.width);
  const minTop = bounds.top + padding;
  const maxTop = Math.max(minTop, bounds.bottom - padding - popoverSize.height);

  // If the anchor has scrolled completely outside the visible container, hide.
  const visible =
    anchorRect.bottom >= bounds.top &&
    anchorRect.top <= bounds.bottom &&
    anchorRect.right >= bounds.left &&
    anchorRect.left <= bounds.right;

  const clamp = (value: number, min: number, max: number) =>
    Math.min(Math.max(value, min), max);

  // 1. Prefer below the underlined text (never covers anchorRect).
  const belowTop = anchorRect.bottom + gap;
  if (belowTop + popoverSize.height <= bounds.bottom - padding) {
    return {
      left: clamp(anchorRect.left, minLeft, maxLeft),
      top: belowTop,
      placement: "bottom",
      visible,
    };
  }

  // 2. Next prefer above the underlined text.
  const aboveTop = anchorRect.top - gap - popoverSize.height;
  if (aboveTop >= bounds.top + padding) {
    return {
      left: clamp(anchorRect.left, minLeft, maxLeft),
      top: aboveTop,
      placement: "top",
      visible,
    };
  }

  // 3. Try to the right of the underlined text.
  const rightLeft = anchorRect.right + gap;
  if (rightLeft + popoverSize.width <= bounds.right - padding) {
    return {
      left: rightLeft,
      top: clamp(anchorRect.top, minTop, maxTop),
      placement: "right",
      visible,
    };
  }

  // 4. Try to the left of the underlined text.
  const leftLeft = anchorRect.left - gap - popoverSize.width;
  if (leftLeft >= bounds.left + padding) {
    return {
      left: leftLeft,
      top: clamp(anchorRect.top, minTop, maxTop),
      placement: "left",
      visible,
    };
  }

  // 5. Fallback for very tall selections: choose whichever of below/above has
  // more remaining space and constrain maxHeight so it never covers anchorRect
  // and never leaves bounds.
  const spaceBelow = bounds.bottom - padding - (anchorRect.bottom + gap);
  const spaceAbove = anchorRect.top - gap - (bounds.top + padding);
  if (spaceBelow >= spaceAbove) {
    const avail = Math.max(80, spaceBelow);
    return {
      left: clamp(anchorRect.left, minLeft, maxLeft),
      top: Math.min(anchorRect.bottom + gap, bounds.bottom - padding - avail),
      placement: "bottom",
      maxHeight: avail,
      visible,
    };
  }
  const avail = Math.max(80, spaceAbove);
  return {
    left: clamp(anchorRect.left, minLeft, maxLeft),
    top: Math.max(bounds.top + padding, anchorRect.top - gap - avail),
    placement: "top",
    maxHeight: avail,
    visible,
  };
}
