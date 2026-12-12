import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { X } from "lucide-react";

import { tx } from "@/lib/i18n";
import { createUuid } from "@/lib/uuid";
import { inkPath, inkStrokeHit, MAX_STROKE_POINTS, type InkPoint, type PdfInkController, type PdfInkStroke, type PdfTextAnnotation } from "./pdf-ink";

interface Gesture {
  pointer: number;
  bounds: DOMRect;
  previous: InkPoint;
  stroke?: PdfInkStroke;
  removed: Set<string>;
  removedTexts: Set<string>;
}

interface EditingText {
  id: string;
  x: number;
  y: number;
  text: string;
  color: string;
  fontSize: number;
  isNew: boolean;
}

interface TextDrag {
  id: string;
  pointer: number;
  bounds: DOMRect;
  startClientX: number;
  startClientY: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  moved: boolean;
}

export function PdfInkLayer({ ink, page, scale }: { ink: PdfInkController; page: number; scale: number }) {
  const surface = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | undefined>(undefined);
  const textDrag = useRef<TextDrag | undefined>(undefined);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState<PdfInkStroke>();
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [removedTexts, setRemovedTexts] = useState<ReadonlySet<string>>(new Set());
  const [editing, setEditing] = useState<EditingText>();
  const [draggingNote, setDraggingNote] = useState<{ id: string; x: number; y: number }>();
  const [width, setWidth] = useState(0);
  const active = ink.tool === "pen" || ink.tool === "marker" || ink.tool === "text" || ink.tool === "eraser";
  const strokes = ink.strokesByPage[page] ?? [];
  const texts = ink.textsByPage?.[page] ?? [];

  function cancel() {
    gesture.current = undefined;
    setDraft(undefined);
    setRemoved(new Set());
    setRemovedTexts(new Set());
  }

  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    const measure = () => {
      const nextWidth = element.getBoundingClientRect().width;
      setWidth(nextWidth);
      // Resizing mid-gesture must not join points from different viewports.
      if (gesture.current && Math.abs(gesture.current.bounds.width - nextWidth) > 1) cancel();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    window.addEventListener("blur", cancel);
    return () => window.removeEventListener("blur", cancel);
  }, []);
  const editingId = editing?.id;
  useEffect(() => {
    if (!editingId) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, [editingId]);

  const pointAt = (event: { clientX: number; clientY: number }, bounds: DOMRect): InkPoint => ({
    x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
    y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
  });
  function erase(current: Gesture, point: InkPoint) {
    for (const stroke of strokes) {
      if (!current.removed.has(stroke.id) && inkStrokeHit(stroke, current.previous, point, current.bounds.width, current.bounds.height)) current.removed.add(stroke.id);
    }
    setRemoved(new Set(current.removed));
    if (surface.current && texts.length) {
      const px = current.bounds.left + point.x * current.bounds.width;
      const py = current.bounds.top + point.y * current.bounds.height;
      for (const node of surface.current.querySelectorAll<HTMLElement>("[data-text-note]")) {
        const id = node.dataset.textNote;
        if (!id || current.removedTexts.has(id)) continue;
        const rect = node.getBoundingClientRect();
        if (px >= rect.left - 4 && px <= rect.right + 4 && py >= rect.top - 4 && py <= rect.bottom + 4) {
          current.removedTexts.add(id);
        }
      }
      if (current.removedTexts.size) setRemovedTexts(new Set(current.removedTexts));
    }
  }
  function sample(event: { clientX: number; clientY: number }, current: Gesture) {
    const point = pointAt(event, current.bounds);
    if (current.stroke) {
      const distance = Math.hypot((point.x - current.previous.x) * current.bounds.width, (point.y - current.previous.y) * current.bounds.height);
      if (distance < 0.8) return;
      let points = [...current.stroke.points, point];
      // Bound long gestures without cutting off the end of the stroke.
      if (points.length > MAX_STROKE_POINTS) points = points.filter((_, index) => index % 2 === 0 || index === points.length - 1);
      current.stroke = { ...current.stroke, points };
      setDraft(current.stroke);
    } else erase(current, point);
    current.previous = point;
  }
  function commitEditing(currentEdit: EditingText | undefined) {
    if (!currentEdit) return;
    setEditing(undefined);
    const trimmed = currentEdit.text.trim();
    if (currentEdit.isNew) {
      if (!trimmed) return;
      ink.onChange({
        addTexts: [{
          id: currentEdit.id,
          page,
          x: currentEdit.x,
          y: currentEdit.y,
          text: currentEdit.text,
          color: currentEdit.color,
          fontSize: currentEdit.fontSize,
        }],
      });
      return;
    }
    const original = texts.find(item => item.id === currentEdit.id);
    if (!original) return;
    if (!trimmed) {
      ink.onChange({ removeTexts: [original.id] });
    } else if (currentEdit.text !== original.text) {
      ink.onChange({ updateTexts: [{ ...original, text: currentEdit.text }] });
    }
  }
  function start(event: PointerEvent<HTMLDivElement>) {
    if (!active || gesture.current || !event.isPrimary || ![0, 5].includes(event.button)) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    if (ink.tool === "text" && event.button === 0) {
      event.preventDefault();
      event.stopPropagation();
      if (editing) {
        commitEditing(editing);
        return;
      }
      const point = pointAt(event, bounds);
      const fontSize = Math.min(0.2, Math.max(0.008, (ink.size * scale) / bounds.width));
      setEditing({
        id: createUuid(),
        x: Math.min(0.92, point.x),
        y: Math.min(0.95, point.y),
        text: "",
        color: ink.color,
        fontSize,
        isNew: true,
      });
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.closest<HTMLElement>(".document-pdf-surface")?.focus({ preventScroll: true });
    window.getSelection()?.removeAllRanges();
    const point = pointAt(event, bounds);
    const erasing = ink.tool === "eraser" || event.button === 5;
    const current: Gesture = { pointer: event.pointerId, bounds, previous: point, removed: new Set(), removedTexts: new Set(),
      stroke: erasing ? undefined : { id: createUuid(), page, kind: ink.tool === "marker" ? "marker" : "pen", color: ink.color, width: ink.size * scale / bounds.width, points: [point] } };
    gesture.current = current;
    if (current.stroke) setDraft(current.stroke);
    else erase(current, point);
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointer) return;
    event.preventDefault();
    const events = event.nativeEvent.getCoalescedEvents?.() ?? [];
    for (const sampleEvent of events.length ? events : [event]) sample(sampleEvent, current);
  }
  function finish(event: PointerEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointer) return;
    event.preventDefault();
    sample(event, current);
    if (current.stroke) ink.onChange({ add: [current.stroke] });
    else if (current.removed.size || current.removedTexts.size) {
      ink.onChange({
        ...(current.removed.size ? { remove: [...current.removed] } : {}),
        ...(current.removedTexts.size ? { removeTexts: [...current.removedTexts] } : {}),
      });
    }
    cancel();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  function startNotePointer(event: PointerEvent<HTMLDivElement>, note: PdfTextAnnotation) {
    if (ink.tool !== "text" || !event.isPrimary || event.button !== 0 || !surface.current) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = surface.current.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    if (editing && editing.id !== note.id) commitEditing(editing);
    event.currentTarget.setPointerCapture(event.pointerId);
    textDrag.current = {
      id: note.id,
      pointer: event.pointerId,
      bounds,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startX: note.x,
      startY: note.y,
      x: note.x,
      y: note.y,
      moved: false,
    };
  }
  function moveNotePointer(event: PointerEvent<HTMLDivElement>) {
    const current = textDrag.current;
    if (!current || current.pointer !== event.pointerId) return;
    event.preventDefault();
    const dx = event.clientX - current.startClientX;
    const dy = event.clientY - current.startClientY;
    if (!current.moved && Math.hypot(dx, dy) < 4) return;
    current.moved = true;
    current.x = Math.max(0, Math.min(0.95, current.startX + dx / current.bounds.width));
    current.y = Math.max(0, Math.min(0.96, current.startY + dy / current.bounds.height));
    setDraggingNote({ id: current.id, x: current.x, y: current.y });
  }
  function finishNotePointer(event: PointerEvent<HTMLDivElement>, note: PdfTextAnnotation) {
    const current = textDrag.current;
    if (!current || current.pointer !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    textDrag.current = undefined;
    setDraggingNote(undefined);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (current.moved) {
      if (current.x !== note.x || current.y !== note.y) {
        ink.onChange({ updateTexts: [{ ...note, x: current.x, y: current.y }] });
      }
      return;
    }
    setEditing({
      id: note.id,
      x: note.x,
      y: note.y,
      text: note.text,
      color: note.color,
      fontSize: note.fontSize,
      isNew: false,
    });
  }
  const visible = strokes.filter(stroke => !removed.has(stroke.id));
  if (draft) visible.push(draft);
  const visibleTexts = texts.filter(note => !removedTexts.has(note.id));
  return <div ref={surface} className="document-pdf-ink" data-active={active || undefined} data-tool={ink.tool}
    onPointerDown={start} onPointerMove={move} onPointerUp={finish}
    onPointerCancel={event => { if (gesture.current?.pointer === event.pointerId) cancel(); }}
    onLostPointerCapture={event => { if (gesture.current?.pointer === event.pointerId) cancel(); }}>
    {(["marker", "pen"] as const).map(kind => <svg key={kind} aria-hidden="true" className={`document-pdf-ink__${kind}`} viewBox="0 0 1 1" preserveAspectRatio="none">
      {visible.filter(stroke => stroke.kind === kind).map(stroke => <path key={stroke.id} data-ink-stroke={stroke.id}
        d={inkPath(stroke.points)} fill="none" stroke={stroke.color} strokeWidth={stroke.width * width}
        strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />)}
    </svg>)}
    {visibleTexts.map(note => {
      if (editing?.id === note.id) return null;
      const pos = draggingNote?.id === note.id ? draggingNote : note;
      const pxFontSize = width ? note.fontSize * width : Math.max(12, ink.size);
      return <div
        key={note.id}
        data-text-note={note.id}
        className="document-pdf-text-note"
        style={{
          left: `${pos.x * 100}%`,
          top: `${pos.y * 100}%`,
          maxWidth: `calc(${(1 - pos.x) * 100}% - 8px)`,
          color: note.color,
          fontSize: `${pxFontSize}px`,
        }}
        onPointerDown={event => startNotePointer(event, note)}
        onPointerMove={moveNotePointer}
        onPointerUp={event => finishNotePointer(event, note)}
        onPointerCancel={() => { textDrag.current = undefined; setDraggingNote(undefined); }}
      >{note.text}</div>;
    })}
    {editing ? (
      <div
        className="document-pdf-text-editor"
        style={{
          left: `${editing.x * 100}%`,
          top: `${editing.y * 100}%`,
          maxWidth: `calc(${(1 - editing.x) * 100}% - 8px)`,
          color: editing.color,
        }}
        onPointerDown={event => event.stopPropagation()}
      >
        <textarea
          ref={textareaRef}
          aria-label={tx("输入文字批注", "Enter text annotation")}
          placeholder={tx("输入批注…", "Add note…")}
          rows={Math.max(1, editing.text.split("\n").length)}
          style={{ fontSize: `${width ? editing.fontSize * width : ink.size}px`, color: editing.color }}
          value={editing.text}
          onChange={event => setEditing(current => current ? { ...current, text: event.target.value } : current)}
          onBlur={() => commitEditing(editing)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              commitEditing(editing);
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setEditing(undefined);
            }
          }}
        />
        {!editing.isNew ? (
          <button
            type="button"
            className="document-pdf-text-editor__delete"
            aria-label={tx("删除文字批注", "Delete text annotation")}
            title={tx("删除文字批注", "Delete text annotation")}
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              ink.onChange({ removeTexts: [editing.id] });
              setEditing(undefined);
            }}
          >
            <X className="size-3" />
          </button>
        ) : null}
      </div>
    ) : null}
  </div>;
}
