import { useLayoutEffect, type RefObject } from "react";

/** Fit the chat to the visible area when the keyboard overlays the layout viewport. */
export function useMobileChatViewport(canvas: RefObject<HTMLDivElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    const main = canvas.current?.closest<HTMLElement>(".workspace-main--chat");
    const viewport = window.visualViewport;
    if (!enabled || !main) return;

    let frame = 0;
    const root = document.documentElement;
    let width = root.clientWidth;
    let idleHeight = root.clientHeight;
    const clear = () => {
      main.style.removeProperty("--chat-visible-height");
      main.style.removeProperty("--chat-bottom-safe-area");
      main.removeAttribute("data-chat-keyboard");
      root.style.removeProperty("--chat-sheet-inset");
      root.style.removeProperty("--chat-sheet-height");
    };
    const update = () => {
      frame = 0;
      if (viewport && Math.abs(viewport.scale - 1) > 0.01) { clear(); return; }
      const editing = document.activeElement?.matches('textarea, input:not([type=button]), [contenteditable=true]');
      const visible = viewport?.height ?? window.innerHeight;
      const bottom = visible + (viewport?.offsetTop ?? 0);
      const covered = Math.max(0, root.clientHeight - bottom);
      // Android adjustResize shrinks the layout itself. Only an overlay keyboard
      // needs an extra inset on the portaled sheets, never a second translation.
      if (!editing || root.clientWidth !== width) {
        idleHeight = root.clientHeight;
        width = root.clientWidth;
      }
      const keyboard = Boolean(editing && Math.max(covered, idleHeight - visible) > 80);
      const height = bottom - Math.max(0, main.getBoundingClientRect().top);
      if (height <= 0) { clear(); return; }
      main.style.setProperty("--chat-visible-height", `${Math.floor(height)}px`);
      main.toggleAttribute("data-chat-keyboard", keyboard);
      root.style.setProperty("--chat-sheet-inset", `${Math.round(covered)}px`);
      root.style.setProperty("--chat-sheet-height", `${Math.floor(visible)}px`);
      if (keyboard) {
        main.style.setProperty("--chat-bottom-safe-area", "0px");
      } else {
        main.style.removeProperty("--chat-bottom-safe-area");
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    document.addEventListener("focusin", schedule);
    document.addEventListener("focusout", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      document.removeEventListener("focusin", schedule);
      document.removeEventListener("focusout", schedule);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
      clear();
    };
  }, [canvas, enabled]);
}
