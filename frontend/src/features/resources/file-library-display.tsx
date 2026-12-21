import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useFileStreamUrl } from "@/hooks/use-file-stream-url";
import { useEffect, useRef, useState } from "react";
import {
  Archive,
  File,
  FileImage,
  FileText,
  FileSpreadsheet,
  Presentation,
  FileCode,
  Music,
  Video,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import type { FileRecord } from "@/types/files";
import { type LibraryBatchItem } from "./library-batch";
import {
  type FileCategory,
  type IndexStatus,
  fileCategory,
  fileType,
  indexStatuses,
  uploadExtension,
} from "./file-library-model";

/** 已应用的筛选条件：只在用户真的筛过之后才出现。 */
export function FileFilterChip({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <span className="file-library-chip">
      {label}
      <button aria-label={`移除筛选 ${label}`} onClick={onClear} type="button">
        <X aria-hidden="true" className="size-3" />
      </button>
    </span>
  );
}

export function IndexStatusButton({ status, onClick }: { status: IndexStatus; onClick: () => void }) {
  const { label, color } = indexStatuses[status];
  return (
    <button
      aria-label={`${label}：查看索引详情`}
      className={`inline-flex min-h-7 items-center gap-1.5 whitespace-nowrap rounded-sm text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${color}`}
      onClick={onClick}
      type="button"
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {label}
    </button>
  );
}

const fileTones: Record<FileCategory, string> = {
  all: "slate", other: "slate", image: "violet", document: "blue", spreadsheet: "green",
  powerpoint: "amber", pdf: "rose", audio: "violet", video: "violet", archive: "amber",
};

export function FileIcon({ file }: { file: FileRecord }) {
  const category = fileCategory(file);
  const Icon = { image: FileImage, document: FileText, spreadsheet: FileSpreadsheet,
    powerpoint: Presentation, pdf: FileText, audio: Music, video: Video,
    archive: Archive, other: File, all: File }[category];
  const DisplayIcon = /\.(html?|jsx?|tsx?|py|json|css)$/i.test(file.original_name) ? FileCode : Icon;
  return <span aria-hidden="true" className={`file-library-tone file-library-tone--${fileTones[category]} grid size-8 shrink-0 place-items-center rounded-md`}><DisplayIcon className="size-4" /></span>;
}

export function LibraryBatchProgress({ title, items, onDismiss }: { title: string; items: LibraryBatchItem[]; onDismiss: () => void }) {
  useUiLocale();
  if (!items.length) return null;
  const finished = items.filter(({ phase }) => phase === "done" || phase === "failed").length;
  const failed = items.filter(({ phase }) => phase === "failed").length;
  return (
    <details className="mb-2 rounded-md border px-3 py-2 text-sm" open={failed > 0 || undefined}>
      <summary className="cursor-pointer">
        <span role="status">{title} · 已处理 {finished}/{items.length}{failed ? ` · ${failed} 项失败` : ""}</span>
      </summary>
      <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto text-xs">
        {items.map((item) => <li key={item.id} className="break-all">{item.name} · <span className={item.phase === "failed" ? "text-destructive" : "text-muted-foreground"}>{item.detail}</span></li>)}
      </ul>
      {finished === items.length ? <Button size="xs" variant="ghost" onClick={onDismiss}>{translateUi("收起", "Collapse")}{title}结果</Button> : null}
    </details>
  );
}

export function FileThumbnail({ file }: { file: FileRecord }) {
  const isImage = fileCategory(file) === "image";
  const thumbnailRef = useRef<HTMLSpanElement>(null);
  const [nearViewport, setNearViewport] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const element = thumbnailRef.current;
    if (!element || !isImage || nearViewport) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setNearViewport(true);
    }, { rootMargin: "160px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [isImage, nearViewport]);
  const { source: url, failed: streamFailed } = useFileStreamUrl(isImage && nearViewport ? file.id : undefined);
  const [failedId, setFailedId] = useState("");
  const failed = failedId === file.id || streamFailed;
  const format = uploadExtension(file.original_name).slice(1).toUpperCase();
  const archive = fileCategory(file) === "archive";
  return (
    <span ref={thumbnailRef} className={`file-library-tone file-library-tone--${fileTones[fileCategory(file)]} grid ${isImage ? "h-24" : "h-20"} w-full place-items-center overflow-hidden rounded-md`}>
      {url && !failed ? (
        <img alt="" className="size-full min-h-0 object-contain" decoding="async" loading="lazy" onError={() => setFailedId(file.id)} src={url} />
      ) : (
        <span aria-hidden="true" className="relative grid h-14 w-11 place-items-center">
          <svg className="size-full" fill="none" viewBox="0 0 56 72">
            <path className="fill-card stroke-current" d="M8 3h27l13 13v49H8z" strokeWidth="1.25" />
            <path d="M35 3v13h13" stroke="currentColor" strokeWidth="1.25" />
            {archive ? <path d="M25 13v4m5 1v4m-5 1v4m5 1v4m-5 1v4m5 1v4" stroke="currentColor" strokeWidth="4" opacity=".55" /> : <path d="M16 25h23m-23 8h23m-23 8h16" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" opacity=".5" />}
          </svg>
          <span className="file-library-format absolute bottom-0 max-w-full truncate rounded px-1.5 text-[10px] leading-4 font-semibold">{format || fileType(file)}</span>
        </span>
      )}
    </span>
  );
}
