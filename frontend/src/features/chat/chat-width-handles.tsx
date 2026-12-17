import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useWidthResize } from "@/components/layout/use-workspace-rail-resize";
import { tx } from "@/lib/i18n";

const minimum = 500;
const storageKey = "lg-chat-content-width";

export function ChatWidthHandles({ canvasRef }: { canvasRef: RefObject<HTMLDivElement | null> }) {
  const boundsRef = useRef<HTMLDivElement>(null);
  const [maximum, setMaximum] = useState(0);
  const [preferred, setPreferred] = useState(() => {
    const saved = Number(window.localStorage.getItem(storageKey));
    return Number.isFinite(saved) && saved >= minimum ? saved : 760;
  });
  const width = Math.min(preferred, maximum);
  const preview = useCallback((next: number) => {
    canvasRef.current?.style.setProperty("--chat-content-width", `${next}px`);
  }, [canvasRef]);
  const commit = useCallback((next: number) => {
    setPreferred(next);
    window.localStorage.setItem(storageKey, String(next));
  }, []);

  // Measure the space between the gutters independently of the user's preferred width.
  useLayoutEffect(() => {
    const bounds = boundsRef.current;
    if (!bounds || typeof ResizeObserver === "undefined") return;
    const measure = () => setMaximum(Math.floor(bounds.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bounds);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (width >= minimum) preview(width);
    return () => { canvas?.style.removeProperty("--chat-content-width"); };
  }, [canvasRef, preview, width]);

  const options = { width, minimum, maximum, disabled: maximum <= minimum, setWidth: commit, onPreviewWidth: preview };
  const left = useWidthResize({ ...options, edge: "chat-left" });
  const right = useWidthResize({ ...options, edge: "chat-right" });
  return (
    <div className="chat-width-bounds" ref={boundsRef}>
      {maximum > minimum && (
        <div className="chat-width-guide">
          {[left, right].map((resize, index) => (
            <div
              key={index}
              className="width-handle"
              role="separator"
              aria-orientation="vertical"
              aria-label={index === 0 ? tx("调整对话宽度（左侧）", "Resize conversation from left") : tx("调整对话宽度（右侧）", "Resize conversation from right")}
              aria-valuemin={minimum}
              aria-valuemax={maximum}
              aria-valuenow={width}
              tabIndex={0}
              onPointerDown={resize.begin}
              onKeyDown={resize.onKeyDown}
            />
          ))}
        </div>
      )}
    </div>
  );
}
