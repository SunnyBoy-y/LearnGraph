import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

import { PREVIEW_RANGE_BYTES, type SeekableFile } from "@/lib/seekable-file";
import { Button } from "@/components/ui/button";
import { CodeFileViewer } from "./code-file-viewer";

export function RangeTextViewer({ source, filename, mimeType }: { source: SeekableFile; filename: string; mimeType?: string }) {
  useUiLocale();
  const [page, setPage] = useState(0);
  const [pageDraft, setPageDraft] = useState("1");
  const [content, setContent] = useState<{ page: number; text?: string; error?: string }>();
  const pages = Math.max(1, Math.ceil(source.size / PREVIEW_RANGE_BYTES));
  useEffect(() => {
    setPageDraft(String(page + 1));
  }, [page]);
  useEffect(() => {
    const controller = new AbortController();
    // Overlap adjacent fragments so multibyte characters and split lines at
    // boundaries can be aligned to whole lines without retaining prior chunks.
    const rawBegin = page * PREVIEW_RANGE_BYTES;
    const rawEnd = Math.min(source.size, (page + 1) * PREVIEW_RANGE_BYTES);
    const overlapLeft = page > 0 ? 4096 : 0;
    const overlapRight = rawEnd < source.size ? 4096 : 0;
    const begin = Math.max(0, rawBegin - overlapLeft);
    const end = Math.min(source.size, rawEnd + overlapRight);
    void Promise.all([source.read(0, Math.min(64, source.size), controller.signal), source.read(begin, end, controller.signal)]).then(([header, bytes]) => {
      let start = 0;
      let text: string;
      const isUtf16 = header[0] === 0xff && header[1] === 0xfe || header[0] === 0xfe && header[1] === 0xff;
      if (isUtf16) {
        text = new TextDecoder(header[0] === 0xff ? "utf-16le" : "utf-16be").decode(bytes, { stream: true });
      } else {
        while (start < 4 && bytes[start] >= 0x80 && bytes[start] < 0xc0) start++;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start), { stream: true }); }
        catch { text = new TextDecoder("gb18030").decode(bytes, { stream: true }); }
        // Trim partial leading/trailing lines across chunk boundaries when newlines exist.
        if (page > 0) {
          const firstBreak = text.indexOf("\n");
          if (firstBreak >= 0 && firstBreak < overlapLeft + 512) {
            text = text.slice(firstBreak + 1);
          }
        }
        if (rawEnd < source.size) {
          const approxEnd = text.length - Math.min(text.length, overlapRight);
          const nextBreak = text.indexOf("\n", Math.max(0, approxEnd));
          if (nextBreak >= 0) {
            text = text.slice(0, nextBreak);
          }
        }
      }
      if (!controller.signal.aborted) setContent({ page, text });
    }).catch((reason: unknown) => { if (!controller.signal.aborted) setContent({ page, error: reason instanceof Error ? reason.message : "文本片段读取失败" }); });
    return () => controller.abort();
  }, [page, source]);
  const commitPageDraft = () => {
    const parsed = Number.parseInt(pageDraft, 10);
    if (!Number.isFinite(parsed)) {
      setPageDraft(String(page + 1));
      return;
    }
    const clamped = Math.min(pages, Math.max(1, parsed)) - 1;
    setPageDraft(String(clamped + 1));
    if (clamped !== page) setPage(clamped);
  };
  const current = content?.page === page ? content : undefined;
  return (
    <div>
      <div className="file-preview-toolbar">
        <Button aria-label={translateUi("上一段文本", "Previous text section")} disabled={!page} onClick={() => setPage((value) => value - 1)} size="icon-sm" variant="ghost"><ChevronLeft /></Button>
        <div className="flex items-center gap-1 text-xs tabular-nums">
          <span>{translateUi("分段阅读 ·", "Section reader · ")}</span>
          <input
            aria-label={translateUi("跳转到指定文本分段", "Go to text section")}
            className="h-6 w-12 rounded border border-input bg-background px-1 text-center text-xs tabular-nums focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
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
          <span className="text-muted-foreground">/ {pages}</span>
        </div>
        <Button aria-label={translateUi("下一段文本", "Next text section")} disabled={page + 1 >= pages} onClick={() => setPage((value) => value + 1)} size="icon-sm" variant="ghost"><ChevronRight /></Button>
      </div>
      {current?.error ? <p className="p-6 text-sm text-destructive" role="alert">{current.error}</p> : current ? (
        <CodeFileViewer text={current.text ?? ""} filename={filename} mimeType={mimeType} />
      ) : <p className="p-6 text-sm text-muted-foreground" role="status">{translateUi("正在读取文本片段…", "Loading text section…")}</p>}
    </div>
  );
}
