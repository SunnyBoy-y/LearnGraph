import { useMemo, useState } from "react";

import { authStore } from "@/api/auth-store";
import type { PdfPageRect } from "@/components/resources/document-previewers";
import { toast } from "@/lib/notifications";
import { createUuid } from "@/lib/uuid";

export interface ReaderMark {
  id: string;
  page: number;
  kind: "highlight" | "note" | "bookmark";
  text: string;
  note?: string;
  rects: PdfPageRect[];
}

export function createSelectionMark(kind: ReaderMark["kind"], text: string, locator: Record<string, unknown>): ReaderMark | undefined {
  if (typeof locator.page !== "number") return;
  const rects = kind !== "bookmark" && Array.isArray(locator.bounding_rects) ? locator.bounding_rects : [];
  if (kind !== "bookmark" && !rects.length) return;
  return { id: createUuid(), page: locator.page, kind, text, rects };
}

function readMarks(key: string): ReaderMark[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

export function useReaderMarks(workspaceId: string, fileId: string) {
  const account = authStore.getSession()?.userId ?? "local";
  const key = "lg:pdf-marks:" + JSON.stringify([account, workspaceId, fileId]);
  const initial = useMemo(() => readMarks(key), [key]);
  const [saved, setSaved] = useState<{ key: string; marks: ReaderMark[] }>();
  const marks = saved?.key === key ? saved.marks : initial;

  function saveMarks(next: ReaderMark[] | ((current: ReaderMark[]) => ReaderMark[])) {
    try {
      const updated = typeof next === "function" ? next(readMarks(key)) : next;
      localStorage.setItem(key, JSON.stringify(updated));
      setSaved({ key, marks: updated });
      return true;
    } catch {
      toast.error("无法保存阅读标记");
      return false;
    }
  }

  const highlightsByPage = useMemo(() => {
    const byPage: Record<number, PdfPageRect[]> = {};
    for (const mark of marks) (byPage[mark.page] ??= []).push(...mark.rects);
    return byPage;
  }, [marks]);
  return { marks, saveMarks, highlightsByPage };
}
