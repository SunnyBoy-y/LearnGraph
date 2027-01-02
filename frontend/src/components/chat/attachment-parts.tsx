import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useState } from "react";
import { useParams } from "react-router-dom";
import {
  Download,
  Eye,
  FileText,
  FolderOpen,
  ImageIcon,
  LoaderCircle,
  Maximize2,
  Quote,
} from "lucide-react";
import { ImageLightbox } from "@/components/chat/image-lightbox";
import { ExpandableContent } from "@/components/shared/expandable-content";
import { openNativeDirectory } from '@/api/desktop-files';
import { WorkspaceFileLink } from "@/components/resources/workspace-file-link";
import { FilePreviewDialog } from "@/components/resources/file-preview-dialog";
import { fileStreamUrl } from "@/api/files";
import { useFileStreamUrl } from "@/hooks/use-file-stream-url";
import { Button } from "@/components/ui/button";
import { resolveFilePreviewKind } from "@/lib/file-preview";
import { downloadViaNative, toAbsoluteApiUrl } from "@/lib/native-download";
import { type PartData, safeHref, stringField } from "./message-part-data";

export function ImagePart({ data, status }: { data: PartData; status: string }) {
  useUiLocale();
  const directSrc = safeHref(data?.src ?? data?.url);
  const fileId = typeof data?.file_id === "string" ? data.file_id : "";
  const { source: fileSrc } = useFileStreamUrl(directSrc ? undefined : fileId);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const title = typeof data?.title === "string" ? data.title : translateUi("图片任务", "Image task");
  const alt = typeof data?.alt === "string" ? data.alt : title;
  const src = directSrc || fileSrc;
  return (
    <figure className="message-image-thumb">
      {src && status === "completed" ? (
        <>
          <button
            aria-label={`放大预览 ${title}`}
            className="message-image-thumb__frame"
            onClick={() => setLightboxOpen(true)}
            type="button"
          >
            <img alt={alt} src={src} />
            <span className="message-image-thumb__zoom">
              <Maximize2 className="size-3.5" />
            </span>
          </button>
          <figcaption className="message-image-thumb__meta">
            <strong title={title}>{title}</strong>
          </figcaption>
        </>
      ) : (
        <div className="message-image-thumb__state">
          <ImageIcon className="size-6" />
          <strong>{title}</strong>
          <span>{status}</span>
        </div>
      )}
      {src ? (
        <ImageLightbox
          alt={alt}
          dialogTitle={`预览图片 ${title}`}
          onOpenChange={setLightboxOpen}
          open={lightboxOpen}
          src={src}
        />
      ) : null}
    </figure>
  );
}

/**
 * 文档类附件的内置预览弹窗：按需下载内容并复用 FilePreviewCanvas
 * （pdf/word/ppt/xlsx/音频/视频/html/文本 均有浏览器内查看器）。
 */
function AttachmentPreviewDialog({
  fileId, filename, kindLabel, mimeType, onOpenChange, open,
}: {
  fileId: string;
  filename: string;
  kindLabel: string;
  mimeType: string;
  onOpenChange: (open: boolean) => void;
  open: boolean;
}) {
  return <FilePreviewDialog fileId={fileId} filename={filename} mimeType={mimeType} open={open} onOpenChange={onOpenChange} description={`${kindLabel} · 内置预览`} />;
}

function AttachmentProgress({ data }: { data: PartData }) {
  const progress = Math.max(0, Math.min(100, Math.round(Number(data?.progress) || 0)));
  const state = data?.job_status;
  if (state === 'completed') return <small>{translateUi('已解析', 'Parsed')} 100%</small>;
  if (state !== 'queued' && state !== 'running') {
    return <small className="text-destructive">{state === 'cancelled' ? translateUi('已取消', 'Canceled') : translateUi('解析失败', 'Parse failed')}</small>;
  }
  const label = state === 'queued' ? translateUi('排队中', 'Queued') : translateUi('解析中', 'Parsing');
  return <small className="flex items-center gap-2 tabular-nums">
    <span>{label} {progress}%</span>
    <progress className="h-1 w-16 min-w-0 accent-primary" aria-label={label} max={100} value={progress} />
  </small>;
}

