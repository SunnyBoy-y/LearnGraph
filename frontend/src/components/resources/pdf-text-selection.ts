interface TextPoint {
  node: Text;
  offset: number;
}

// PDF.js lays out text in independent, absolutely positioned runs. Native
// dragging can jump to a different run at gaps or snap to word boundaries.
export function bindPdfTextDrag(layer: HTMLElement) {
  const doc = layer.ownerDocument;
  const win = doc.defaultView!;
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const measure = doc.createRange();

  function makeHitTest() {
    const origin = layer.getBoundingClientRect();
    const runs = Array.from(layer.querySelectorAll('span[role="presentation"]')).flatMap((span) => {
      const node = span.firstChild;
      if (!(node instanceof Text) || !node.length) return [];
      measure.selectNodeContents(node);
      const box = measure.getBoundingClientRect();
      if (!box.width || !box.height) return [];
      const vertical = box.height > box.width && (
        ["90", "270"].includes(layer.dataset.mainRotation ?? "") ||
        Math.abs(parseFloat((span as HTMLElement).style.getPropertyValue("--rotate")) % 180) === 90
      );
      return [{ node, left: box.left - origin.left, right: box.right - origin.left,
        top: box.top - origin.top, bottom: box.bottom - origin.top, vertical,
        boundaries: undefined as { position: number; offset: number }[] | undefined }];
    });
    const distance = (p: number, a: number, b: number) => Math.max(a - p, p - b, 0);

    return (clientX: number, clientY: number, exact = false): TextPoint | undefined => {
      const currentOrigin = layer.getBoundingClientRect();
      const x = clientX - currentOrigin.left;
      const y = clientY - currentOrigin.top;
      let closest: (typeof runs)[number] | undefined;
      let best = Infinity;
      for (const run of runs) {
        const dx = distance(x, run.left, run.right);
        const dy = distance(y, run.top, run.bottom);
        if (exact && (dx > 2 || dy > 2)) continue;
        const across = run.vertical ? dx : dy;
        const along = run.vertical ? dy : dx;
        const fromCenter = run.vertical ? x - (run.left + run.right) / 2 : y - (run.top + run.bottom) / 2;
        // Stay on the pointed-at line when moving through space between runs.
        const score = across * 4 + along + Math.abs(fromCenter) / 8;
        if (score < best) {
          best = score;
          closest = run;
        }
      }
      if (!closest) return;
      const { node, vertical } = closest;
      if (!closest.boundaries) {
        closest.boundaries = [...segmenter.segment(node.data), { index: node.length }].map(({ index: offset }) => {
          measure.setStart(node, offset);
          measure.collapse(true);
          const box = measure.getBoundingClientRect();
          return { offset, position: vertical ? (box.top + box.bottom) / 2 - currentOrigin.top : (box.left + box.right) / 2 - currentOrigin.left };
        });
      }
      const position = vertical ? y : x;
      const boundary = closest.boundaries.reduce((best, next) =>
        Math.abs(next.position - position) < Math.abs(best.position - position) ? next : best);
      return { node, offset: boundary.offset };
    };
  }

  let drag: { pointerId: number; anchor: TextPoint; hitTest: ReturnType<typeof makeHitTest> } | undefined;
  let frame = 0;
  const select = (point: TextPoint) => {
    if (!drag || !drag.anchor.node.isConnected || !point.node.isConnected) return;
    doc.getSelection()?.setBaseAndExtent(drag.anchor.node, drag.anchor.offset, point.node, point.offset);
  };
  const start = (event: PointerEvent) => {
    // Leave touch scrolling and the platform's long-press handles available.
    if (event.button !== 0 || !event.isPrimary || event.pointerType === "touch" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    const hitTest = makeHitTest();
    const anchor = hitTest(event.clientX, event.clientY, true);
    if (!anchor) return;
    event.preventDefault();
    if (doc.activeElement instanceof HTMLElement && !layer.contains(doc.activeElement)) doc.activeElement.blur();
    drag = { pointerId: event.pointerId, anchor, hitTest };
    select(anchor);
    layer.setPointerCapture(event.pointerId);
  };
  const update = (event: PointerEvent) => {
    if (drag?.pointerId !== event.pointerId) return;
    const point = drag.hitTest(event.clientX, event.clientY);
    if (point) select(point);
  };
  const move = (event: PointerEvent) => {
    if (drag?.pointerId !== event.pointerId) return;
    win.cancelAnimationFrame(frame);
    frame = win.requestAnimationFrame(() => update(event));
  };
  const cancel = () => {
    win.cancelAnimationFrame(frame);
    const pointerId = drag?.pointerId;
    drag = undefined;
    if (pointerId !== undefined && layer.hasPointerCapture(pointerId)) layer.releasePointerCapture(pointerId);
  };
  const finish = (event: PointerEvent) => {
    if (drag?.pointerId !== event.pointerId) return;
    if (event.type === "pointerup") update(event);
    cancel();
  };
  const listeners = new AbortController();
  const { signal } = listeners;
  layer.addEventListener("pointerdown", start, { signal });
  layer.addEventListener("pointermove", move, { signal });
  layer.addEventListener("pointerup", finish, { signal });
  layer.addEventListener("pointercancel", finish, { signal });
  layer.addEventListener("lostpointercapture", finish, { signal });
  win.addEventListener("blur", cancel, { signal });
  return () => { listeners.abort(); cancel(); };
}
