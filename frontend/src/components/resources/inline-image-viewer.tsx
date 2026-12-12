import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Maximize2, RotateCcw, ZoomIn, ZoomOut } from "lucide-react";

import { ImageLightbox } from "@/components/chat/image-lightbox";

const MIN_SCALE = 0.25;
const MAX_SCALE = 5;
const ZOOM_FACTOR = 1.25;
const WHEEL_SENSITIVITY = 0.0022;
const STAGE_PADDING = 16;
const FIT_MAX_UPSCALE = 4;
const DOUBLE_TAP_MS = 320;
const TAP_SLOP = 24;

type Point = { x: number; y: number };

type PinchState = {
  distance: number;
  midpoint: Point;
  unpannedCenter: Point;
  scale: number;
  offset: Point;
};

type DragState = {
  pointerId: number;
  origin: Point;
  offset: Point;
  moved: number;
};

interface InlineImageViewerProps {
  alt: string;
  isSvg?: boolean;
  src: string;
}

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
}

function distanceBetween(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function midpointOf(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * 资料库内嵌图片交互画布：支持鼠标滚轮以光标为锚点缩放、拖拽平移、双指捏合、
 * 双击缩放/还原与底部悬浮工具条，适用于 PNG/JPG/WebP/GIF/AVIF/SVG 等多格式。
 */
export function InlineImageViewer({ alt, isSvg = false, src }: InlineImageViewerProps) {
  useUiLocale();
  const imageRef = useRef<HTMLImageElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const percentRef = useRef<HTMLSpanElement | null>(null);
  const stageSizeRef = useRef<{ width: number; height: number } | null>(null);
  const [surfaceEl, setSurfaceEl] = useState<HTMLDivElement | null>(null);
  const bindSurface = useCallback((node: HTMLDivElement | null) => {
    setSurfaceEl(node);
  }, []);

  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState<Point>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [decodeError, setDecodeError] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [fit, setFit] = useState<{ width: number; height: number } | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);

  const scaleRef = useRef(1);
  const offsetRef = useRef<Point>({ x: 0, y: 0 });
  const pointersRef = useRef(new Map<number, Point>());
  const pinchRef = useRef<PinchState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const lastTapRef = useRef<{ at: number; point: Point } | null>(null);

  const offsetBounds = useCallback(
    (nextScale: number): Point => {
      const cached = stageSizeRef.current;
      let width = cached?.width ?? 0;
      let height = cached?.height ?? 0;
      if (!width || !height) {
        const stage = stageRef.current;
        if (!stage) return { x: 0, y: 0 };
        width = stage.offsetWidth;
        height = stage.offsetHeight;
      }
      const surfaceW = surfaceEl?.clientWidth ?? width;
      const surfaceH = surfaceEl?.clientHeight ?? height;
      return {
        x: Math.max(0, (width * nextScale - surfaceW) / 2 + STAGE_PADDING),
        y: Math.max(0, (height * nextScale - surfaceH) / 2 + STAGE_PADDING),
      };
    },
    [surfaceEl],
  );

  const syncDomTransform = useCallback((nextScale: number, nextOffset: Point) => {
    const stage = stageRef.current;
    if (stage) {
      stage.style.transform = `translate(${nextOffset.x}px, ${nextOffset.y}px) scale(${nextScale})`;
      stage.classList.toggle("is-zoomed", nextScale > 1);
    }
    const percentNode = percentRef.current;
    if (percentNode) {
      const pct = Math.round(nextScale * 100);
      percentNode.textContent = `${pct}%`;
      percentNode.setAttribute("aria-label", `当前缩放 ${pct}%`);
    }
  }, []);

  const apply = useCallback(
    (nextScale: number, nextOffset: Point, options?: { directOnly?: boolean }) => {
      const bounds = nextScale <= 1 ? { x: 0, y: 0 } : offsetBounds(nextScale);
      const clamped = {
        x: Math.min(bounds.x, Math.max(-bounds.x, nextOffset.x)),
        y: Math.min(bounds.y, Math.max(-bounds.y, nextOffset.y)),
      };
      scaleRef.current = nextScale;
      offsetRef.current = clamped;
      if (options?.directOnly) {
        syncDomTransform(nextScale, clamped);
        return;
      }
      setScale(nextScale);
      setOffset(clamped);
    },
    [offsetBounds, syncDomTransform],
  );

  const reset = useCallback(() => apply(1, { x: 0, y: 0 }), [apply]);

  const measureFit = useCallback(() => {
    const image = imageRef.current;
    const surface = surfaceEl;
    if (!image || !surface) return;
    const naturalWidth = image.naturalWidth;
    const naturalHeight = image.naturalHeight;
    if (!naturalWidth || !naturalHeight) return;
    const availW = Math.max(0, surface.clientWidth - STAGE_PADDING * 2);
    const availH = Math.max(0, surface.clientHeight - STAGE_PADDING * 2);
    if (!availW || !availH) return;
    const ratio = Math.min(availW / naturalWidth, availH / naturalHeight, FIT_MAX_UPSCALE);
    setNaturalSize({ width: naturalWidth, height: naturalHeight });
    setFit({
      width: Math.max(1, Math.floor(naturalWidth * ratio)),
      height: Math.max(1, Math.floor(naturalHeight * ratio)),
    });
  }, [surfaceEl]);

  const zoomAround = useCallback(
    (factor: number, clientPoint?: Point) => {
      const current = scaleRef.current;
      const next = clampScale(current * factor);
      if (next === current) return;
      let anchor: Point = { x: 0, y: 0 };
      const stage = stageRef.current;
      if (clientPoint && stage) {
        const rect = stage.getBoundingClientRect();
        anchor = {
          x: clientPoint.x - (rect.left + rect.width / 2) + offsetRef.current.x,
          y: clientPoint.y - (rect.top + rect.height / 2) + offsetRef.current.y,
        };
      }
      const from = offsetRef.current;
      const ratio = next / current;
      apply(next, {
        x: anchor.x - (anchor.x - from.x) * ratio,
        y: anchor.y - (anchor.y - from.y) * ratio,
      });
    },
    [apply],
  );

  useEffect(() => {
    setDecodeError(false);
    pointersRef.current.clear();
    pinchRef.current = null;
    dragRef.current = null;
    lastTapRef.current = null;
    setDragging(false);
    scaleRef.current = 1;
    offsetRef.current = { x: 0, y: 0 };
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setFit(null);
    setNaturalSize(null);
    measureFit();
  }, [measureFit, src]);

  useEffect(() => {
    if (!surfaceEl) return;
    measureFit();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measureFit);
      return () => window.removeEventListener("resize", measureFit);
    }
    const observer = new ResizeObserver(measureFit);
    observer.observe(surfaceEl);
    return () => observer.disconnect();
  }, [measureFit, surfaceEl]);

  useLayoutEffect(() => {
    apply(scaleRef.current, offsetRef.current);
  }, [apply, fit]);

  // 原生非 passive 监听：拦截滚轮默认滚动，在预览框内任何位置都能直接缩放。
  useEffect(() => {
    if (!surfaceEl) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.deltaY === 0) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1;
      const factor = Math.exp(-event.deltaY * unit * WHEEL_SENSITIVITY);
      zoomAround(factor, { x: event.clientX, y: event.clientY });
    };
    surfaceEl.addEventListener("wheel", handleWheel, { passive: false });
    return () => surfaceEl.removeEventListener("wheel", handleWheel);
  }, [surfaceEl, zoomAround]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest?.("button, .inline-image-viewer__toolbar")) return;
    surfaceEl?.setPointerCapture?.(event.pointerId);
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    const stage = stageRef.current;
    if (stage && pointersRef.current.size === 1) {
      stageSizeRef.current = { width: stage.offsetWidth, height: stage.offsetHeight };
    }

    if (pointersRef.current.size === 2) {
      const [first, second] = [...pointersRef.current.values()];
      const rect = stage?.getBoundingClientRect();
      const unpannedCenter = rect
        ? {
            x: rect.left + rect.width / 2 - offsetRef.current.x,
            y: rect.top + rect.height / 2 - offsetRef.current.y,
          }
        : { x: 0, y: 0 };
      if (stage) {
        stageSizeRef.current = { width: stage.offsetWidth, height: stage.offsetHeight };
      }
      pinchRef.current = {
        distance: distanceBetween(first, second),
        midpoint: midpointOf(first, second),
        unpannedCenter,
        scale: scaleRef.current,
        offset: offsetRef.current,
      };
      dragRef.current = null;
      setDragging(true);
      return;
    }
    if (pointersRef.current.size > 2) return;
    dragRef.current = {
      pointerId: event.pointerId,
      origin: { x: event.clientX, y: event.clientY },
      offset: offsetRef.current,
      moved: 0,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const points = [...pointersRef.current.values()];

    if (points.length >= 2 && pinchRef.current) {
      const pinch = pinchRef.current;
      const [first, second] = points;
      const spread = distanceBetween(first, second);
      const next = clampScale(pinch.scale * (spread / (pinch.distance || 1)));
      const center = midpointOf(first, second);
      const toLocal = (point: Point): Point => ({
        x: point.x - pinch.unpannedCenter.x,
        y: point.y - pinch.unpannedCenter.y,
      });
      const m0 = toLocal(pinch.midpoint);
      const m1 = toLocal(center);
      const k = next / pinch.scale;
      apply(
        next,
        {
          x: m1.x - k * (m0.x - pinch.offset.x),
          y: m1.y - k * (m0.y - pinch.offset.y),
        },
        { directOnly: true },
      );
      return;
    }

    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.origin.x;
    const dy = event.clientY - drag.origin.y;
    const wasMoved = drag.moved > 2;
    drag.moved = Math.max(drag.moved, Math.hypot(dx, dy));
    if (!wasMoved && drag.moved > 2) {
      stageRef.current?.classList.add("is-dragging");
    }
    apply(
      scaleRef.current,
      { x: drag.offset.x + dx, y: drag.offset.y + dy },
      { directOnly: true },
    );
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const tracked = pointersRef.current.delete(event.pointerId);
    surfaceEl?.releasePointerCapture?.(event.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;

    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      dragRef.current = null;
      const isTap = tracked && drag.moved <= TAP_SLOP;
      if (isTap) {
        const now = Date.now();
        const point = { x: event.clientX, y: event.clientY };
        const last = lastTapRef.current;
        if (last && now - last.at <= DOUBLE_TAP_MS && distanceBetween(last.point, point) <= TAP_SLOP) {
          lastTapRef.current = null;
          stageSizeRef.current = null;
          stageRef.current?.classList.remove("is-dragging");
          setDragging(false);
          if (
            scaleRef.current !== 1 ||
            Math.round(offsetRef.current.x) !== 0 ||
            Math.round(offsetRef.current.y) !== 0
          ) {
            reset();
          } else {
            zoomAround(2, point);
          }
          return;
        } else {
          lastTapRef.current = { at: now, point };
        }
      } else {
        lastTapRef.current = null;
      }
    }
    if (pointersRef.current.size === 0) {
      stageSizeRef.current = null;
      stageRef.current?.classList.remove("is-dragging");
      setDragging(false);
      setScale(scaleRef.current);
      setOffset(offsetRef.current);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "=" || event.key === "+") {
      event.preventDefault();
      zoomAround(ZOOM_FACTOR);
    } else if (event.key === "-") {
      event.preventDefault();
      zoomAround(1 / ZOOM_FACTOR);
    } else if (event.key === "0") {
      event.preventDefault();
      reset();
    }
  };

  if (decodeError) {
    return (
      <div className="inline-image-viewer inline-image-viewer--error" role="alert">
        {translateUi("当前浏览器无法解码此图片格式，请下载后查看。", "This browser cannot decode this image format. Download it to view.")}
      </div>
    );
  }

  const zoomsIn = scale < MAX_SCALE - 1e-6;
  const zoomsOut = scale > MIN_SCALE + 1e-6;
  const hasTransform =
    scale !== 1 || Math.round(offset.x) !== 0 || Math.round(offset.y) !== 0;
  const nativeScale =
    fit && naturalSize && fit.width > 0
      ? clampScale(naturalSize.width / fit.width)
      : null;
  const showNativeScaleAction =
    nativeScale != null && Math.abs(nativeScale - 1) > 0.08;

  return (
    <div className="inline-image-viewer">
      <div
        aria-label={`图片预览 ${alt}`}
        className="inline-image-viewer__surface"
        onKeyDown={handleKeyDown}
        onPointerCancel={handlePointerUp}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        ref={bindSurface}
        tabIndex={0}
      >
        <div
          className={`inline-image-viewer__stage${scale > 1 ? " is-zoomed" : ""}${
            dragging ? " is-dragging" : ""
          }`}
          data-surface-tone={isSvg ? "canvas" : "neutral"}
          ref={stageRef}
          style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }}
        >
          <img
            alt={alt}
            className="inline-image-viewer__image"
            draggable={false}
            onDragStart={(event) => event.preventDefault()}
            onError={() => setDecodeError(true)}
            onLoad={measureFit}
            ref={imageRef}
            src={src}
            style={fit ? { width: fit.width, height: fit.height } : undefined}
          />
        </div>

        <div aria-label={translateUi("图片缩放工具", "Image zoom tools")} className="inline-image-viewer__toolbar" role="toolbar">
          <button
            aria-label={translateUi("缩小图片", "Zoom out image")}
            disabled={!zoomsOut}
            onClick={() => zoomAround(1 / ZOOM_FACTOR)}
            title={translateUi("缩小（滚轮下滚 / 双指捏合）", "Zoom out (scroll down / pinch)")}
            type="button"
          >
            <ZoomOut className="size-3.5" />
          </button>
          <span
            aria-label={`当前缩放 ${Math.round(scale * 100)}%`}
            className="inline-image-viewer__percent"
            ref={percentRef}
          >
            {Math.round(scale * 100)}%
          </span>
          <button
            aria-label={translateUi("放大图片", "Zoom in image")}
            disabled={!zoomsIn}
            onClick={() => zoomAround(ZOOM_FACTOR)}
            title={translateUi("放大（滚轮上滚 / 双指张开）", "Zoom in (scroll up / spread fingers)")}
            type="button"
          >
            <ZoomIn className="size-3.5" />
          </button>
          <button
            aria-label={translateUi("重置缩放", "Reset zoom")}
            disabled={!hasTransform}
            onClick={reset}
            title={translateUi("适应窗口（双击也可还原）", "Fit window (or double-click to reset)")}
            type="button"
          >
            <RotateCcw className="size-3.5" />
            {translateUi("适应", "Fit")}
          </button>
          {showNativeScaleAction && nativeScale != null ? (
            <button
              aria-label={translateUi("原始比例", "Original scale")}
              disabled={Math.abs(scale - nativeScale) < 0.02}
              onClick={() => apply(nativeScale, { x: 0, y: 0 })}
              title={translateUi("按原始尺寸查看（1:1）", "View at original size (1:1)")}
              type="button"
            >
              1:1
            </button>
          ) : null}
          <button
            aria-label={translateUi("全屏查看", "View fullscreen")}
            onClick={() => setLightboxOpen(true)}
            title={translateUi("全屏查看", "View fullscreen")}
            type="button"
          >
            <Maximize2 className="size-3.5" />
          </button>
        </div>
      </div>

      <ImageLightbox
        alt={alt}
        dialogTitle={`图片预览 · ${alt}`}
        onOpenChange={setLightboxOpen}
        open={lightboxOpen}
        src={src}
        surfaceTone={isSvg ? "canvas" : "dark"}
      />
    </div>
  );
}
