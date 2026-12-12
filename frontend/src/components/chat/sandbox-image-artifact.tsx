import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState } from "react";
import { CircleAlert, Download, LoaderCircle } from "lucide-react";

import { useFileStreamUrl } from "@/hooks/use-file-stream-url";
import { ImageLightbox } from "@/components/chat/image-lightbox";
import { downloadViaNative, toAbsoluteApiUrl } from "@/lib/native-download";
import type { MessagePart } from "@/types/sessions";

/**
 * True when a sandbox part is a published image file artifact. Only these get
 * the inline embedded preview treatment; every other sandbox output keeps the
 * card-style artifact renderer (预览 / 下载 buttons).
 */
export function isSandboxImageArtifactPart(part: MessagePart): boolean {
  const data = part.data;
  if (!data || typeof data !== "object") return false;
  const isFileArtifact =
    part.type === "sandbox_artifact" ||
    (part.type === "sandbox" &&
      (data.kind === "file" || typeof data.file_id === "string"));
  if (!isFileArtifact) return false;
  const mime = typeof data.mime_type === "string" ? data.mime_type.trim().toLowerCase() : "";
  const path = typeof data.path === "string" ? data.path.trim().toLowerCase() : "";
  const title = typeof data.title === "string" ? data.title.trim().toLowerCase() : "";
  // Vector SVG files render through UnifiedArtifactCard (full-width diagram
  // preview + metadata + download + fullscreen), never as a photo strip thumb.
  if (mime.startsWith("image/svg") || path.endsWith(".svg") || title.endsWith(".svg")) {
    return false;
  }
  return mime.startsWith("image/");
}

function formatSize(sizeBytes: unknown): string {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes)) return "";
  if (sizeBytes < 1024) return `${Math.max(0, Math.round(sizeBytes))} B`;
  if (sizeBytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(sizeBytes / 1024))} KB`;
  }
  return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`;
}

export type SandboxImageLightboxState = {
  index: number;
  source: string;
  title: string;
};

function SandboxImageLightbox({
  onDownload,
  onOpenChange,
  open,
  source,
  title,
}: {
  onDownload: () => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  source: string;
  title: string;
}) {
  useUiLocale();
  return (
    <ImageLightbox
      actions={
        <button onClick={onDownload} type="button">
          <Download className="size-4" />
          {translateUi("下载图片", "Download image")}
        </button>
      }
      alt={title}
      dialogTitle={translateUi("查看图片产物", "View image artifact")}
      onOpenChange={onOpenChange}
      open={open}
      src={source}
    />
  );
}

export function SandboxImageArtifact({
  index = 0,
  onOpenLightbox,
  part,
}: {
  index?: number;
  onOpenLightbox?: (state: SandboxImageLightboxState) => void;
  part: MessagePart;
}) {
  useUiLocale();
  const data = part.data ?? {};
  const fileId = typeof data.file_id === "string" ? data.file_id : "";
  const title =
    typeof data.title === "string" && data.title.trim() ? data.title : translateUi("图片产物", "Image artifact");
  const path = typeof data.path === "string" ? data.path : "";
  const size = formatSize(data.size_bytes);
  const { source, loading, failed: streamFailed } = useFileStreamUrl(fileId, part.id);
  const failed = !fileId || streamFailed;
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const download = () => {
    if (!source) return;
    // 移动端 WebView：优先真实 URL 交给原生下载器
    if (
      fileId &&
      downloadViaNative(
        toAbsoluteApiUrl(`/api/v1/files/${encodeURIComponent(fileId)}/content`),
        title,
      )
    ) {
      return;
    }
    if (!source.startsWith("blob:") && downloadViaNative(source, title)) {
      return;
    }
    const anchor = document.createElement("a");
    anchor.href = source;
    anchor.download = title;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  const openZoom = () => {
    if (!source) return;
    if (onOpenLightbox) {
      onOpenLightbox({ index, source, title });
    } else {
      setLightboxOpen(true);
    }
  };

  const label = path || title;

  return (
    <figure className="sandbox-image-strip__item" aria-label={label}>
      <button
        aria-label={`放大查看 ${label}`}
        className="sandbox-image-strip__thumb-button"
        disabled={!source}
        onClick={openZoom}
        title={label}
        type="button"
      >
        {loading ? (
          <span className="sandbox-image-strip__state" role="status">
            <LoaderCircle className="size-4 animate-spin" />
            {translateUi("加载中", "Loading")}
          </span>
        ) : failed || !source ? (
          <span className="sandbox-image-strip__state" role="alert">
            <CircleAlert className="size-4" />
            {translateUi("预览不可用", "Preview unavailable")}
          </span>
        ) : (
          <img
            alt={title}
            className="sandbox-image-strip__thumb"
            src={source}
          />
        )}
      </button>
      <figcaption className="sandbox-image-strip__caption">
        <span title={label}>{label}</span>
        {size ? <span className="sandbox-image-strip__size">{size}</span> : null}
        {source ? (
          <button
            aria-label={`下载 ${label}`}
            onClick={download}
            title={translateUi("下载", "Download")}
            type="button"
          >
            <Download className="size-3.5" />
          </button>
        ) : null}
      </figcaption>
      {!onOpenLightbox ? (
        <SandboxImageLightbox
          onDownload={download}
          onOpenChange={setLightboxOpen}
          open={lightboxOpen}
          source={source}
          title={title}
        />
      ) : null}
    </figure>
  );
}

/**
 * Inline embedded preview for adjacent sandbox image artifacts.
 *
 * Images sit side by side; when the row overflows the message width a
 * horizontal scrollbar appears. Clicking any preview opens the shared zoom
 * lightbox. Only strictly adjacent image parts are grouped together — text or
 * cards in between split the stream into separate strips.
 */
export function SandboxImageStrip({ parts }: { parts: MessagePart[] }) {
  const [lightbox, setLightbox] = useState<SandboxImageLightboxState | null>(
    null,
  );

  const downloadLightbox = () => {
    if (!lightbox) return;
    if (!lightbox.source.startsWith("blob:") && downloadViaNative(lightbox.source, lightbox.title)) {
      return;
    }
    const anchor = document.createElement("a");
    anchor.href = lightbox.source;
    anchor.download = lightbox.title;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  return (
    <section
      aria-label={`${parts.length} 张沙箱图片产物`}
      className="sandbox-image-strip"
    >
      {parts.map((part, index) => (
        <SandboxImageArtifact
          index={index}
          key={part.id}
          onOpenLightbox={setLightbox}
          part={part}
        />
      ))}
      {lightbox ? (
        <SandboxImageLightbox
          onDownload={downloadLightbox}
          onOpenChange={(open) => {
            if (!open) setLightbox(null);
          }}
          open
          source={lightbox.source}
          title={lightbox.title}
        />
      ) : null}
    </section>
  );
}
