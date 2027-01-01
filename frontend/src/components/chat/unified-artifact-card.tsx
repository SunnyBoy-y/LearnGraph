import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { downloadBlobInBrowser } from "@/lib/browser-download";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CircleAlert,
  Code2,
  Download,
  Eye,
  FileCode2,
  ImageIcon,
  LoaderCircle,
  Maximize2,
} from "lucide-react";

import { fileStreamUrl } from "@/api/files";
import { FullscreenPreview } from "@/components/chat/fullscreen-preview";
import { nativeSvgSource, parseViewBoxAspectRatio, SVGBlock } from "@/components/chat/svg-block";
import { DiagramInputs } from "@/components/chat/svg-controls";
import { adjustDiagram, diagramControls, type DiagramValues } from "@/genui/svg-controls";
import { StreamUIStateScope, useStreamUIState } from "@/lib/stream-ui-local-state";
import { extractSvgMetricsFromMarkup, type SvgMetrics } from "@/components/chat/svg-readability";
import { SvgResponsiveStage } from "@/components/chat/svg-responsive-stage";
import { parseNativeSvg } from "@/lib/safe-illustration";
import { ImageLightbox } from "@/components/chat/image-lightbox";
import { downloadSvgImageBlob, svgImageActions, SvgDownloadButtons } from "@/components/chat/svg-image-actions";
import { FilePreviewContent } from "@/components/resources/file-preview-content";
import { InlineContent, type ContentAction } from "@/components/chat/inline-content";
import { ContentTextDialog } from "@/components/chat/content-source";
import {
  resolveArtifactMeta,
  type RichContentDisplayMode,
  type UnifiedArtifactMeta,
} from "@/features/chat/response-composer";
import { useFileStreamUrl } from "@/hooks/use-file-stream-url";
import { downloadViaNative, toAbsoluteApiUrl } from "@/lib/native-download";
import { createSandboxRuntimeBridge } from "@/lib/sandbox-runtime-bridge";
import { useMessageHistory } from "./message-history-context";
import { sandboxedHtmlPreviewDocument } from "@/lib/sandboxed-html-preview";
import {
  resolveArtifactFramePolicy,
  useArtifactFrameHeight,
} from "@/lib/artifact-frame-size";
import { cn } from "@/lib/utils";
import type { MessagePart } from "@/types/sessions";
import "./unified-artifact-card.css";

function formatSize(sizeBytes: unknown): string {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes)) return "";
  if (sizeBytes < 1024) return `${Math.max(0, Math.round(sizeBytes))} B`;
  if (sizeBytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(sizeBytes / 1024))} KB`;
  }
  return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`;
}

function parseSvgAspectRatio(svgMarkup: string | undefined): string | undefined {
  if (!svgMarkup) return undefined;
  const vb = /viewBox\s*=\s*["']\s*([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)\s*["']/i.exec(
    svgMarkup,
  );
  if (vb) {
    const w = Number(vb[3]);
    const h = Number(vb[4]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return `${w} / ${h}`;
    }
  }
  return undefined;
}

type ArtifactProps = {
  part: MessagePart;
  meta?: UnifiedArtifactMeta;
  siblingParts?: MessagePart[];
  displayMode?: RichContentDisplayMode;
  streaming?: boolean;
};

export function UnifiedArtifactCard(props: ArtifactProps) {
  const { part } = props;
  if (part.type !== "svg") return <ArtifactBody {...props} />;
  return <StreamUIStateScope.Provider key={part.id} value={`svg:${part.id}`}>
    <NativeDiagram {...props} />
  </StreamUIStateScope.Provider>;
}

function NativeDiagram(props: ArtifactProps) {
  const { data } = props.part;
  const [inputs, setInputs] = useStreamUIState<DiagramValues>("diagram", {});
  const controls = useMemo(() => diagramControls(data?.controls), [data?.controls]);
  const diagram = useMemo(() => adjustDiagram(data?.nodes, controls, inputs), [data?.nodes, controls, inputs]);
  const invalid = !diagram && Object.keys(inputs).length > 0;
  const fields = controls.length > 0 && (diagram || invalid) ? <DiagramInputs
    controls={controls}
    values={diagram?.values ?? new Map(Object.entries(inputs))}
    outputs={diagram?.outputs}
    onChange={(name, value) => setInputs(current => ({...current, [name]: value}))}
    reset={() => setInputs({})}
  /> : null;
  return <ArtifactBody {...props} adjustedNodes={diagram?.nodes} fields={fields} />;
}

