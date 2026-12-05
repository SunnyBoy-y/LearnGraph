import { useLayoutEffect, useRef, useState } from "react";
import { MOTION_DURATION_MS } from "@/lib/motion";
import { usePageVisible, useReducedMotionPreference } from "@/lib/motion-preferences";
import type { CardBox } from "./workbench-layout";

export function useWorkbenchLayoutMotion(target: Map<string, CardBox>, scope: string, revision: string, enabled: boolean) {
  const reduced = useReducedMotionPreference();
  const visible = usePageVisible();
  const committed = useRef({ scope, revision });
  const displayed = useRef(target);
  const [frame, setFrame] = useState<{ target: Map<string, CardBox>; boxes: Map<string, CardBox> }>();

  useLayoutEffect(() => {
    const previous = committed.current;
    const from = displayed.current;
    committed.current = { scope, revision };
    const moved = [...target].flatMap(([id, box]) => {
      const old = from.get(id);
      return old && Math.hypot(box.x - old.x, box.y - old.y) >= 1 ? [{ id, old, box }] : [];
    });
    const update = (boxes: Map<string, CardBox>) => {
      displayed.current = boxes;
      setFrame(boxes === target ? undefined : { target, boxes });
    };
    // Keep edge routing within budget and leave bulk changes to the review UI.
    const membershipChanges = [...target.keys()].filter(id => !from.has(id)).length +
      [...from.keys()].filter(id => !target.has(id)).length;
    if (!enabled || reduced || !visible || scope !== previous.scope || revision === previous.revision ||
        target.size > 100 || moved.length === 0 || moved.length + membershipChanges > 16) {
      update(target);
      return;
    }
    const interpolate = (progress: number) => {
      const boxes = new Map(target);
      for (const { id, old, box } of moved) {
        boxes.set(id, { ...box, x: old.x + (box.x - old.x) * progress, y: old.y + (box.y - old.y) * progress });
      }
      update(boxes);
    };
    const started = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - started) / MOTION_DURATION_MS.normal));
      if (t === 1) { update(target); return; }
      interpolate(1 - (1 - t) ** 3);
      raf = requestAnimationFrame(tick);
    };
    interpolate(0);
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, scope, revision, enabled, reduced, visible]);

  return enabled && !reduced && visible && frame?.target === target ? frame.boxes : target;
}