export function AttachmentPart({ data, status }: { data: PartData; status: string }) {
  useUiLocale();
  const [downloading, setDownloading] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const fileId = typeof data?.file_id === "string" ? data.file_id : "";
  const href = safeHref(data?.url ?? data?.src);
  const filename =
    typeof data?.filename === "string"
      ? data.filename
      : typeof data?.original_name === "string"
        ? data.original_name
        : translateUi("学习资料", "Learning sources");
  const mediaType =
    typeof data?.mime_type === "string"
      ? data.mime_type
      : typeof data?.media_type === "string"
        ? data.media_type
        : "";
  const previewKind = resolveFilePreviewKind(filename, mediaType);
  const isImage = previewKind === "image";
  const kind = data?.relation === "context_reference"
    ? translateUi("回答引用的上下文", "Context referenced by this response")
    : isImage
      ? translateUi("图片", "Images")
      : mediaType.includes("presentation") || /\.pptx?$/i.test(filename)
        ? translateUi("演示文稿", "Presentation")
        : mediaType.includes("word") || /\.docx?$/i.test(filename)
          ? translateUi("文档", "Document")
          : mediaType || translateUi("文件", "File");
  // 图片走缩略图 + 灯箱；其余类型支持浏览器内预览，unsupported 只能下载。
  const canPreview =
    !isImage && previewKind !== "unsupported" && Boolean(fileId);

  // 图片附件缩略图：优先直接地址，否则按 file_id 拉取内容。
  const { source: imageSrc } = useFileStreamUrl(isImage && !href ? fileId : undefined);
  const imageHref = href || imageSrc;

  async function download() {
    if (downloading) return;
    setDownloading(true);
    try {
      // 移动端 WebView：真实 URL 交给原生下载器（OkHttp 自动附 Bearer，
      // 走原生进度/管理页）。桌面浏览器通过文件票据流式下载。
      if (
        fileId &&
        downloadViaNative(
          toAbsoluteApiUrl(`/api/v1/files/${encodeURIComponent(fileId)}/content`),
          filename,
        )
      ) {
        return;
      }
      const url = fileId ? await fileStreamUrl(fileId) : href;
      if (!url) return;
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
    } finally {
      setDownloading(false);
    }
  }

  if (isImage) {
    return (
      <div className="message-attachment message-attachment--image">
        <button
          aria-label={`预览图片 ${filename}`}
          className="message-attachment__thumb"
          disabled={!imageHref}
          onClick={() => setLightboxOpen(true)}
          type="button"
        >
          {imageHref ? (
            <img alt={filename} src={imageHref} />
          ) : (
            <span className="message-attachment__thumb-placeholder">
              <ImageIcon className="size-5" />
            </span>
          )}
          <span className="message-attachment__thumb-zoom">
            <Maximize2 className="size-3.5" />
          </span>
        </button>
        <div className="message-attachment__footer">
          <span className="message-attachment__meta">
            <strong title={filename}>{filename}</strong>
            <small>{kind}{status !== "completed" ? ` · ${status}` : ""}</small>
          </span>
          <WorkspaceFileLink fileId={fileId} iconOnly />
          <Button
            aria-label={`下载 ${filename}`}
            disabled={downloading || (!fileId && !href)}
            onClick={() => void download()}
            size="icon-sm"
            variant="ghost"
          >
            {downloading ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}
          </Button>
        </div>
        {imageHref ? (
          <ImageLightbox
            alt={filename}
            dialogTitle={`预览图片 ${filename}`}
            actions={<>
              <WorkspaceFileLink fileId={fileId} iconOnly />
              <Button
                aria-label={`下载 ${filename}`}
                title={translateUi("下载", "Download")}
                disabled={downloading || (!fileId && !href)}
                onClick={() => void download()}
                size="icon-sm"
                variant="ghost"
              >
                {downloading ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}
              </Button>
            </>}
            onOpenChange={setLightboxOpen}
            open={lightboxOpen}
            src={imageHref}
          />
        ) : null}
      </div>
    );
  }

  return (
    <>
      <div className="message-attachment">
        <span className="message-attachment__icon"><FileText className="size-4" /></span>
        <span className="message-attachment__meta">
          <strong title={filename}>{filename}</strong>
          {data?.parse_job_id ? <AttachmentProgress data={data} /> : <small>{kind}{status !== "completed" ? ` · ${status}` : ""}</small>}
        </span>
        {canPreview ? (
          <Button
            aria-label={translateUi("预览 {v0}", "Preview {v0}", { v0: String(filename) })}
            onClick={() => setPreviewOpen(true)}
            size="icon-sm"
            title={translateUi("预览", "Preview")}
            variant="ghost"
          >
            <Eye className="size-4" />
          </Button>
        ) : null}
        <WorkspaceFileLink fileId={fileId} iconOnly />
        <Button
          aria-label={`下载 ${filename}`}
          disabled={downloading || (!fileId && !href)}
          onClick={() => void download()}
          size="icon-sm"
          variant="ghost"
        >
          {downloading ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}
        </Button>
      </div>
      <AttachmentPreviewDialog
        fileId={fileId}
        filename={filename}
        kindLabel={kind}
        mimeType={mediaType}
        onOpenChange={setPreviewOpen}
        open={previewOpen}
      />
    </>
  );
}

