import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle, Maximize2, Minus, Plus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useFileStreamUrl } from "@/hooks/use-file-stream-url";
import { cn } from "@/lib/utils";

const ZOOM_MIN = 0.25;
const ZOOM_MAX = 5;
const ZOOM_STEP = 0.25;
const STAGE_PADDING = 16;

function clampZoom(value: number) {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(value * 100) / 100));
}

function readStageSize(node: HTMLDivElement) {
  // 使用外框尺寸，避免缩放后出现滚动条导致 clientWidth/clientHeight 缩小并触发循环重算。
  const rect = node.getBoundingClientRect();
  const rawWidth = rect.width || node.offsetWidth || node.clientWidth;
  const rawHeight = rect.height || node.offsetHeight || node.clientHeight;
  return {
    width: Math.max(Math.floor(rawWidth - STAGE_PADDING * 2), 0),
    height: Math.max(Math.floor(rawHeight - STAGE_PADDING * 2), 0),
  };
}

/**
 * 学习工作台的图片查看区。
 *
 * 图片是这一屏的视觉中心：按真实宽高比铺满可用空间，超出时滚动查看，缩放通过
 * 底部一条轻量工具栏完成。这里刻意不套卡片、不加阴影——外层容器已经给足了边界。
 * 宽窄屏切换只改变外层布局，本组件保持挂载，因此缩放状态不会丢。
 */
