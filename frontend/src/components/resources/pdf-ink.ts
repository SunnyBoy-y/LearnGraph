import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { authStore } from "@/api/auth-store";
import { tx } from "@/lib/i18n";
import { toast } from "@/lib/notifications";

export type PdfReaderTool = "select" | "hand" | "pen" | "marker" | "eraser";
export interface InkPoint { x: number; y: number }
export interface PdfInkStroke {
  id: string;
  page: number;
  kind: "pen" | "marker";
  color: string;
  /** Width relative to the displayed page width, independent of zoom. */
  width: number;
  points: InkPoint[];
}
export interface PdfInkChange { add?: readonly PdfInkStroke[]; remove?: readonly string[] }
export interface PdfInkController {
  tool: PdfReaderTool;
  color: string;
  size: number;
  strokesByPage: Readonly<Record<number, readonly PdfInkStroke[]>>;
  onChange: (change: PdfInkChange) => boolean;
}

export function inkPath(points: readonly InkPoint[]) {
  if (!points.length) return "";
  const path = points.map((point, index) => `${index ? "L" : "M"}${point.x.toFixed(6)},${point.y.toFixed(6)}`).join(" ");
  return points.length === 1 ? `${path} l0.000001,0.000001` : path;
}

const changedEvent = "lg:pdf-ink:changed";
const unavailable = "storage-unavailable";
const maxPoints = 120_000;
export const MAX_STROKE_POINTS = 4096;
const emptyStrokes: PdfInkStroke[] = [];
interface InkDocument { version: 1; strokes: PdfInkStroke[]; [key: string]: unknown }
interface InkHistory { key?: string; head: string | null; undo: PdfInkStroke[][]; redo: PdfInkStroke[][] }

export function pdfInkStorageKey(workspaceId: string, fileId: string) {
  return "lg:pdf-ink:" + JSON.stringify([authStore.getSession()?.userId ?? "local", workspaceId, fileId]);
}

function validPoint(point: unknown): point is InkPoint {
  if (!point || typeof point !== "object") return false;
  const { x, y } = point as InkPoint;
  return Number.isFinite(x) && x >= 0 && x <= 1 && Number.isFinite(y) && y >= 0 && y <= 1;
}

export function validInkStroke(value: unknown): value is PdfInkStroke {
  if (!value || typeof value !== "object") return false;
  const stroke = value as PdfInkStroke;
  return typeof stroke.id === "string" && stroke.id.length > 0 && stroke.id.length <= 200 &&
    Number.isSafeInteger(stroke.page) && stroke.page > 0 && ["pen", "marker"].includes(stroke.kind) &&
    typeof stroke.color === "string" && /^#[\da-f]{6}$/i.test(stroke.color) &&
    Number.isFinite(stroke.width) && stroke.width > 0 && stroke.width <= 0.1 &&
    Array.isArray(stroke.points) && stroke.points.length > 0 && stroke.points.length <= MAX_STROKE_POINTS && stroke.points.every(validPoint);
}

function parseInk(raw: string | null): InkDocument | undefined {
  if (raw === null) return { version: 1, strokes: emptyStrokes };
  if (raw.length > 4_000_000) return;
  try {
    const document = JSON.parse(raw) as InkDocument;
    if (!document || document.version !== 1 || !Array.isArray(document.strokes) || document.strokes.length > 3000 || !document.strokes.every(validInkStroke)) return;
    if (new Set(document.strokes.map(stroke => stroke.id)).size !== document.strokes.length || document.strokes.reduce((sum, stroke) => sum + stroke.points.length, 0) > maxPoints) return;
    return document;
  } catch { return; }
}

function readRaw(key?: string) {
  if (!key) return null;
  try { return localStorage.getItem(key); } catch { return unavailable; }
}

