import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Maximize2, Minimize2, RotateCcw, ScanSearch, ZoomIn, ZoomOut } from "lucide-react";

import { computeSvgReadability, type SvgMetrics } from "@/components/chat/svg-readability";
import { cn } from "@/lib/utils";
import "./svg-responsive-stage.css";

type InlineViewMode = "auto" | "fit" | "readable";

const MIN_INLINE_ZOOM = 1;
const MAX_INLINE_ZOOM = 2.5;
const INLINE_ZOOM_STEP = 0.25;
const DRAG_SLOP_PX = 6;

function clampInlineZoom(value: number): number {
  return Math.min(MAX_INLINE_ZOOM, Math.max(MIN_INLINE_ZOOM, Math.round(value * 100) / 100));
}

export function SvgResponsiveStage({
  metrics,
  label,
  streaming = false,
  onOpenViewer,
  className,
  viewportId,
  viewportStyle,
  children,
}: {
  metrics: SvgMetrics | null;
  label: string;
  streaming?: boolean;
  onOpenViewer?: () => void;
  className?: string;
  viewportId?: string;
  viewportStyle?: CSSProperties;
  children: ReactNode;
}) {
  useUiLocale();
  const hostRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [viewMode, setViewMode] = useState<InlineViewMode>("auto");
  const [zoom, setZoom] = useState(1);
  const [scrollEdge, setScrollEdge] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });
  const [dragging, setDragging] = useState(false);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startScrollLeft: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => {
      const next = Math.round(host.clientWidth || host.getBoundingClientRect().width);
      if (next > 0) {
        setContainerWidth((prev) => (prev === next ? prev : next));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  const readability = useMemo(
    () => computeSvgReadability(metrics, containerWidth),
    [metrics, containerWidth],
  );

  const isConstrained = Boolean(!streaming && readability?.isConstrained);
  const effectiveMode: "fit" | "readable" = streaming
    ? "fit"
    : viewMode === "fit"
      ? "fit"
      : viewMode === "readable" || isConstrained
        ? "readable"
        : "fit";
  const effectiveZoom = streaming ? 1 : zoom;

  const targetWidth = useMemo(() => {
    if (streaming || containerWidth <= 0) return undefined;
    if (effectiveMode === "readable" && readability) {
      const base = Math.max(containerWidth, readability.minReadableWidth);
      return Math.round(base * effectiveZoom);
    }
    if (effectiveZoom > 1) {
      return Math.round(containerWidth * effectiveZoom);
    }
    return undefined;
  }, [containerWidth, effectiveMode, effectiveZoom, readability, streaming]);

  const isScrollable = Boolean(targetWidth && containerWidth > 0 && targetWidth > containerWidth + 2);

  const updateScrollEdges = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const maxScroll = scroller.scrollWidth - scroller.clientWidth;
    const left = scroller.scrollLeft > 2;
    const right = maxScroll > 2 && scroller.scrollLeft < maxScroll - 2;
    setScrollEdge((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    updateScrollEdges();
  }, [targetWidth, containerWidth, updateScrollEdges]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest?.("button")) return;
    const scroller = scrollRef.current;
    if (!scroller || scroller.scrollWidth <= scroller.clientWidth + 2) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startScrollLeft: scroller.scrollLeft,
      moved: false,
    };
    scroller.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const scroller = scrollRef.current;
    if (!drag || !scroller || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    if (!drag.moved && Math.abs(dx) > DRAG_SLOP_PX) {
      drag.moved = true;
      setDragging(true);
    }
    if (drag.moved) {
      scroller.scrollLeft = drag.startScrollLeft - dx;
      updateScrollEdges();
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    scrollRef.current?.releasePointerCapture?.(event.pointerId);
    if (drag.moved) {
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
    setDragging(false);
  };

  const handleSurfaceClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if ((event.target as HTMLElement | null)?.closest?.("button")) return;
    if (!streaming && onOpenViewer) {
      onOpenViewer();
    }
  };

  const handleSurfaceKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (streaming || !onOpenViewer) return;
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onOpenViewer();
    }
  };

  const toggleMode = () => {
    setZoom(1);
    setViewMode((prev) => {
      if (prev === "fit") return "readable";
      if (prev === "readable") return "fit";
      return isConstrained ? "fit" : "readable";
    });
  };

  const stepZoom = (delta: number) => {
    setZoom((prev) => clampInlineZoom(prev + delta));
  };

  const resetInline = () => {
    setZoom(1);
    setViewMode("auto");
    if (scrollRef.current) {
      scrollRef.current.scrollLeft = 0;
      updateScrollEdges();
    }
  };

  const showControls = !streaming && (isConstrained || effectiveZoom > 1 || viewMode !== "auto");
  const scalePercent = Math.round(effectiveZoom * 100);
  const hasInlineOverride = effectiveZoom > 1 || viewMode !== "auto";
  const canZoomOut = effectiveZoom > MIN_INLINE_ZOOM + 1e-6;
  const canZoomIn = effectiveZoom < MAX_INLINE_ZOOM - 1e-6;

  const canvasStyle: CSSProperties | undefined = targetWidth
    ? { width: `${targetWidth}px`, minWidth: `${targetWidth}px` }
    : undefined;

  return (
    <div
      className={cn("svg-responsive", className)}
      data-constrained={isConstrained ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      data-mode={effectiveMode}
      data-scroll-left={scrollEdge.left ? "true" : undefined}
      data-scroll-right={scrollEdge.right ? "true" : undefined}
      data-scrollable={isScrollable ? "true" : undefined}
      data-zoomable={!streaming && Boolean(onOpenViewer) ? "true" : undefined}
      ref={hostRef}
    >
      <div
        aria-label={!streaming && onOpenViewer ? `查看 ${label}` : undefined}
        className="svg-responsive__scroll"
        id={viewportId}
        onClick={handleSurfaceClick}
        onKeyDown={handleSurfaceKeyDown}
        onPointerCancel={handlePointerUp}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onScroll={updateScrollEdges}
        ref={scrollRef}
        role={!streaming && onOpenViewer ? "button" : undefined}
        style={viewportStyle}
        tabIndex={!streaming && onOpenViewer ? 0 : undefined}
      >
        <div className="svg-responsive__canvas" style={canvasStyle}>
          {children}
        </div>
      </div>

      {showControls && (
        <div
          aria-label={`${label} 视图控制`}
          className="svg-responsive__controls"
          role="group"
        >
          <button
            aria-label={translateUi("缩小图形", "Zoom out graphic")}
            className="svg-responsive__btn"
            disabled={!canZoomOut}
            onClick={() => stepZoom(-INLINE_ZOOM_STEP)}
            title={translateUi("缩小", "Zoom out")}
            type="button"
          >
            <ZoomOut className="size-3.5" aria-hidden="true" />
          </button>
          <span className="svg-responsive__status" aria-live="polite">
            {effectiveZoom > 1 ? `${scalePercent}%` : effectiveMode === "readable" ? "可读" : translateUi("适应", "Fit")}
          </span>
          <button
            aria-label={translateUi("放大图形", "Zoom in graphic")}
            className="svg-responsive__btn"
            disabled={!canZoomIn}
            onClick={() => stepZoom(INLINE_ZOOM_STEP)}
            title={translateUi("放大", "Zoom in")}
            type="button"
          >
            <ZoomIn className="size-3.5" aria-hidden="true" />
          </button>
          <button
            aria-label={effectiveMode === "readable" ? translateUi("适应容器宽度", "Fit container width") : translateUi("恢复可读宽度", "Restore readable width")}
            className="svg-responsive__btn"
            onClick={toggleMode}
            title={effectiveMode === "readable" ? translateUi("适应容器宽度", "Fit container width") : translateUi("恢复可读宽度", "Restore readable width")}
            type="button"
          >
            {effectiveMode === "readable" ? (
              <Minimize2 className="size-3.5" aria-hidden="true" />
            ) : (
              <ScanSearch className="size-3.5" aria-hidden="true" />
            )}
          </button>
          {hasInlineOverride && (
            <button
              aria-label={translateUi("恢复默认比例", "Reset scale")}
              className="svg-responsive__btn"
              onClick={resetInline}
              title={translateUi("恢复默认比例", "Reset scale")}
              type="button"
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
            </button>
          )}
          {onOpenViewer && (
            <button
              aria-label={`放大查看 ${label}`}
              className="svg-responsive__btn"
              onClick={onOpenViewer}
              title={translateUi("放大查看", "Enlarge")}
              type="button"
            >
              <Maximize2 className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
