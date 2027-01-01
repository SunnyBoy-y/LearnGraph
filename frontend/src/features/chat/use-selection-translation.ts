import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useCopyFeedback } from "@/components/shared/copy-feedback";
import { useLatestCallback } from "@/hooks/use-latest-callback";
import type { TextSelectionMenu } from "./chat-text-selection";
import {
  computeTranslationPopoverPosition,
  createSelectionTranslationId,
  listSelectionTranslations,
  removeSelectionTranslation,
  runSelectionTranslationRequest,
  selectionTranslationRecordsEventName,
  type PopoverPosition,
  type RectBox,
  type SelectionTranslationRecord,
} from "./selection-translation";

type Anchor = { recordId: string; anchorEl: HTMLElement | null };

function measureTranslationPopover(activeTranslationPopover: Anchor, popEl: HTMLDivElement | null): PopoverPosition | null {
  const selector = `[data-selection-translate-id="${CSS.escape(activeTranslationPopover.recordId)}"]`;
  const nodes = Array.from(
    document.querySelectorAll<HTMLElement>(selector),
  );
  const anchorNodes = nodes.length
    ? nodes
    : activeTranslationPopover.anchorEl?.isConnected
      ? [activeTranslationPopover.anchorEl]
      : [];
  if (!anchorNodes.length) {
    return null;
  }

  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const el of anchorNodes) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }
  if (!Number.isFinite(left)) {
    return null;
  }
  const anchorRect: RectBox = {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };

  const containerEl =
    anchorNodes[0]!.closest<HTMLElement>('[role="log"]') ??
    anchorNodes[0]!.closest<HTMLElement>(".overflow-y-auto");
  const viewportBounds: RectBox = {
    left: 0,
    top: 0,
    right: window.innerWidth,
    bottom: window.innerHeight,
    width: window.innerWidth,
    height: window.innerHeight,
  };
  let bounds = viewportBounds;
  if (containerEl) {
    const cRect = containerEl.getBoundingClientRect();
    const bLeft = Math.max(viewportBounds.left, cRect.left);
    const bTop = Math.max(viewportBounds.top, cRect.top);
    const bRight = Math.min(viewportBounds.right, cRect.right);
    const bBottom = Math.min(viewportBounds.bottom, cRect.bottom);
    if (bRight > bLeft && bBottom > bTop) {
      bounds = {
        left: bLeft,
        top: bTop,
        right: bRight,
        bottom: bBottom,
        width: bRight - bLeft,
        height: bBottom - bTop,
      };
    }
  }

  const popoverSize = {
    width: popEl ? popEl.offsetWidth || 260 : 260,
    height: popEl ? popEl.offsetHeight || 88 : 88,
  };
  return computeTranslationPopoverPosition(anchorRect, popoverSize, bounds);
}

export function useSelectionTranslation(
  sessionId: string,
  setSelectionMenu: (menu: TextSelectionMenu | null) => void,
  translate: (record: SelectionTranslationRecord) => Promise<string>,
) {
  const [selectionTranslationMarks, setSelectionTranslationMarks] = useState(
    () => listSelectionTranslations(sessionId),
  );
  const [activeTranslationPopover, setActiveTranslationPopover] = useState<Anchor | null>(null);
  const [translationPopoverPos, setTranslationPopoverPos] = useState<PopoverPosition | null>(null);
  const translationPopoverRef = useRef<HTMLDivElement | null>(null);
  const translationCopy = useCopyFeedback();

  useEffect(() => {
    setSelectionTranslationMarks(listSelectionTranslations(sessionId));
    setActiveTranslationPopover(null);
    setTranslationPopoverPos(null);
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string }>).detail;
      if (detail?.sessionId && detail.sessionId !== sessionId) return;
      setSelectionTranslationMarks(listSelectionTranslations(sessionId));
    };
    window.addEventListener(selectionTranslationRecordsEventName(), refresh);
    return () =>
      window.removeEventListener(selectionTranslationRecordsEventName(), refresh);
  }, [sessionId]);

  const runSelectionTranslation = useLatestCallback((record: SelectionTranslationRecord) =>
    runSelectionTranslationRequest(record, () => translate(record)),
  );

  const handleTranslateSelection = useCallback(
    (selection: TextSelectionMenu) => {
      const record: SelectionTranslationRecord = {
        id: createSelectionTranslationId(),
        sessionId,
        sourceMessageId: selection.source_message_id,
        selectedText: selection.selected_text,
        prefix: selection.prefix,
        suffix: selection.suffix,
        translatedText: "",
        status: "loading",
        createdAt: new Date().toISOString(),
      };
      setSelectionMenu(null);
      window.getSelection()?.removeAllRanges();
      setActiveTranslationPopover({ recordId: record.id, anchorEl: null });
      void runSelectionTranslation(record);
    },
    [runSelectionTranslation, sessionId, setSelectionMenu],
  );

  const handleOpenSelectionTranslation = useCallback(
    (recordId: string, anchorEl: HTMLElement) => {
      setActiveTranslationPopover((current) =>
        current?.recordId === recordId ? null : { recordId, anchorEl },
      );
    },
    [],
  );

  const activeTranslationRecord = useMemo(
    () =>
      activeTranslationPopover
        ? selectionTranslationMarks.find(
            (item) => item.id === activeTranslationPopover.recordId,
          ) ?? null
        : null,
    [activeTranslationPopover, selectionTranslationMarks],
  );

  useLayoutEffect(() => {
    if (!activeTranslationPopover || !activeTranslationRecord) {
      setTranslationPopoverPos(null);
      return;
    }
    const updatePosition = () => {
      setTranslationPopoverPos(measureTranslationPopover(activeTranslationPopover, translationPopoverRef.current));
    };
    let rafId = window.requestAnimationFrame(updatePosition);
    const timer = window.setTimeout(updatePosition, 140);
    const schedule = () => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(updatePosition);
    };
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(timer);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    };
  }, [
    activeTranslationPopover,
    activeTranslationRecord,
    activeTranslationRecord?.status,
    activeTranslationRecord?.translatedText,
  ]);

  useEffect(() => {
    if (!activeTranslationPopover) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (translationPopoverRef.current?.contains(target)) return;
      if (target.closest("[data-selection-translate-id]")) return;
      setActiveTranslationPopover(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setActiveTranslationPopover(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [activeTranslationPopover]);

  const close = () => setActiveTranslationPopover(null);
  const popover = activeTranslationPopover && activeTranslationRecord ? {
    record: activeTranslationRecord,
    position: translationPopoverPos,
    popoverRef: translationPopoverRef,
    copy: translationCopy,
    close,
    retry: () => runSelectionTranslation(activeTranslationRecord),
    clear: () => {
      removeSelectionTranslation(sessionId, activeTranslationRecord.id);
      setSelectionTranslationMarks(listSelectionTranslations(sessionId));
      close();
    },
  } : null;

  return { selectionTranslationMarks, handleTranslateSelection, handleOpenSelectionTranslation, popover };
}