function ArtifactBody({
  part,
  meta: providedMeta,
  siblingParts,
  displayMode: displayModeOverride,
  streaming = false,
  adjustedNodes,
  fields,
}: ArtifactProps & {
  adjustedNodes?: unknown[];
  fields?: React.ReactNode;
}) {
  useUiLocale();
  const history = useMessageHistory();
  const meta = useMemo(
    () => providedMeta ?? resolveArtifactMeta(part, siblingParts),
    [part, providedMeta, siblingParts],
  );
  const displayMode: RichContentDisplayMode = displayModeOverride ?? meta.displayMode;
  const isInline = displayMode === "inline";

  const [downloading, setDownloading] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [fileSource, setFileSource] = useState<{ id: string; text: string }>();
  const [fileSourceOpen, setFileSourceOpen] = useState(false);
  const [loadingFileSource, setLoadingFileSource] = useState(false);
  const [naturalSvgSize, setNaturalSvgSize] = useState<{ width: number; height: number } | null>(null);

  const fileId = meta.fileId ?? "";
  const needsStream =
    Boolean(fileId) && meta.artifactType === "svg" && !meta.svgMarkup;
  const {
    source: streamedUrl,
    loading: streamLoading,
    failed: streamFailed,
  } = useFileStreamUrl(needsStream ? fileId : "", part.id);

  const isNativeSvg = part.type === "svg";
  const isSvg = meta.artifactType === "svg";
  const svgMarkup = useMemo(() => {
    const source = meta.svgMarkup;
    if (!isNativeSvg) return source;
    if (adjustedNodes && part.status === "completed") return nativeSvgSource(part.data?.view_box, adjustedNodes);
    if (source && parseNativeSvg(source)) return source;
    if (part.status === "completed") return nativeSvgSource(part.data?.view_box, part.data?.nodes);
    return undefined;
  }, [isNativeSvg, meta.svgMarkup, part.status, part.data?.view_box, part.data?.nodes, adjustedNodes]);
  const svgDataUrl = useMemo(() => {
    if (!svgMarkup) return "";
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
  }, [svgMarkup]);

  const svgSrc = svgDataUrl || streamedUrl;
  const svgAspectRatio = useMemo(
    () => parseSvgAspectRatio(meta.svgMarkup) ?? parseViewBoxAspectRatio(part.data?.view_box),
    [meta.svgMarkup, part.data?.view_box],
  );
  const fileSvgMetrics = useMemo<SvgMetrics | null>(() => {
    if (!isSvg || isNativeSvg) return null;
    const parsed = extractSvgMetricsFromMarkup(svgMarkup);
    if (parsed) return parsed;
    if (naturalSvgSize && naturalSvgSize.width > 0 && naturalSvgSize.height > 0) {
      return {
        viewBox: { x: 0, y: 0, width: naturalSvgSize.width, height: naturalSvgSize.height },
        fontSizes: naturalSvgSize.width >= 480 ? [14] : [],
        hasText: naturalSvgSize.width >= 480,
      };
    }
    return null;
  }, [isNativeSvg, isSvg, naturalSvgSize, svgMarkup]);

  const sizeLabel = formatSize(meta.sizeBytes);
  const metaLine = [
    meta.path || undefined,
    sizeLabel || undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  const downloadFilename = useMemo(() => {
    if (meta.path) {
      const base = meta.path.split("/").pop();
      if (base) return base;
    }
    const cleanTitle = meta.title.replace(/[\\/:*?"<>|]+/g, "_").trim() || "artifact";
    if (meta.artifactType === "svg" && !cleanTitle.toLowerCase().endsWith(".svg")) {
      return `${cleanTitle}.svg`;
    }
    if (meta.artifactType === "html" && !/\.html?$/i.test(cleanTitle)) {
      return `${cleanTitle}.html`;
    }
    return cleanTitle;
  }, [meta.artifactType, meta.path, meta.title]);

  const handleDownload = useCallback(async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      if (fileId) {
        if (
          downloadViaNative(
            toAbsoluteApiUrl(`/api/v1/files/${encodeURIComponent(fileId)}/content`),
            downloadFilename,
          )
        ) {
          return;
        }
        const url = await fileStreamUrl(fileId);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = downloadFilename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        return;
      }

      const inlinePayload = isSvg ? svgMarkup : meta.previewHtml;
      if (!inlinePayload) return;
      if (isSvg) {
        await downloadSvgImageBlob(new Blob([inlinePayload], { type: "image/svg+xml;charset=utf-8" }), downloadFilename);
        return;
      }
      downloadBlobInBrowser(new Blob([inlinePayload], { type: "text/html;charset=utf-8" }), downloadFilename);
    } finally {
      setDownloading(false);
    }
  }, [downloadFilename, downloading, fileId, isSvg, meta.previewHtml, svgMarkup]);

  const canDownload = Boolean(fileId || (isSvg ? svgMarkup : meta.previewHtml));
  const canToggleSource = Boolean(svgMarkup);
  const canReadFileSource = Boolean(fileId && (isSvg || meta.artifactType === "html"));
  async function openFileSource() {
    setFileSourceOpen(true);
    if (fileSource?.id === fileId || loadingFileSource) return;
    setLoadingFileSource(true);
    try {
      const response = await fetch(await fileStreamUrl(fileId));
      if (!response.ok) throw new Error("file source unavailable");
      setFileSource({ id: fileId, text: await response.text() });
    } catch {
      setFileSource(undefined);
    } finally {
      setLoadingFileSource(false);
    }
  }
  const fileSourceAction: ContentAction = { id: "source", label: translateUi("源码", "Source code"), ariaLabel: `查看源码 ${meta.title}`, icon: <Code2 />, onSelect: () => void openFileSource() };
  const canFullscreenSvg = Boolean(isSvg && svgSrc);
  const isHtml = meta.artifactType === "html";
  const unverified = isHtml && part.data?.runtime_verification === "unverified";
  const framePolicy = useMemo(
    () =>
      resolveArtifactFramePolicy(part.data, {
        defaultMode: isSvg ? "aspect-ratio" : "auto",
      }),
    [part.data, isSvg],
  );
  const htmlIframeRef = useRef<HTMLIFrameElement | null>(null);
  const [htmlExpanded, setHtmlExpanded] = useState(false);
  const autoSizeHtml =
    isHtml &&
    (framePolicy.mode === "auto" || framePolicy.mode === "bounded");
  const htmlSrcDoc = useMemo(
    () =>
      isHtml && meta.previewHtml
        ? sandboxedHtmlPreviewDocument(meta.previewHtml, {
            offline: unverified,
            runtimeShim: !unverified,
            contextMenuBridge: true,
            measureArtifact: autoSizeHtml,
          })
        : undefined,
    [isHtml, meta.previewHtml, autoSizeHtml, unverified],
  );
  const adaptiveHtmlHeight = useArtifactFrameHeight(
    autoSizeHtml && Boolean(htmlSrcDoc) && !showSource,
    htmlExpanded,
    htmlIframeRef,
    {
      mode: framePolicy.mode,
      minHeight: framePolicy.minHeight,
      maxHeight: framePolicy.maxHeight,
      measureKey: streaming ? "streaming" : htmlSrcDoc?.length ?? 0,
    },
  );
  const htmlFrameStyle =
    framePolicy.mode === "aspect-ratio"
      ? { aspectRatio: framePolicy.aspectRatio, height: "auto" as const }
      : {
          height:
            (autoSizeHtml ? adaptiveHtmlHeight : undefined) ??
            framePolicy.initialHeight,
        };
  const svgPreviewSrcDoc = useMemo(
    () =>
      isSvg && !svgSrc && meta.previewHtml
        ? sandboxedHtmlPreviewDocument(meta.previewHtml, { runtimeShim: false })
        : undefined,
    [isSvg, meta.previewHtml, svgSrc],
  );
  const bundleId = typeof part.data?.bundle_id === "string" ? part.data.bundle_id : null;

  useEffect(() => {
    if (history || unverified || !htmlSrcDoc || showSource) return;
    const bridge = createSandboxRuntimeBridge(htmlIframeRef.current, { bundleId });
    return () => bridge.destroy();
  }, [history, htmlSrcDoc, showSource, bundleId, unverified]);

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [htmlSourceOpen, setHtmlSourceOpen] = useState(false);
  const downloadAction: ContentAction = {
    id: "download", label: translateUi("下载", "Download"), ariaLabel: `下载 ${meta.title}`, disabled: downloading,
    icon: downloading ? <LoaderCircle className="animate-spin" /> : <Download />,
    onSelect: () => void handleDownload(),
  };
  const svgActions = canFullscreenSvg ? svgImageActions({
    source: svgSrc, title: meta.title, filename: downloadFilename, downloadOriginal: handleDownload, downloading,
  }) : undefined;
  const actions: ContentAction[] = [
    ...(canToggleSource ? [{ id: "source", label: showSource ? translateUi("预览", "Preview") : translateUi("源码", "Source code"), ariaLabel: showSource ? translateUi("预览 {v0}", "Preview {v0}", { v0: String(meta.title) }) : `查看源码 ${meta.title}`, icon: showSource ? <Eye /> : <Code2 />, onSelect: () => setShowSource((prev) => !prev) }] : canReadFileSource ? [fileSourceAction] : []),
    ...(svgActions ? [{ id: "fullscreen", label: "全屏", ariaLabel: `全屏查看 ${meta.title}`, icon: <Maximize2 />, onSelect: () => setLightboxOpen(true) }, svgActions.copy] : []),
    ...(canDownload ? [svgActions?.download ?? downloadAction] : []),
  ];
  const details = metaLine ? [{ id: "details", label: translateUi("文件详情", "File details"), onSelect: () => setDetailsOpen(true) }] : [];
  const htmlActions: ContentAction[] = [
    ...(meta.previewHtml ? [{ id: "source", label: translateUi("源码", "Source code"), icon: <Code2 />, onSelect: () => setHtmlSourceOpen(true) }] : canReadFileSource ? [fileSourceAction] : []),
    ...(canDownload ? [downloadAction] : []),
  ];
  const framePresentation = isInline ? { actions: isHtml ? htmlActions : actions, more: details } : undefined;
  const embeddedFrame = Boolean(isHtml || svgPreviewSrcDoc);

  return (
    <InlineContent
      title={meta.title}
      mode={displayMode}
      className={!isInline && meta.capabilities.wideLayout ? "unified-artifact-card--wide" : undefined}
      icon={isSvg ? <ImageIcon className="size-4" /> : <FileCode2 className="size-4" />}
      metadata={metaLine}
      caption={unverified ? translateUi("运行效果未验证 · 离线隔离预览", "Unverified · Offline sandbox preview") : undefined}
      actions={isInline && embeddedFrame ? undefined : isHtml ? htmlActions : actions}
      more={isInline && !embeddedFrame ? details : undefined}
      data-artifact-canonical-id={meta.canonicalId}
      data-artifact-type={meta.artifactType}
      data-height-mode={framePolicy.mode}
      sourceOpen={showSource}
      observeSize={!isInline || !embeddedFrame}
    >
        {showSource && svgMarkup ? (
          <pre
            className={cn(
              "unified-artifact-card__source",
              isInline && "unified-artifact-card__source--inline",
            )}
          >
            <code>{svgMarkup}</code>
          </pre>
        ) : isNativeSvg ? (
          <><SVGBlock
            label={meta.title}
            nodes={adjustedNodes ?? part.data?.nodes}
            onOpenViewer={canFullscreenSvg ? () => setLightboxOpen(true) : undefined}
            streaming={streaming || part.status === "streaming"}
            viewBox={part.data?.view_box}
          />{fields}</>
        ) : isSvg ? (
          needsStream && streamLoading ? (
            <div className="unified-artifact-card__state" role="status">
              <LoaderCircle className="size-4 animate-spin" />
              <span>{translateUi("正在加载预览…", "Loading preview…")}</span>
            </div>
          ) : svgSrc && !streamFailed ? (
            <SvgResponsiveStage
              label={meta.title}
              metrics={fileSvgMetrics}
              onOpenViewer={() => setLightboxOpen(true)}
              streaming={streaming}
            >
              <img
                alt={meta.title}
                className="unified-artifact-card__svg-img"
                onLoad={(event) => {
                  const { naturalWidth, naturalHeight } = event.currentTarget;
                  if (naturalWidth > 0 && naturalHeight > 0) {
                    setNaturalSvgSize((prev) =>
                      prev?.width === naturalWidth && prev?.height === naturalHeight
                        ? prev
                        : { width: naturalWidth, height: naturalHeight },
                    );
                  }
                }}
                src={svgSrc}
                style={svgAspectRatio ? { aspectRatio: svgAspectRatio } : undefined}
              />
            </SvgResponsiveStage>
          ) : svgPreviewSrcDoc ? (
            <FullscreenPreview className="unified-artifact-card__frame-wrap" label={meta.title} inline={framePresentation} hidePause={!isHtml}>
              <iframe
                allow=""
                className="unified-artifact-card__frame"
                loading="lazy"
                referrerPolicy="no-referrer"
                sandbox="allow-scripts"
                srcDoc={svgPreviewSrcDoc}
                title={meta.title}
              />
            </FullscreenPreview>
          ) : (
            <div className="unified-artifact-card__state" role="alert">
              <CircleAlert className="size-4" />
              <span>{translateUi("SVG 预览不可用", "SVG preview unavailable")}</span>
            </div>
          )
        ) : isHtml ? (
          htmlSrcDoc ? (
            <FullscreenPreview
              className="unified-artifact-card__frame-wrap"
              label={meta.title}
              onExpandedChange={setHtmlExpanded}
              contextType="artifact"
              contextFrame={htmlIframeRef}
              inline={framePresentation}
            >
              <iframe
                allow=""
                className="unified-artifact-card__frame"
                loading="lazy"
                ref={htmlIframeRef}
                referrerPolicy="no-referrer"
                sandbox="allow-scripts"
                srcDoc={htmlSrcDoc}
                style={htmlFrameStyle}
                title={meta.title}
              />
            </FullscreenPreview>
          ) : fileId ? (
            <FullscreenPreview
              className="unified-artifact-card__frame-wrap"
              label={meta.title}
              onExpandedChange={setHtmlExpanded}
              inline={framePresentation}
              hidePause={!isHtml}
            >
              <FilePreviewContent
                className={
                  htmlExpanded
                    ? "flex min-h-0 flex-1 flex-col"
                    : autoSizeHtml
                      ? "min-h-0"
                      : "min-h-[380px]"
                }
                enabled
                fileId={fileId}
                fileSize={meta.sizeBytes}
                filename={meta.path || meta.title}
                hideHtmlHeader
                htmlOffline={unverified}
                htmlAutoHeight={autoSizeHtml}
                htmlExpanded={htmlExpanded}
                htmlHeightMode={framePolicy.mode}
                htmlInitialHeight={framePolicy.initialHeight}
                htmlMaxHeight={framePolicy.maxHeight}
                mimeType={meta.mimeType}
              />
            </FullscreenPreview>
          ) : null
        ) : null}
      {canReadFileSource && <ContentTextDialog title={`${meta.title} · 源码`} text={loadingFileSource ? translateUi("正在加载源码…", "Loading source…") : fileSource?.id === fileId ? fileSource.text : translateUi("源码暂不可用。", "Source is unavailable.")} open={fileSourceOpen} onOpenChange={setFileSourceOpen} />}
      {metaLine && isInline && <ContentTextDialog title={`${meta.title} · 文件详情`} text={metaLine} open={detailsOpen} onOpenChange={setDetailsOpen} />}
      {isHtml && meta.previewHtml && <ContentTextDialog title={`${meta.title} · 源码`} text={meta.previewHtml} open={htmlSourceOpen} onOpenChange={setHtmlSourceOpen} />}
      {svgActions ? (
        <ImageLightbox
          actions={<SvgDownloadButtons action={svgActions.download} />}
          alt={meta.title}
          dialogTitle={meta.title}
          onOpenChange={setLightboxOpen}
          open={lightboxOpen}
          src={svgSrc}
          surfaceTone="canvas"
        />
      ) : null}
    </InlineContent>
  );
}
