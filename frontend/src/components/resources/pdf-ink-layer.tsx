import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";

import { createUuid } from "@/lib/uuid";
import { inkPath, inkStrokeHit, MAX_STROKE_POINTS, type InkPoint, type PdfInkController, type PdfInkStroke } from "./pdf-ink";

interface Gesture {
  pointer: number;
  bounds: DOMRect;
  previous: InkPoint;
  stroke?: PdfInkStroke;
  removed: Set<string>;
}

export function PdfInkLayer({ ink, page, scale }: { ink: PdfInkController; page: number; scale: number }) {
  const surface = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | undefined>(undefined);
  const [draft, setDraft] = useState<PdfInkStroke>();
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [width, setWidth] = useState(0);
  const active = ink.tool === "pen" || ink.tool === "marker" || ink.tool === "eraser";
  const strokes = ink.strokesByPage[page] ?? [];

  function cancel() {
    gesture.current = undefined;
    setDraft(undefined);
    setRemoved(new Set());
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

  const pointAt = (event: { clientX: number; clientY: number }, bounds: DOMRect): InkPoint => ({
    x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
    y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
  });
  function erase(current: Gesture, point: InkPoint) {
    for (const stroke of strokes) {
      if (!current.removed.has(stroke.id) && inkStrokeHit(stroke, current.previous, point, current.bounds.width, current.bounds.height)) current.removed.add(stroke.id);
    }
    setRemoved(new Set(current.removed));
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
  function start(event: PointerEvent<HTMLDivElement>) {
    if (!active || gesture.current || !event.isPrimary || ![0, 5].includes(event.button)) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.closest<HTMLElement>(".document-pdf-surface")?.focus({ preventScroll: true });
    window.getSelection()?.removeAllRanges();
    const point = pointAt(event, bounds);
    const erasing = ink.tool === "eraser" || event.button === 5;
    const current: Gesture = { pointer: event.pointerId, bounds, previous: point, removed: new Set(),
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
    else if (current.removed.size) ink.onChange({ remove: [...current.removed] });
    cancel();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  const visible = strokes.filter(stroke => !removed.has(stroke.id));
  if (draft) visible.push(draft);
  return <div ref={surface} className="document-pdf-ink" data-active={active || undefined} data-tool={ink.tool}
    onPointerDown={start} onPointerMove={move} onPointerUp={finish}
    onPointerCancel={event => { if (gesture.current?.pointer === event.pointerId) cancel(); }}
    onLostPointerCapture={event => { if (gesture.current?.pointer === event.pointerId) cancel(); }} aria-hidden="true">
    {(["marker", "pen"] as const).map(kind => <svg key={kind} className={`document-pdf-ink__${kind}`} viewBox="0 0 1 1" preserveAspectRatio="none">
      {visible.filter(stroke => stroke.kind === kind).map(stroke => <path key={stroke.id} data-ink-stroke={stroke.id}
        d={inkPath(stroke.points)} fill="none" stroke={stroke.color} strokeWidth={stroke.width * width}
        strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />)}
    </svg>)}
  </div>;
}