export function DocumentSelectionPart({ content, data, partId }: { content: string; data: PartData; partId?: string }) {
  useUiLocale();
  const filename = stringField(data, "filename") || translateUi("文档选区", "Document selection");
  const locator =
    stringField(data, "locator_label") ||
    stringField(data, "locator") ||
    translateUi("可验证原文定位", "Verifiable source location");
  const quote = stringField(data, "selected_text") || content;
  return (
    <section className="border-l-2 border-primary bg-muted/35 px-3 py-2 text-xs" aria-label={translateUi("文档选区", "Document selection")}>
      <div className="flex min-w-0 items-center gap-2">
        <Quote className="size-3.5 flex-none" />
        <strong className="truncate">{filename}</strong>
        <span className="ml-auto truncate font-mono text-[10px] text-muted-foreground">{locator}</span>
      </div>
      <ExpandableContent
        className="mt-1"
        label={translateUi("选区", "Selection")}
        lineLimit={4}
        storageKey={partId ? `learngraph:expanded:selection:${partId}` : undefined}
      >
        <p className="whitespace-pre-wrap leading-5 text-muted-foreground">{quote}</p>
      </ExpandableContent>
    </section>
  );
}

export function SelectionQuotePart({ content, data, partId }: { content: string; data: PartData; partId?: string }) {
  useUiLocale();
  const sourceRole = stringField(data, "source_role");
  const sourceLabel = sourceRole === "assistant" ? translateUi("引用模型回答", "Quoted model response") : translateUi("引用会话内容", "Quoted conversation");
  return (
    <blockquote
      aria-label={sourceLabel}
      className="border-l-2 border-primary bg-muted/35 px-3 py-2 text-xs"
    >
      <div className="flex items-center gap-2 font-medium">
        <Quote className="size-3.5 flex-none" />
        <span>{sourceLabel}</span>
      </div>
      <ExpandableContent
        className="mt-1"
        label={translateUi("引用", "Quote")}
        lineLimit={4}
        storageKey={partId ? `learngraph:expanded:selection:${partId}` : undefined}
      >
        <p className="whitespace-pre-wrap leading-5 text-muted-foreground">
          {content}
        </p>
      </ExpandableContent>
    </blockquote>
  );
}

export function LocalFileReference({ data }: { data: Record<string, unknown> }) {
  const { sessionId } = useParams();
  const [state, setState] = useState<'idle' | 'opening' | 'failed'>('idle');
  const path = typeof data.path === 'string' ? data.path : '';
  const canOpen = Boolean(sessionId && sessionId === data.chat_session_id && path);
  async function reveal() {
    if (!canOpen || !sessionId || state === 'opening') return;
    setState('opening');
    try {
      const result = await openNativeDirectory(sessionId, path.split('/').slice(0, -1).join('/'));
      setState(result.opened ? 'idle' : 'failed');
    } catch {
      setState('failed');
    }
  }
  return <div className="flex min-w-0 items-center gap-3 rounded-lg border p-3 text-sm">
    <div className="min-w-0 flex-1">
      <div className="break-all font-medium">{String(data.title || data.filename || path)}</div>
      <div className="break-all text-xs text-muted-foreground">{path}</div>
      <div className="text-xs text-muted-foreground">{translateUi('本机原件 · 非快照', 'Local file · not a snapshot')}
        {typeof data.size_bytes === 'number' && ` · ${(data.size_bytes / 1048576).toFixed(2)} MiB`}</div>
      {state === 'failed' && <div role="alert" className="text-xs text-destructive">{translateUi('无法打开所在目录', 'Cannot open folder')}</div>}
    </div>
    {canOpen && <button type="button" disabled={state === 'opening'} onClick={reveal}
      title={translateUi('打开所在目录', 'Open containing folder')} aria-label={translateUi('打开所在目录', 'Open containing folder')}
      className="shrink-0 rounded-md p-2 hover:bg-muted disabled:opacity-50"><FolderOpen size={17} /></button>}
  </div>;
}
