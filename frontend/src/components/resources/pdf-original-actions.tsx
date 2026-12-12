import { useEffect, useRef, useState } from "react";
import { Download, ExternalLink, LoaderCircle, MoreHorizontal } from "lucide-react";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { downloadBlobInBrowser } from "@/lib/browser-download";
import { tx } from "@/lib/i18n";
import { saveBlobViaNative } from "@/lib/native-download";
import { toast } from "@/lib/notifications";
import type { SeekableFile } from "@/lib/seekable-file";
import { readPdfOriginal } from "./pdf-original";

function openBlobInBrowser(blob: Blob, popup: Window, page: number) {
  const url = URL.createObjectURL(blob);
  try { popup.location.replace(`${url}#page=${page}`); }
  catch (error) { URL.revokeObjectURL(url); throw error; }
  // The native viewer can request further blob ranges while it remains open.
  const interval = window.setInterval(() => {
    if (popup.closed) { window.clearInterval(interval); URL.revokeObjectURL(url); }
  }, 30_000);
}

export function PdfOriginalActions({ source, filename, page }: { source?: SeekableFile; filename: string; page: number }) {
  const [busy, setBusy] = useState(false);
  const controllerRef = useRef<AbortController | undefined>(undefined);
  const pendingPopup = useRef<Window | null>(null);
  useEffect(() => () => { controllerRef.current?.abort(); pendingPopup.current?.close(); }, []);
  function run(action: "open" | "download") {
    if (!source || controllerRef.current) return;
    let popup: Window | null = null;
    if (action === "open") {
      popup = window.open("about:blank", "_blank");
      if (!popup) { toast.error(tx("浏览器阻止了新窗口，请允许此站点弹出窗口", "The browser blocked the new window. Allow popups for this site.")); return; }
      popup.opener = null;
      pendingPopup.current = popup;
    }
    const controller = new AbortController();
    controllerRef.current = controller;
    setBusy(true);
    void readPdfOriginal(source, controller.signal).then(async blob => {
      if (action === "open" && popup) {
        if (!popup.closed) openBlobInBrowser(blob, popup, page);
        pendingPopup.current = null;
      } else if (!await saveBlobViaNative(blob, filename)) downloadBlobInBrowser(blob, filename, 60_000);
    }).catch((error: unknown) => {
      popup?.close();
      pendingPopup.current = null;
      if (!controller.signal.aborted) toast.error(error instanceof Error ? error.message : tx("无法读取 PDF 原件", "Could not read the original PDF."));
    }).finally(() => {
      controllerRef.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    });
  }
  return <DropdownMenu><DropdownMenuTrigger asChild><Button aria-label={tx("PDF 原件操作", "Original PDF actions")} title={tx("PDF 原件操作", "Original PDF actions")} size="icon-sm" variant="ghost" type="button" disabled={busy || !source}>{busy ? <LoaderCircle className="animate-spin" /> : <MoreHorizontal />}</Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" container={document.fullscreenElement as HTMLElement | undefined}>
      <DropdownMenuItem onSelect={() => run("open")}><ExternalLink />{tx("用浏览器打开原件", "Open original in browser")}</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => run("download")}><Download />{tx("下载原件（不含本机笔迹）", "Download original (without local ink)")}</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}
