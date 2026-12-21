import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isNativeApp } from "@/lib/native-bridge";

/** Matches the phone breakpoint used by the workspace CSS (index.css). */
const PHONE_LAYOUT_QUERY = "(max-width: 1024px)";

export function usePhoneLayout() {
  const [isPhone, setIsPhone] = useState(
    () => isNativeApp() || window.matchMedia(PHONE_LAYOUT_QUERY).matches,
  );
  useEffect(() => {
    // APK 内强制手机布局：不跟随窗口宽度变化
    if (isNativeApp()) {
      setIsPhone(true);
      return;
    }
    const query = window.matchMedia(PHONE_LAYOUT_QUERY);
    const update = () => setIsPhone(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return isPhone;
}

/**
 * Mouse drag-to-scroll for horizontally overflowing rows (e.g. the composer
 * capability toolbar). Touch keeps its native swipe, and the handlers are
 * inert when the row fits — so ordinary clicks on the row's buttons keep
 * working. While an overflow exists the element gets `data-draggable="true"`
 * (grab cursor affordance); during an active drag it gets `is-drag-scrolling`.
 *
 * Deliberately NOT using pointer capture: capture retargets the click derived
 * from a tap to the capture element, breaking plain clicks on the row's
 * buttons. Instead we track the drag with window-level listeners, which keeps
 * taps on the button target and still lets the drag follow the cursor even
 * when it drifts outside the row. The click that follows a real drag is
 * suppressed via a flag consumed in capture phase (only a click matching the
 * drag — release over the same button or inside the row — passes through it).
 */
export function useHorizontalDragScroll<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startScrollLeft: number;
  } | null>(null);
  const suppressClick = useRef(false);
  /** Clears the suppression flag shortly after a drag that produced no
   *  derived click, so a later click on a toolbar button is not eaten. */
  const resetSuppressTimer = useRef<number | null>(null);
  const bound = useRef<{
    move: (event: PointerEvent) => void;
    up: (event: PointerEvent) => void;
  } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      el.dataset.draggable =
        el.scrollWidth > el.clientWidth + 1 ? "true" : "false";
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (bound.current) {
        window.removeEventListener("pointermove", bound.current.move);
        window.removeEventListener("pointerup", bound.current.up);
        window.removeEventListener("pointercancel", bound.current.up);
        bound.current = null;
      }
      if (resetSuppressTimer.current !== null) {
        window.clearTimeout(resetSuppressTimer.current);
        resetSuppressTimer.current = null;
      }
    };
  }, []);

  const stopDrag = useCallback(() => {
    if (!bound.current) return;
    window.removeEventListener("pointermove", bound.current.move);
    window.removeEventListener("pointerup", bound.current.up);
    window.removeEventListener("pointercancel", bound.current.up);
    bound.current = null;
    drag.current = null;
    if (ref.current) ref.current.classList.remove("is-drag-scrolling");
    // The derived click (if any) fires in the same task as pointerup and
    // consumes the flag via onClickCapture; anything later must pass.
    if (resetSuppressTimer.current !== null) {
      window.clearTimeout(resetSuppressTimer.current);
    }
    resetSuppressTimer.current = window.setTimeout(() => {
      suppressClick.current = false;
      resetSuppressTimer.current = null;
    }, 250);
  }, []);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<T>) => {
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      const el = ref.current;
      if (!el || el.scrollWidth <= el.clientWidth + 1) return;
      suppressClick.current = false;
      drag.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startScrollLeft: el.scrollLeft,
      };
      el.classList.add("is-drag-scrolling");
      const move = (native: PointerEvent) => {
        const state = drag.current;
        const target = ref.current;
        if (!state || !target || native.pointerId !== state.pointerId) return;
        const dx = native.clientX - state.startX;
        if (Math.abs(dx) > 4) suppressClick.current = true;
        target.scrollLeft = state.startScrollLeft - dx;
        if (native.cancelable) native.preventDefault();
      };
      const up = (native: PointerEvent) => {
        if (native.pointerId !== drag.current?.pointerId) return;
        stopDrag();
      };
      bound.current = { move, up };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", up);
    },
    [stopDrag],
  );

  const onClickCapture = useCallback((event: React.MouseEvent<T>) => {
    if (!suppressClick.current) return;
    suppressClick.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  return { ref, onPointerDown, onClickCapture };
}