export function usePdfInk(key?: string) {
  const [temporary, setTemporary] = useState<string | null>(null);
  const temporaryRef = useRef<string | null>(null);
  const [history, setHistory] = useState<InkHistory>({ key, head: null, undo: [], redo: [] });
  const historyRef = useRef(history);
  const subscribe = useCallback((notify: () => void) => {
    if (!key) return () => {};
    const storageChanged = (event: StorageEvent) => { if (event.key === key || event.key === null) notify(); };
    const localChanged = (event: Event) => { if ((event as CustomEvent<string>).detail === key) notify(); };
    window.addEventListener("storage", storageChanged);
    window.addEventListener(changedEvent, localChanged);
    return () => { window.removeEventListener("storage", storageChanged); window.removeEventListener(changedEvent, localChanged); };
  }, [key]);
  const stored = useSyncExternalStore(subscribe, useCallback(() => readRaw(key), [key]), () => null);
  const raw = key ? stored : temporary;
  const document = useMemo(() => parseInk(raw), [raw]);
  const strokes = document?.strokes ?? emptyStrokes;
  const strokesByPage = useMemo(() => {
    const pages: Record<number, PdfInkStroke[]> = {};
    for (const stroke of strokes) (pages[stroke.page] ??= []).push(stroke);
    return pages;
  }, [strokes]);

  const commit = useCallback((update: PdfInkChange | "undo" | "redo") => {
    const currentRaw = key ? readRaw(key) : temporaryRef.current;
    const current = parseInk(currentRaw);
    if (!current) {
      toast.error(tx("笔迹记录不可写，未覆盖本机数据", "Ink records are not writable. Local data was not overwritten."));
      return false;
    }
    const previous = historyRef.current;
    const active: InkHistory = previous.key === key && previous.head === currentRaw ? previous : { key, head: currentRaw, undo: [], redo: [] };
    let next: PdfInkStroke[];
    let undo = active.undo;
    let redo = active.redo;
    if (typeof update === "string") {
      const stack = update === "undo" ? undo : redo;
      if (!stack.length) return false;
      next = stack[stack.length - 1];
      if (update === "undo") { undo = undo.slice(0, -1); redo = [...redo, current.strokes]; }
      else { redo = redo.slice(0, -1); undo = [...undo, current.strokes]; }
    } else {
      const remove = new Set(update.remove ?? []);
      next = current.strokes.filter(stroke => !remove.has(stroke.id));
      const ids = new Set(next.map(stroke => stroke.id));
      for (const stroke of update.add ?? []) {
        if (!validInkStroke(stroke) || ids.has(stroke.id)) return false;
        ids.add(stroke.id);
        next.push(stroke);
      }
      if (!update.add?.length && next.length === current.strokes.length) return false;
      undo = [...undo, current.strokes].slice(-50);
      redo = [];
    }
    const serialized = JSON.stringify({ ...current, strokes: next });
    if (!parseInk(serialized)) {
      toast.error(tx("笔迹超过本机保存上限，请先清理不需要的笔迹", "Ink exceeds the local storage limit. Remove unneeded strokes first."));
      return false;
    }
    try {
      if (key) localStorage.setItem(key, serialized);
      else { temporaryRef.current = serialized; setTemporary(serialized); }
    } catch {
      toast.error(tx("笔迹保存失败，本机记录未更新", "Could not save ink. Local records were not updated."));
      return false;
    }
    const updated = { key, head: serialized, undo, redo };
    historyRef.current = updated;
    setHistory(updated);
    if (key) window.dispatchEvent(new CustomEvent(changedEvent, { detail: key }));
    return true;
  }, [key]);
  const onChange = useCallback((change: PdfInkChange) => commit(change), [commit]);
  const historyCurrent = history.key === key && history.head === raw;
  return {
    strokes, strokesByPage, writable: Boolean(document), persistent: Boolean(key), onChange,
    canUndo: historyCurrent && history.undo.length > 0, canRedo: historyCurrent && history.redo.length > 0,
    undo: () => commit("undo"), redo: () => commit("redo"),
    clearPage: (page: number) => onChange({ remove: strokes.filter(stroke => stroke.page === page).map(stroke => stroke.id) }),
  };
}

function pointSegmentDistance(p: InkPoint, a: InkPoint, b: InkPoint) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const t = dx || dy ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

function segmentDistance(a: InkPoint, b: InkPoint, c: InkPoint, d: InkPoint) {
  const x = b.x - a.x, y = b.y - a.y, u = d.x - c.x, v = d.y - c.y;
  const cross = x * v - y * u;
  if (cross) {
    const t = ((c.x - a.x) * v - (c.y - a.y) * u) / cross;
    const s = ((c.x - a.x) * y - (c.y - a.y) * x) / cross;
    if (t >= 0 && t <= 1 && s >= 0 && s <= 1) return 0;
  }
  return Math.min(pointSegmentDistance(a, c, d), pointSegmentDistance(b, c, d), pointSegmentDistance(c, a, b), pointSegmentDistance(d, a, b));
}

/** Test the swept eraser segment, including fast pointer moves and dot strokes. */
export function inkStrokeHit(stroke: PdfInkStroke, from: InkPoint, to: InkPoint, width: number, height: number, radius = 8) {
  const pixels = (point: InkPoint) => ({ x: point.x * width, y: point.y * height });
  const a = pixels(from), b = pixels(to);
  const limit = radius + stroke.width * width / 2;
  let previous = pixels(stroke.points[0]);
  for (const point of stroke.points) {
    const current = pixels(point);
    if (segmentDistance(a, b, previous, current) <= limit) return true;
    previous = current;
  }
  return false;
}
