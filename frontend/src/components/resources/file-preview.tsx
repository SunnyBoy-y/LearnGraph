import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ChevronLeft,
  ChevronRight,
  FileQuestion,
  Minus,
  Plus,
} from "lucide-react";

import { AudioLearningPlayer } from "@/components/resources/audio-learning-player";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { filePreviewBlobKey, resolveFilePreviewKind } from "@/lib/file-preview";
import type { HeightMode } from "@/lib/artifact-frame-size";
import { blobFileSource, type SeekableFile } from "@/lib/seekable-file";
import { EpubViewer } from "./epub-viewer";
import { RangeTextViewer } from "./range-text-viewer";
import {
  BlobImage,
  ExcelWorkbookViewer,
  HtmlDocumentViewer,
  PdfDocumentViewer,
  PowerPointViewer,
  RtfDocumentViewer,
  TextDocumentViewer,
  WordDocumentViewer,
  type EmbeddedImageHandler,
  type PdfBackgroundTheme,
  type PdfDocumentViewerProps,
  type TextSelectionHandler,
} from "@/components/resources/document-previewers";


function VideoPreview({ blob, url, filename }: { blob?: Blob; url?: string; filename: string }) {
  const [source, setSource] = useState("");
  const [error, setError] = useState(false);
  useEffect(() => {
    setError(false);
    if (url) { setSource(url); return; }
    if (!blob) return;
    const objectUrl = URL.createObjectURL(blob);
    setSource(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [blob, url]);
  if (!source) return null;
  if (error) return <p className="p-6 text-sm text-destructive" role="alert">当前浏览器无法解码此视频，请下载后使用本地播放器查看。</p>;
  return (
    <video
      className="max-h-[calc(100svh-12rem)] w-full bg-black"
      controls
      onError={() => setError(true)}
      playsInline
      preload="metadata"
      src={source}
      title={filename}
    >
      当前浏览器无法播放此视频。
    </video>
  );
}

export interface FilePreviewCanvasProps {
  blob?: Blob;
  source?: SeekableFile;
  mediaUrl?: string;
  filename: string;
  mimeType?: string;
  className?: string;
  onEmbeddedImage?: EmbeddedImageHandler;
  onTextSelection?: TextSelectionHandler;
  /** 图片预览是否支持点击放大（复用共享灯箱）。 */
  imageZoom?: boolean;
  /** 图片预览是否在当前框内直接支持滚轮缩放、拖拽平移与工具条。 */
  imageInteractive?: boolean;
  hideHtmlHeader?: boolean;
  htmlCompactHeader?: boolean;
  htmlAutoHeight?: boolean;
  htmlHeightMode?: HeightMode;
  htmlInitialHeight?: number;
  htmlMaxHeight?: number;
  htmlExpanded?: boolean;
  audioDetails?: ReactNode;
  pdfPage?: number;
  pdfHighlights?: PdfDocumentViewerProps["highlights"];
  pdfHighlightsByPage?: PdfDocumentViewerProps["highlightsByPage"];
  onPdfVisiblePageChange?: PdfDocumentViewerProps["onVisiblePageChange"];
  pdfJumpTo?: PdfDocumentViewerProps["jumpTo"];
  onPdfOutline?: PdfDocumentViewerProps["onOutline"];
  pdfThumbnailHost?: HTMLElement | null;
  onPdfPageChange?: (page: number) => void;
  onPdfPageCountChange?: (count: number) => void;
}

export const FilePreviewCanvas = memo(function FilePreviewCanvas(props: FilePreviewCanvasProps) {
  // A new document must not inherit page, password, error or zoom state.
  const documentKey = `${props.source ? filePreviewBlobKey(props.source) : props.blob ? filePreviewBlobKey(props.blob) : props.mediaUrl ?? "empty"}:${props.filename}:${props.mimeType ?? ""}`;
  return <FilePreviewDocument key={documentKey} {...props} />;
});

function FilePreviewDocument({
  blob,
  source,
  mediaUrl,
  filename,
  mimeType = blob?.type ?? "",
  className,
  onEmbeddedImage,
  onTextSelection,
  imageZoom = false,
  imageInteractive = false,
  hideHtmlHeader = false,
  htmlCompactHeader = false,
  htmlAutoHeight = false,
  htmlHeightMode,
  htmlInitialHeight,
  htmlMaxHeight,
  htmlExpanded = false,
  audioDetails,
  pdfPage,
  pdfHighlights,
  pdfHighlightsByPage,
  onPdfVisiblePageChange,
  pdfJumpTo,
  onPdfOutline,
  pdfThumbnailHost,
  onPdfPageChange,
  onPdfPageCountChange,
}: FilePreviewCanvasProps) {
  const kind = resolveFilePreviewKind(filename, mimeType);
  const seekable = useMemo(() => source ?? (blob ? blobFileSource(blob) : undefined), [source, blob]);
  const [internalPageNumber, setInternalPageNumber] = useState(1);
  const [pageCount, setPageCount] = useState(1);
  const [scale, setScale] = useState(1);
  const [autoFit, setAutoFit] = useState(true);
  const [effectiveScale, setEffectiveScale] = useState(1);
  const [pdfTheme, setPdfTheme] = useState<PdfBackgroundTheme>("paper");
  const canvasRef = useRef<HTMLDivElement>(null);
  const pageNumber = pdfPage ?? internalPageNumber;
  const setPageNumber = (next: number | ((current: number) => number)) => {
    const resolved = typeof next === "function" ? next(pageNumber) : next;
    if (pdfPage === undefined) setInternalPageNumber(resolved);
    onPdfPageChange?.(resolved);
  };
  const handlePdfDocument = useCallback((pages: number) => {
    setPageCount(pages);
    onPdfPageCountChange?.(pages);
    if (pdfPage === undefined) {
      setInternalPageNumber((page) => Math.min(page, pages));
    } else if (pdfPage > pages) {
      onPdfPageChange?.(pages);
    }
  }, [onPdfPageChange, onPdfPageCountChange, pdfPage]);

  const [pageDraft, setPageDraft] = useState(String(pageNumber));
  useEffect(() => {
    setPageDraft(String(pageNumber));
  }, [pageNumber]);
  const commitPageDraft = () => {
    const parsed = Number.parseInt(pageDraft, 10);
    if (!Number.isFinite(parsed)) {
      setPageDraft(String(pageNumber));
      return;
    }
    const clamped = Math.min(pageCount, Math.max(1, parsed));
    setPageDraft(String(clamped));
    if (clamped !== pageNumber) setPageNumber(clamped);
  };
  const handleVisiblePageChange = useCallback((page: number) => {
    if (onPdfVisiblePageChange) {
      onPdfVisiblePageChange(page);
      return;
    }
    if (pdfPage === undefined) {
      setInternalPageNumber(page);
    } else {
      onPdfPageChange?.(page);
    }
  }, [onPdfPageChange, onPdfVisiblePageChange, pdfPage]);

  const displayScale = autoFit ? effectiveScale : scale;
  const zoomPdf = useCallback((delta: number) => {
    setAutoFit(false);
    setScale((current) => Math.max(0.35, Math.min(2.2, (autoFit ? effectiveScale : current) + delta)));
  }, [autoFit, effectiveScale]);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (kind !== "pdf" || !canvas) return;
    const wheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) || !event.deltaY || !(event.target instanceof Element) || !event.target.closest(".document-pdf-surface")) return;
      event.preventDefault();
      zoomPdf(event.deltaY < 0 ? 0.1 : -0.1);
    };
    canvas.addEventListener("wheel", wheel, { passive: false });
    return () => canvas.removeEventListener("wheel", wheel);
  }, [kind, zoomPdf]);
  const isSvg = mimeType.toLowerCase().includes("svg") || /\.svgz?$/i.test(filename);
  return (
    <div
      ref={canvasRef}
      className={cn("file-preview-canvas min-h-0 min-w-0", className)}
      data-image-interactive={kind === "image" && imageInteractive ? "true" : undefined}
      data-preview-kind={kind}
    >
      {kind === "pdf" ? (
        <>
          <div className="file-preview-toolbar">
            <Button aria-label="上一页" disabled={pageNumber <= 1} onClick={() => setPageNumber((value) => value - 1)} size="icon-sm" variant="ghost"><ChevronLeft /></Button>
            <div className="flex items-center gap-1 text-xs tabular-nums">
              <input
                aria-label="跳转到指定页码"
                className="h-6 w-11 rounded border border-input bg-background px-1 text-center text-xs tabular-nums focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                inputMode="numeric"
                onBlur={commitPageDraft}
                onChange={(event) => setPageDraft(event.target.value.replace(/[^\d]/g, ""))}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitPageDraft();
                    event.currentTarget.blur();
                  }
                }}
                value={pageDraft}
              />
              <span className="text-muted-foreground">/ {pageCount}</span>
            </div>
            <Button aria-label="下一页" disabled={pageNumber >= pageCount} onClick={() => setPageNumber((value) => value + 1)} size="icon-sm" variant="ghost"><ChevronRight /></Button>
            <span className="mx-1 h-4 w-px bg-border" />
            <Button aria-label="缩小 PDF" onClick={() => zoomPdf(-0.15)} size="icon-sm" variant="ghost"><Minus /></Button>
            <button
              aria-label="PDF 适应宽度"
              aria-pressed={autoFit}
              className="w-12 rounded py-0.5 text-center text-[11px] hover:bg-muted"
              onClick={() => {
                setAutoFit(true);
                setScale(1);
              }}
              title="自适应宽度（重置缩放）"
              type="button"
            >
              {Math.round(displayScale * 100)}%
            </button>
            <Button aria-label="放大 PDF" onClick={() => zoomPdf(0.15)} size="icon-sm" variant="ghost"><Plus /></Button>
            <span className="mx-1 h-4 w-px bg-border" />
            <div aria-label="PDF 阅读背景" className="flex items-center gap-1" role="group">
              {([
                ["paper", "纸白", "bg-white"],
                ["warm", "柔和", "bg-[#e9dfc8]"],
                ["night", "夜间", "bg-[#262a30]"],
              ] as const).map(([theme, label, color]) => (
                <button
                  aria-label={`切换为${label}背景`}
                  aria-pressed={pdfTheme === theme}
                  className={cn("size-5 rounded-full border-2 transition-transform hover:scale-110", color, pdfTheme === theme ? "border-foreground" : "border-border")}
                  key={theme}
                  onClick={() => setPdfTheme(theme)}
                  title={`${label}背景`}
                  type="button"
                />
              ))}
            </div>
          </div>
          <PdfDocumentViewer
            blob={blob}
            source={seekable}
            onDocument={handlePdfDocument}
            onOutline={onPdfOutline}
            thumbnailHost={pdfThumbnailHost}
            onThumbnailSelect={onPdfPageChange ?? setInternalPageNumber}
            onTextSelection={onTextSelection}
            highlights={pdfHighlights}
            continuous
            highlightsByPage={pdfHighlightsByPage}
            onVisiblePageChange={handleVisiblePageChange}
            jumpTo={pdfJumpTo}
            pageNumber={pageNumber}
            fitToWidth={autoFit}
            onEffectiveScaleChange={setEffectiveScale}
            scale={scale}
            theme={pdfTheme}
          />
        </>
      ) : kind === "epub" && seekable ? (
        <EpubViewer source={seekable} filename={filename} />
      ) : kind === "word" && blob ? (
        <WordDocumentViewer blob={blob} onEmbeddedImage={onEmbeddedImage} onTextSelection={onTextSelection} />
      ) : kind === "rtf" && blob ? (
        <RtfDocumentViewer blob={blob} filename={filename} />
      ) : kind === "powerpoint" && blob ? (
        <PowerPointViewer blob={blob} onEmbeddedImage={onEmbeddedImage} onTextSelection={onTextSelection} />
      ) : kind === "spreadsheet" && blob ? (
        <ExcelWorkbookViewer blob={blob} filename={filename} mimeType={mimeType} onTextSelection={onTextSelection} />
      ) : kind === "audio" ? (
        <div className="audio-document-workspace">
          <AudioLearningPlayer blob={blob} url={mediaUrl} filename={filename} />
          {audioDetails}
        </div>
      ) : kind === "video" ? (
        <VideoPreview blob={blob} url={mediaUrl} filename={filename} />
      ) : kind === "image" ? (
        /* 图片高度交给真实宽高比决定，不再占用统一的固定容器。 */
        <div className={cn("document-image-preview", imageInteractive && "document-image-preview--interactive")}>
          <BlobImage
            alt={filename}
            blob={blob}
            interactive={imageInteractive}
            isSvg={isSvg}
            url={mediaUrl}
            zoomable={imageZoom}
          />
        </div>
      ) : kind === "html" && blob ? (
        <HtmlDocumentViewer
          autoHeight={htmlAutoHeight}
          blob={blob}
          compactHeader={htmlCompactHeader}
          expanded={htmlExpanded}
          filename={filename}
          heightMode={htmlHeightMode}
          hideHeader={hideHtmlHeader}
          initialHeight={htmlInitialHeight}
          maxHeight={htmlMaxHeight}
        />
      ) : kind === "text" && source ? (
        <RangeTextViewer source={source} />
      ) : kind === "text" && blob ? (
        <TextDocumentViewer blob={blob} filename={filename} />
      ) : (
        <div className="grid min-h-[36rem] place-items-center p-8 text-center text-sm text-muted-foreground">
          <div className="max-w-md">
            <FileQuestion className="mx-auto mb-3 size-7" />
            {kind === "legacy-office"
              ? "旧版 Office 格式需要隔离转换器。请另存为 .docx、.xlsx 或 .pptx 后重新上传。"
              : "当前格式没有安全的浏览器内预览器，请下载后使用本地应用查看。"}
          </div>
        </div>
      )}
    </div>
  );
}
