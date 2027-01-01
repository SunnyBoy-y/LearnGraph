import { useId, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { useI18n } from '@/lib/i18n';

type Drag = { id: number; startY: number; height: number; startedAt: number };

/** Only the grip captures a pointer. The contents retain native scrolling and selection. */
export function ComposerSheetBody({ children, onDismiss }: { children: ReactNode; onDismiss: () => void }) {
  const { tx } = useI18n();
  const bodyId = useId();
  const [expanded, setExpanded] = useState(false);
  const drag = useRef<Drag | null>(null);
  const moved = useRef(false);

  const start = (event: PointerEvent<HTMLButtonElement>) => {
    if (drag.current || !event.isPrimary || event.button !== 0) return;
    event.preventDefault(); // Keep an active search field and its keyboard in place.
    const grip = event.currentTarget;
    grip.setPointerCapture?.(event.pointerId);
    moved.current = false;
    drag.current = {
      id: event.pointerId, startY: event.clientY, startedAt: event.timeStamp,
      height: grip.parentElement!.getBoundingClientRect().height,
    };
  };
  const move = (event: PointerEvent<HTMLButtonElement>) => {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    const dy = event.clientY - active.startY;
    if (!moved.current && Math.abs(dy) < 5) return;
    moved.current = true;
    const sheet = event.currentTarget.parentElement!;
    sheet.dataset.dragging = 'true';
    sheet.style.setProperty('--sheet-pull', `${Math.max(0, dy)}px`);
    sheet.style.setProperty('--sheet-height', `${active.height + Math.max(0, -dy)}px`);
  };
  const finish = (event: PointerEvent<HTMLButtonElement>) => {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    drag.current = null;
    const sheet = event.currentTarget.parentElement!;
    delete sheet.dataset.dragging;
    sheet.style.removeProperty('--sheet-height');
    sheet.style.removeProperty('--sheet-pull');
    if (event.type !== 'pointerup' || !moved.current) return;
    const dy = event.clientY - active.startY;
    const flick = dy > 32 && dy / Math.max(1, event.timeStamp - active.startedAt) > 0.8;
    if (flick || dy > Math.min(120, active.height * 0.28)) onDismiss();
    else if (Math.abs(dy) >= 32) setExpanded(dy < 0);
  };
  return <>
    <div className="composer-sheet__body" id={bodyId}>{children}</div>
    <button type="button" className="composer-sheet__handle" aria-controls={bodyId} aria-expanded={expanded}
      aria-label={expanded ? tx('收起面板', 'Collapse panel') : tx('展开面板', 'Expand panel')}
      onPointerDown={start} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
      onClick={event => {
        if (!moved.current || event.detail === 0) setExpanded(value => !value);
      }} />
  </>;
}
