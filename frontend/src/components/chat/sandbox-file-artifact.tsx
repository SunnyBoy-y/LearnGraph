import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useState } from "react";
import {
  Download,
  Eye,
  FileCode2,
  LoaderCircle,
  Maximize2,
  Minimize2,
  ShieldCheck,
} from "lucide-react";

import { fileStreamUrl } from "@/api/files";
import { FilePreviewContent } from "@/components/resources/file-preview-content";
import { resolveFilePreviewKind } from "@/lib/file-preview";
import { downloadViaNative, toAbsoluteApiUrl } from "@/lib/native-download";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

function formatSize(sizeBytes: unknown): string {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes)) return "";
  if (sizeBytes < 1024) return `${Math.max(0, Math.round(sizeBytes))} B`;
  if (sizeBytes < 1024 * 1024) return `${Math.max(1, Math.round(sizeBytes / 1024))} KB`;
  return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`;
}

export function SandboxFileArtifact({ data }: { data: Record<string, unknown> }) {
  useUiLocale();
  const [downloading, setDownloading] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const isNative = data.runtime_mode === "windows_native" || data.runtime_mode === "macos_native";
  const isSnapshot = isNative && data.immutable_snapshot === true;
  const publishing = isNative && data.phase === "publishing";
  const publishFailed = isNative && data.phase === "failed";
  const kindLabel = isNative ? translateUi("本机文件", "Local file") : translateUi("沙箱产物", "Sandbox artifact");

  const title =
    typeof data.title === "string"
      ? data.title
      : typeof data.path === "string"
        ? data.path
        : kindLabel;
  const fileId = typeof data.file_id === "string" ? data.file_id : "";
  const size = formatSize(data.size_bytes);
  const mime = typeof data.mime_type === "string" ? data.mime_type : "";
  const path = typeof data.path === "string" ? data.path : "";
  const downloadName = isNative
    ? ((typeof data.filename === "string" ? data.filename : path).split(/[\\/]/).pop() || title)
    : title;
  const sha =
    typeof data.sha256 === "string"
      ? data.sha256
      : typeof data.blob_sha256 === "string"
        ? data.blob_sha256
        : "";
  const previewKind = resolveFilePreviewKind(path || title, mime);
  const isHtmlArtifact = previewKind === "html";
  const canPreview = Boolean(fileId) && !publishing && !publishFailed && previewKind !== "unsupported";


  useEffect(() => {
    if (!viewerOpen) setIsFullscreen(false);
  }, [viewerOpen]);

  useEffect(() => {
    if (!viewerOpen || !isFullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setIsFullscreen(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isFullscreen, viewerOpen]);

  async function onDownload() {
    if (!fileId || downloading) return;
    setDownloading(true);
    setDownloadError(false);
    try {
      // 移动端 WebView：真实 URL 交给原生下载器
      if (
        downloadViaNative(
          toAbsoluteApiUrl(`/api/v1/files/${encodeURIComponent(fileId)}/content`),
          downloadName,
        )
      ) {
        return;
      }
      const url = await fileStreamUrl(fileId);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = downloadName;
      anchor.click();
    } catch {
      setDownloadError(true);
    } finally {
      setDownloading(false);
    }
  }

  return (
    <>
      <section className="rounded-xl border bg-card p-4" aria-label={title} aria-busy={publishing || undefined}>
        <div className={cn("flex items-start gap-3", isNative && "flex-wrap")}>
          <span className="mt-0.5 rounded-lg border p-2 text-primary">
            <FileCode2 className="size-4" />
          </span>
          <div className={cn("min-w-0 flex-1", isNative && "basis-48")}>
            <div className="flex flex-wrap items-center gap-2">
              <strong className={isNative ? "break-words [overflow-wrap:anywhere]" : "truncate"}>{title}</strong>
              <Badge variant="secondary">{kindLabel}</Badge>
            </div>
            <p className="mt-1 truncate text-xs text-muted-foreground" title={`${path} ${mime}`}>
              {path || "outputs/*"}
              {size ? ` · ${size}` : ""}
              {mime ? ` · ${mime}` : ""}
            </p>
            {sha ? (
              <p className="mt-1 flex flex-wrap items-center gap-1 font-mono text-[10px] text-muted-foreground">
                <ShieldCheck className="size-3" />
                {sha.slice(0, 16)}…
                {isSnapshot ? <span>{translateUi("文件快照", "File snapshot")}</span> : null}
              </p>
            ) : null}
          </div>
          <div className={cn("flex shrink-0 flex-wrap items-center justify-end gap-2", isNative && "ml-auto")}>
            {canPreview ? (
              <Button aria-label={`${isHtmlArtifact ? translateUi("预览运行", "Preview runtime") : translateUi("预览", "Preview")} ${title}`} onClick={() => setViewerOpen(true)} size="sm" variant="outline">
                <Eye className="size-4" />
                {isHtmlArtifact ? translateUi("预览运行", "Preview runtime") : translateUi("预览", "Preview")}
              </Button>
            ) : null}
            <Button aria-label={`下载 ${title}`} disabled={!fileId || downloading || publishing || publishFailed} onClick={() => void onDownload()} size="sm">
              {downloading ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}
              {translateUi("下载", "Download")}
            </Button>
          </div>
        </div>
        {publishing ? <p role="status" className="mt-3 flex items-center gap-2 text-sm text-muted-foreground"><LoaderCircle className="size-3 animate-spin"/>{translateUi("正在读取并保存文件快照…", "Reading and saving a file snapshot…")}</p> : null}
        {publishFailed ? <p role="alert" className="mt-3 text-sm text-destructive">{translateUi("文件快照未保存，请查看工具调用详情后重试。", "File snapshot was not saved. Check the tool result before retrying.")}</p> : null}
        {downloadError ? <p role="alert" className="mt-3 text-sm text-destructive">{translateUi("下载失败，请重试。", "Download failed. Please retry.")}</p> : null}
      </section>

      <Dialog open={viewerOpen} onOpenChange={setViewerOpen}>
        <DialogContent
          className={cn(
            "flex max-h-[min(92svh,58rem)] w-full max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl",
            isFullscreen &&
              "inset-0 top-0 left-0 h-svh max-h-svh w-screen max-w-none translate-x-0 translate-y-0 rounded-none sm:max-w-none",
          )}
          showCloseButton
        >
          <Button
            aria-label={isFullscreen ? translateUi("退出全屏", "Exit fullscreen") : translateUi("全屏预览", "Fullscreen preview")}
            className="absolute top-2 right-12 z-30"
            onClick={() => setIsFullscreen((value) => !value)}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            {isFullscreen ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
          </Button>
          <DialogHeader className="shrink-0 border-b px-5 py-4 pr-24">
            <DialogTitle className="truncate pr-2">{title}</DialogTitle>
            <DialogDescription className="truncate">
              {path || "outputs/*"}{size ? ` · ${size}` : ""}{mime ? ` · ${mime}` : ""}{isSnapshot ? ` · ${translateUi("发布时的文件快照", "Snapshot at publication")}` : ""}
            </DialogDescription>
          </DialogHeader>
          <div
            className={cn(
              "min-h-0 flex-1 bg-muted/15",
              isFullscreen ? "flex flex-col overflow-hidden" : "overflow-auto",
            )}
          >
            <FilePreviewContent
              enabled={viewerOpen && canPreview}
              fileId={fileId}
              fileSize={typeof data.size_bytes === "number" ? data.size_bytes : undefined}
              filename={path || title}
              mimeType={mime}
              imageZoom
              className={isFullscreen ? "flex h-full min-h-0 flex-1 flex-col" : "min-h-[32rem]"}
            />
          </div>
          <div className="flex shrink-0 flex-col-reverse gap-2 border-t bg-background px-5 py-3 sm:flex-row sm:justify-end">
            <Button disabled={!fileId || downloading} onClick={() => void onDownload()} size="sm" variant="outline">
              {downloading ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}
              {translateUi("下载", "Download")}
            </Button>
            <Button onClick={() => setViewerOpen(false)} size="sm">{translateUi("关闭", "Close")}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