export function DocumentImageViewer({
  alt,
  className,
  fileId,
  url = "",
}: {
  alt: string;
  className?: string;
  fileId?: string;
  url?: string;
}) {
  useUiLocale();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageNode, setStageNode] = useState<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const { source: streamed, failed, loading } = useFileStreamUrl(url ? undefined : fileId);
  const source = url || streamed;
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState(1);
  const [decodeError, setDecodeError] = useState(false);

  const setStageElement = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    setStageNode(node);
  }, []);

  const updateNatural = useCallback((image: HTMLImageElement) => {
    const width = image.naturalWidth || image.clientWidth;
    const height = image.naturalHeight || image.clientHeight;
    if (!width || !height) return;
    setNatural((current) =>
      current.width === width && current.height === height
        ? current
        : { width, height },
    );
  }, []);

  useEffect(() => {
    if (!stageNode) return;
    const measure = () => {
      const next = readStageSize(stageNode);
      setStage((current) =>
        current.width === next.width && current.height === next.height
          ? current
          : next,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(stageNode);
    return () => observer.disconnect();
  }, [stageNode]);

  useEffect(() => {
    setDecodeError(false);
    const image = imageRef.current;
    if (image && image.complete && image.naturalWidth > 0 && image.naturalHeight > 0) {
      updateNatural(image);
      return;
    }
    setNatural({ width: 0, height: 0 });
  }, [source, updateNatural]);

  const fitted = useMemo(() => {
    if (!natural.width || !natural.height || !stage.width || !stage.height) {
      return undefined;
    }
    const ratio = natural.width / natural.height;
    const raw =
      ratio >= stage.width / stage.height
        ? { width: stage.width, height: stage.width / ratio }
        : { width: stage.height * ratio, height: stage.height };
    return {
      width: Math.max(1, Math.floor(raw.width)),
      height: Math.max(1, Math.floor(raw.height)),
    };
  }, [natural, stage]);

  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const zoomAnchorRef = useRef<{
    relX: number;
    relY: number;
    anchorX: number;
    anchorY: number;
  } | null>(null);

  const applyZoom = useCallback(
    (updater: number | ((current: number) => number), anchor?: { x: number; y: number }) => {
      const current = zoomRef.current;
      const next = clampZoom(typeof updater === "function" ? updater(current) : updater);
      if (next === current) return;
      const node = stageRef.current;
      if (node && fitted) {
        const clientWidth = node.clientWidth || stage.width + STAGE_PADDING * 2;
        const clientHeight = node.clientHeight || stage.height + STAGE_PADDING * 2;
        const anchorX = anchor?.x ?? clientWidth / 2;
        const anchorY = anchor?.y ?? clientHeight / 2;
        const oldW = fitted.width * current;
        const oldH = fitted.height * current;
        const oldOffsetX = Math.max(STAGE_PADDING, (clientWidth - oldW) / 2);
        const oldOffsetY = Math.max(STAGE_PADDING, (clientHeight - oldH) / 2);
        zoomAnchorRef.current = {
          relX: oldW > 0 ? (node.scrollLeft + anchorX - oldOffsetX) / oldW : 0.5,
          relY: oldH > 0 ? (node.scrollTop + anchorY - oldOffsetY) / oldH : 0.5,
          anchorX,
          anchorY,
        };
      }
      zoomRef.current = next;
      setZoom(next);
    },
    [fitted, stage.height, stage.width],
  );

  useLayoutEffect(() => {
    const pending = zoomAnchorRef.current;
    const node = stageRef.current;
    if (!pending || !node || !fitted) return;
    zoomAnchorRef.current = null;
    const newW = fitted.width * zoom;
    const newH = fitted.height * zoom;
    const newOffsetX = Math.max(STAGE_PADDING, (node.clientWidth - newW) / 2);
    const newOffsetY = Math.max(STAGE_PADDING, (node.clientHeight - newH) / 2);
    node.scrollLeft = Math.max(0, newOffsetX + pending.relX * newW - pending.anchorX);
    node.scrollTop = Math.max(0, newOffsetY + pending.relY * newH - pending.anchorY);
  }, [fitted, zoom]);

  const applyZoomRef = useRef(applyZoom);
  applyZoomRef.current = applyZoom;

  useEffect(() => {
    if (!stageNode) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (event.deltaY === 0) return;
      const rect = stageNode.getBoundingClientRect();
      const delta = event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP;
      applyZoomRef.current((current) => current + delta, {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      });
    };
    stageNode.addEventListener("wheel", onWheel, { passive: false });
    return () => stageNode.removeEventListener("wheel", onWheel);
  }, [stageNode]);

  const toggleFullscreen = useCallback(() => {
    const node = stageRef.current;
    if (!node) return;
    const target = node.parentElement ?? node;
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => undefined);
      return;
    }
    void target.requestFullscreen?.().catch(() => undefined);
  }, []);

  if (failed || decodeError) {
    return (
      <div className={cn("file-image-viewer file-image-viewer--error", className)} role="alert">
        {translateUi("无法读取这张图片，可下载后查看。", "Unable to read this image. Download it to view.")}
      </div>
    );
  }
  if (!source) {
    return (
      <div className={cn("file-image-viewer file-image-viewer--loading", className)} role="status">
        <LoaderCircle className="size-4 animate-spin" />
        {loading ? "正在读取图片…" : "暂无预览"}
      </div>
    );
  }

  return (
    <div className={cn("file-image-viewer", className)}>
      <div className="file-image-stage" data-fitted={fitted ? "true" : "false"} ref={setStageElement}>
        <img
          alt={alt}
          className="file-image-stage__image"
          draggable={false}
          onError={() => setDecodeError(true)}
          onLoad={(event) => updateNatural(event.currentTarget)}
          ref={imageRef}
          src={source}
          style={fitted ? { width: fitted.width * zoom, height: fitted.height * zoom } : undefined}
        />
      </div>
      <div aria-label={translateUi("图片查看工具", "Image viewer tools")} className="file-image-tools" role="toolbar">
        <Button
          aria-label={translateUi("缩小", "Zoom out")}
          disabled={zoom <= ZOOM_MIN}
          onClick={() => applyZoom((current) => current - ZOOM_STEP)}
          size="icon-sm"
          variant="ghost"
        >
          <Minus className="size-4" />
        </Button>
        <span aria-live="polite" className="file-image-tools__zoom tabular-nums">
          {Math.round(zoom * 100)}%
        </span>
        <Button
          aria-label={translateUi("放大", "Zoom in")}
          disabled={zoom >= ZOOM_MAX}
          onClick={() => applyZoom((current) => current + ZOOM_STEP)}
          size="icon-sm"
          variant="ghost"
        >
          <Plus className="size-4" />
        </Button>
        <Button
          aria-label={translateUi("适应窗口", "Fit window")}
          aria-pressed={zoom === 1}
          onClick={() => applyZoom(1)}
          size="sm"
          variant="ghost"
        >
          {translateUi("适应窗口", "Fit window")}
        </Button>
        <Button aria-label={translateUi("全屏查看", "View fullscreen")} onClick={toggleFullscreen} size="icon-sm" variant="ghost">
          <Maximize2 className="size-4" />
        </Button>
      </div>
    </div>
  );
}
