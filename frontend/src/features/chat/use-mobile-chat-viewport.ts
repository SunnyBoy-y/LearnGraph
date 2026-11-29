import { useLayoutEffect, type RefObject } from "react";

/** Fit the chat to the visible area when the keyboard overlays the layout viewport. */
export function useMobileChatViewport(canvas: RefObject<HTMLDivElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    const main = canvas.current?.closest<HTMLElement>(".workspace-main--chat");
    const viewport = window.visualViewport;
    if (!enabled || !main || !viewport) return;

    let frame = 0;
    const clear = () => {
      main.style.removeProperty("--chat-visible-height");
      main.style.removeProperty("--chat-bottom-safe-area");
    };
    const update = () => {
      frame = 0;
      if (Math.abs(viewport.scale - 1) > 0.01) { clear(); return; }
      const bottom = viewport.height + viewport.offsetTop;
      const height = bottom - Math.max(0, main.getBoundingClientRect().top);
      if (height <= 0) { clear(); return; }
      main.style.setProperty("--chat-visible-height", `${Math.floor(height)}px`);
      if (document.documentElement.clientHeight - bottom > 80) {
        main.style.setProperty("--chat-bottom-safe-area", "0px");
      } else {
        main.style.removeProperty("--chat-bottom-safe-area");
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    viewport.addEventListener("resize", schedule);
    viewport.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
      clear();
    };
  }, [canvas, enabled]);
}
