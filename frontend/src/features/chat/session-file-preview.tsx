import { getLocale as uiLocale } from '@/lib/i18n'
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useIsFetching, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, ChevronRight, ChevronUp, Download, Folder, GitFork, LoaderCircle, Maximize2, MessageSquareText, Minus, Pin, Plus, RefreshCw, Sparkles, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { downloadFile, fileStreamUrl, listSessionArchive, readSessionArchiveEntry, readWorkspaceFile, workspaceFileStream, type SessionArchiveLocation } from "@/api/files";
import { getMaterialReadingSummary, updateMaterialReadingState } from "@/api/node-resources";
import { ImageLightbox } from "@/components/chat/image-lightbox";
import { FilePreviewContent } from "@/components/resources/file-preview-content";
import type { TextSelectionHandler } from "@/components/resources/document-previewers";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { resolveFilePreviewKind } from "@/lib/file-preview";
import { sessionFileKey } from "@/lib/session-files";
import type { SessionFile } from "@/types/files";
import { useContextMenu } from "@/components/shared/context-menu";
import { toast } from "@/lib/notifications";
import { workspaceContextBridge } from "./workspace-context-bridge";
import { useI18n } from "@/lib/i18n";
import { NativeTextEditor } from './native-text-editor'
import "./session-file-preview.css";

const MIB = 1024 * 1024;
const svgFile = (name: string, mime = "") => /\.svg$/i.test(name) || mime === "image/svg+xml";
const zipFile = (name: string, mime = "") => /\.zip$/i.test(name) || ["application/zip", "application/x-zip-compressed"].includes(mime);
const errorText = (reason: unknown) => reason instanceof Error ? reason.message : translateUi("无法读取文件", "Unable to read file");
const ARCHIVE_PREVIEW_KINDS = new Set(["text", "html", "image", "pdf", "word", "spreadsheet", "powerpoint", "rtf", "epub", "audio", "video"]);
const previewScrollStorageKey = (workspaceId: string, sessionId: string, file: SessionFile) =>
  `learngraph:session-file-preview-scroll:v1:${JSON.stringify([workspaceId, sessionId, sessionFileKey(file)])}`;

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  saveUrl(url, name);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function saveUrl(url: string, name: string) {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
}

export async function downloadSessionFile(sessionId: string, file: SessionFile) {
  if (file.path && (file.file_id || file.source === 'desktop_project')) {
    saveUrl((await workspaceFileStream(sessionId, file.path)).url, file.filename);
  } else if (file.file_id) saveUrl(await fileStreamUrl(file.file_id), file.filename);
  else if (file.path) saveBlob(await readWorkspaceFile(sessionId, file.path, {}, true), file.filename);
}

function SvgFileView({ blob, name }: { blob: Blob; name: string }) {
  useUiLocale();
  const [url, setUrl] = useState("");
  const [source, setSource] = useState(false);
  const [text, setText] = useState("");
  const [failed, setFailed] = useState(false);
  const [full, setFull] = useState(false);
  const [zoom, setZoom] = useState(100);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const reset = () => { setZoom(100); stage.current?.scrollTo(0, 0); };
  useEffect(() => {
    const objectUrl = URL.createObjectURL(blob.slice(0, blob.size, "image/svg+xml"));
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [blob]);
  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    void blob.text().then(value => { if (!cancelled) setText(value); }, () => { if (!cancelled) setText(translateUi("无法读取源码。", "Unable to read source code.")); });
    return () => { cancelled = true; };
  }, [blob, source]);
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
      event.preventDefault();
      setZoom(value => Math.min(500, Math.max(50, value + (event.deltaY < 0 ? 25 : -25))));
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [failed, source, url]);
  return <div className="session-svg-preview">
    <div className="session-svg-preview__tools">
      <Button size="xs" variant={!source ? "secondary" : "ghost"} aria-pressed={!source} onClick={() => setSource(false)}>{translateUi("预览", "Preview")}</Button>
      <Button size="xs" variant={source ? "secondary" : "ghost"} aria-pressed={source} onClick={() => setSource(true)}>{translateUi("源码", "Source code")}</Button>
      {!source && !failed && url ? <div className="session-svg-preview__zoom">
        <Button size="icon-xs" variant="ghost" aria-label={translateUi("缩小 SVG", "Zoom out SVG")} disabled={zoom <= 50} onClick={() => setZoom(value => Math.max(50, value - 25))}><Minus /></Button>
        <Button size="xs" variant="ghost" aria-label={translateUi("适应画布", "Fit canvas")} title={translateUi("适应画布", "Fit canvas")} onClick={reset}>{zoom}%</Button>
        <Button size="icon-xs" variant="ghost" aria-label={translateUi("放大 SVG", "Zoom in SVG")} disabled={zoom >= 500} onClick={() => setZoom(value => Math.min(500, value + 25))}><Plus /></Button>
      </div> : null}
      <Button size="icon-xs" variant="ghost" aria-label={translateUi("全屏查看 SVG", "View SVG fullscreen")} title={translateUi("全屏查看 SVG", "View SVG fullscreen")} disabled={!url || failed} onClick={() => setFull(true)}><Maximize2 className="size-3.5" /></Button>
    </div>
    {source ? <pre className="session-svg-preview__source"><code>{text}</code></pre> : failed ? <p role="alert">{translateUi("无法渲染此 SVG，可查看源码或下载文件。", "Unable to render this SVG. View its source or download it.")}</p> : url ? <div ref={stage} className="session-svg-preview__stage" data-zoomed={zoom > 100} tabIndex={0} aria-label={translateUi("SVG 画布", "SVG canvas")}
      onPointerDown={event => {
        if (zoom <= 100 || event.button !== 0 || event.pointerType !== "mouse") return;
        const el = event.currentTarget;
        drag.current = { x: event.clientX, y: event.clientY, left: el.scrollLeft, top: el.scrollTop };
        el.setPointerCapture(event.pointerId);
      }} onPointerMove={event => {
        if (drag.current) event.currentTarget.scrollTo(drag.current.left + drag.current.x - event.clientX, drag.current.top + drag.current.y - event.clientY);
      }} onLostPointerCapture={() => { drag.current = null; }} onDoubleClick={reset}>
      <img src={url} alt={name} draggable={false} style={{ width: `${zoom}%` }} onError={() => setFailed(true)} />
    </div> : null}
    {url && full ? <ImageLightbox alt={name} dialogTitle={name} src={url} open={full} onOpenChange={setFull} actions={<button type="button" onClick={() => saveBlob(blob, name)}><Download className="size-4" />{translateUi("下载 SVG", "Download SVG")}</button>} /> : null}
  </div>;
}

function BlobPreview({
  blob,
  name,
  mime = "",
  inArchive = false,
  pdfPage,
  onPdfPageChange,
  onPdfPageCountChange,
  onTextSelection,
}: {
  blob: Blob;
  name: string;
  mime?: string;
  inArchive?: boolean;
  pdfPage?: number;
  onPdfPageChange?: (page: number) => void;
  onPdfPageCountChange?: (count: number) => void;
  onTextSelection?: TextSelectionHandler;
}) {
  useUiLocale();
  if (svgFile(name, mime)) return blob.size > 5 * MIB ? <p role="alert">{translateUi("SVG 超过 5 MiB，请下载后查看。", "This SVG exceeds 5 MiB. Download it to view.")}</p> : <SvgFileView blob={blob} name={name} />;
  const kind = resolveFilePreviewKind(name, mime);
  if (inArchive && !ARCHIVE_PREVIEW_KINDS.has(kind)) return <p>{translateUi("此条目暂不支持在线预览，请下载后查看。", "Online preview is unavailable for this entry. Download it to view.")}</p>;
  const htmlSource = inArchive && kind === "html";
  return (
    <>
      {htmlSource ? (
        <p className="border-b bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground" role="status">
          {translateUi("压缩包内的 HTML 出于安全隔离考虑，仅以纯文本源码形式展示；如需完整运行请下载后查看。", "For security, HTML inside archives is shown as plain source text. Download it to run it.")}
        </p>
      ) : null}
      <FilePreviewContent
        blob={blob}
        filename={htmlSource ? `${name}.txt` : name}
        mimeType={htmlSource ? "text/plain" : mime}
        imageInteractive={!inArchive}
        imageZoom={inArchive}
        pdfPage={pdfPage}
        onPdfPageChange={onPdfPageChange}
        onPdfPageCountChange={onPdfPageCountChange}
        onTextSelection={onTextSelection}
      />
    </>
  );
}

function ArchivePreview({ workspaceId, sessionId, file }: { workspaceId: string; sessionId: string; file: SessionFile }) {
  useUiLocale();
  const location: SessionArchiveLocation = file.file_id ? { file_id: file.file_id } : { path: file.path! };
  const key = ["workspaces", workspaceId, "sessions", sessionId, "archive", sessionFileKey(file)];
  const dir = useQuery({ queryKey: key, queryFn: ({ signal }) => listSessionArchive(sessionId, location, { signal }), retry: false, gcTime: 0 });
  const [query, setQuery] = useState("");
  const [folders, setFolders] = useState<Set<string>>(() => new Set());
  const [page, setPage] = useState(0);
  const [selection, setSelection] = useState<{ index: number; revision: string }>();
  const [showPreview, setShowPreview] = useState(false);
  const selected = selection && dir.data?.revision === selection.revision ? dir.data.entries.find(entry => entry.index === selection.index) : undefined;
  const name = selected?.path.split("/").at(-1) ?? "";
  const entries = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const all = dir.data?.entries ?? [];
    if (needle) return all.filter(entry => !entry.directory && entry.path.toLowerCase().includes(needle)).map(entry => ({ label: entry.path, depth: 0, entry }));
    type Row = { label: string; depth: number; entry: typeof all[number] };
    const groups = new Map<string, Row[]>();
    const seenFolders = new Set<string>();
    const add = (parent: string, row: Row) => {
      const rows = groups.get(parent);
      if (rows) rows.push(row);
      else groups.set(parent, [row]);
    };
    for (const entry of all) {
      const parts = entry.path.replace(/\/$/, "").split("/");
      let parent = "";
      for (let depth = 0; depth < parts.length; depth++) {
        const label = parts[depth];
        if (!entry.directory && depth === parts.length - 1) {
          add(parent, { label, depth, entry });
          continue;
        }
        const path = `${parent}${label}/`;
        if (!seenFolders.has(path)) {
          seenFolders.add(path);
          add(parent, { label, depth, entry: { index: -1, path, directory: true, size: 0 } });
        }
        parent = path;
      }
    }
    const rows: Row[] = [];
    const visit = (parent: string) => {
      for (const row of (groups.get(parent) ?? []).sort((a, b) => Number(b.entry.directory) - Number(a.entry.directory) || a.label.localeCompare(b.label, uiLocale(), { numeric: true }))) {
        rows.push(row);
        if (row.entry.directory && folders.has(row.entry.path)) visit(row.entry.path);
      }
    };
    visit("");
    return rows;
  }, [dir.data, folders, query, uiLocale()]);
  const kind = resolveFilePreviewKind(name);
  const memberLimit = svgFile(name) ? 5 * MIB : ["text", "html"].includes(kind) ? MIB : 10 * MIB;
  const canPreview = !!selected && ARCHIVE_PREVIEW_KINDS.has(kind) && selected.size <= memberLimit;
  const body = useQuery({ queryKey: [...key, selection?.revision, selected?.index], enabled: canPreview && showPreview,
    queryFn: ({ signal }) => readSessionArchiveEntry(sessionId, location, selection!.revision, selected!.index, { signal }), retry: false, staleTime: 60_000, gcTime: 5 * 60_000 });
  const [saving, setSaving] = useState(false);
  if (dir.isPending) return <p role="status">{translateUi("正在读取 ZIP 目录…", "Loading ZIP contents…")}</p>;
  if (dir.isError) return <div role="alert">{errorText(dir.error)} <Button size="xs" variant="outline" onClick={() => void dir.refetch()}>{translateUi("重试", "Retry")}</Button></div>;
  const currentPage = Math.min(page, Math.max(0, Math.ceil(entries.length / 100) - 1));
  return <div className="session-zip-preview" data-preview={Boolean(selected && showPreview)}>
    <nav className="session-zip-preview__directory" aria-label={translateUi("压缩包目录", "Archive contents")}>
      <Input aria-label={translateUi("搜索压缩包文件", "Search archive files")} placeholder={translateUi("搜索文件…", "Search files…")} value={query} onChange={event => { setQuery(event.target.value); setPage(0); }} />
      <small>{translateUi("压缩包目录 ·", "Archive contents · ")} {entries.length} {translateUi("项", " items")}</small>
      <ul>{entries.slice(currentPage * 100, (currentPage + 1) * 100).map(({ entry, label, depth }) => <li key={entry.directory ? entry.path : entry.index}><button type="button" style={{ paddingInlineStart: `${0.5 + Math.min(depth, 8) * 0.75}rem` }} aria-expanded={entry.directory ? folders.has(entry.path) : undefined} aria-pressed={entry.directory ? undefined : selected?.index === entry.index} title={entry.path} onClick={() => {
        if (entry.directory) setFolders(current => {
          const next = new Set(current);
          if (next.has(entry.path)) next.delete(entry.path); else next.add(entry.path);
          return next;
        });
        else { setSelection({ index: entry.index, revision: dir.data.revision }); setShowPreview(true); }
      }}>{entry.directory ? <>{folders.has(entry.path) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<Folder className="size-3.5 shrink-0" /></> : null}<span>{label}</span>{!entry.directory && <small>{(entry.size / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} KB</small>}</button></li>)}</ul>
      {entries.length === 0 && <p>{translateUi("没有匹配的条目。", "No matching entries.")}</p>}
      {entries.length > 100 && <div className="flex gap-1"><Button size="xs" variant="ghost" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>{translateUi("上一页", "Previous page")}</Button><Button size="xs" variant="ghost" disabled={(currentPage + 1) * 100 >= entries.length} onClick={() => setPage(currentPage + 1)}>{translateUi("下一页", "Next page")}</Button></div>}
    </nav>
    <section className="session-zip-preview__body" aria-label={translateUi("压缩包文件预览", "Archive entry preview")}>
      {selected && showPreview ? <><header>
        <Button className="session-zip-preview__back" size="xs" variant="ghost" onClick={() => setShowPreview(false)}>{translateUi("返回目录", "Back to contents")}</Button><strong title={selected.path}>{name}</strong>
        <Button aria-label={translateUi("下载压缩包条目", "Download archive entry")} title={translateUi("下载条目", "Download entry")} size="icon-xs" variant="ghost" disabled={saving} onClick={async () => {
          setSaving(true);
          try { saveBlob(body.data ?? await readSessionArchiveEntry(sessionId, location, dir.data.revision, selected.index), name); }
          catch (error) { toast.error(errorText(error)); }
          finally { setSaving(false); }
        }}><Download className="size-3.5" /></Button>
      </header>{!canPreview ? <p>{translateUi("此条目不支持在线预览或超过预览大小限制，请下载后查看。", "This entry cannot be previewed or exceeds the preview limit. Download it to view.")}</p> : body.isPending ? <p role="status">{translateUi("正在读取条目…", "Loading entry…")}</p> : body.isError ? <div role="alert">{errorText(body.error)} <Button size="xs" variant="ghost" onClick={() => { setSelection(undefined); void dir.refetch(); }}>{translateUi("刷新目录", "Refresh contents")}</Button></div> : <BlobPreview key={`${selection!.revision}:${selected.index}`} blob={body.data} name={name} inArchive />}</> : <p>{translateUi("从目录选择文件以预览。", "Select a file to preview.")}</p>}
    </section>
  </div>;
}

export function SessionFilePreviewTab({ workspaceId, sessionId, file, resourceId = sessionFileKey(file), onOpenSources }: { workspaceId: string; sessionId: string; file: SessionFile; resourceId?: string; onOpenSources?: () => void }) {
  const { tx } = useI18n();
  const queryClient=useQueryClient();
  const previewPrefix=['workspaces',workspaceId,'sessions',sessionId,'file-preview',sessionFileKey(file)];
  const archivePrefix=['workspaces',workspaceId,'sessions',sessionId,'archive',sessionFileKey(file)];
  const previewReads=useIsFetching({queryKey:previewPrefix});
  const archiveReads=useIsFetching({queryKey:archivePrefix});
  const liveNative=!file.file_id&&Boolean(file.path)&&file.source==='desktop_project';
  const contextMenu = useContextMenu();
  const [downloading, setDownloading] = useState(false);
  const [pdfPage, setPdfPage] = useState<number>(1);
  const [totalPages, setTotalPages] = useState<number>(0);
  const [selectedText, setSelectedText] = useState<string>("");
  const [nodesOpen, setNodesOpen] = useState<boolean>(false);
  const [syncSaved, setSyncSaved] = useState<boolean>(false);
  const restoredRef = useRef<string>("");
  const saveTimerRef = useRef<number | undefined>(undefined);
  const scrollStorageKey = previewScrollStorageKey(workspaceId, sessionId, file);
  const readingExcluded = useSyncExternalStore(
    workspaceContextBridge.subscribe,
    () => workspaceContextBridge.getState().excludedReadingFiles.has(resourceId),
  );
  const isPdfLike = resolveFilePreviewKind(file.filename, file.mime_type) === "pdf";
  const disabled = downloading || (!file.path && !file.file_id);
  const download = async () => {
    setDownloading(true);
    try { await downloadSessionFile(sessionId, file); }
    catch (error) { toast.error(errorText(error)); }
    finally { setDownloading(false); }
  };

  const previewBodyRef = useCallback((body: HTMLDivElement | null) => {
    if (!body) return;
    try {
      const saved = Number(window.localStorage.getItem(scrollStorageKey));
      if (Number.isFinite(saved) && saved >= 0) body.scrollTop = saved;
    } catch { /* Optional reading-position persistence. */ }
    const save = () => {
      try { window.localStorage.setItem(scrollStorageKey, String(body.scrollTop)); }
      catch { /* Optional reading-position persistence. */ }
    };
    body.addEventListener("scroll", save, { passive: true });
    return () => {
      save();
      body.removeEventListener("scroll", save);
    };
  }, [scrollStorageKey]);

  const settledPage = useDebouncedValue(pdfPage);
  const readingSummary = useQuery({
    queryKey: ["workspaces", workspaceId, "material-reading-summary", file.file_id, isPdfLike ? pdfPage : undefined],
    enabled: Boolean(file.file_id) && (!isPdfLike || nodesOpen || settledPage === pdfPage),
    queryFn: () => getMaterialReadingSummary("file", file.file_id!, isPdfLike ? { page: pdfPage } : undefined),
    staleTime: 15_000,
    retry: false,
  });

  // Restore persisted reading page or pending navigation target when opening this file.
  useEffect(() => {
    if (!file.file_id) return;
    const pending = workspaceContextBridge.consumePendingNavigation(file.file_id);
    if (pending?.page && pending.page > 0) {
      restoredRef.current = file.file_id;
      setPdfPage(pending.page);
      return;
    }
    const savedPage = readingSummary.data?.state.last_location?.page;
    if (
      typeof savedPage === "number" &&
      savedPage > 0 &&
      restoredRef.current !== file.file_id
    ) {
      restoredRef.current = file.file_id;
      setPdfPage(savedPage);
    }
  }, [file.file_id, readingSummary.data?.state.last_location?.page]);

  // Listen for reverse navigation requests (e.g. clicking an AI citation for this already-open file).
  useEffect(() => {
    if (!file.file_id) return;
    return workspaceContextBridge.subscribeNavigateResource((req) => {
      if (req.fileId === file.file_id && req.page && req.page > 0) {
        setPdfPage(req.page);
      }
    });
  }, [file.file_id]);

  // Report L2 reading location to WorkspaceContextBridge without re-rendering chat history.
  useEffect(() => {
    const location: Record<string, unknown> = isPdfLike
      ? { page: pdfPage, ...(totalPages > 0 ? { total_pages: totalPages } : {}) }
      : {};
    workspaceContextBridge.updateLocation(resourceId, file.filename, location, "file");
  }, [resourceId, file.filename, isPdfLike, pdfPage, totalPages]);

  // Debounced persistence of reading position & visited page coverage.
  useEffect(() => {
    if (!file.file_id || !isPdfLike) return;
    window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      void updateMaterialReadingState("file", file.file_id!, {
        last_location: {
          page: pdfPage,
          ...(totalPages > 0 ? { total_pages: totalPages } : {}),
        },
        visited_unit: `page:${pdfPage}`,
        ...(totalPages > 0 ? { total_units: totalPages } : {}),
      })
        .then(() => setSyncSaved(true))
        .catch(() => { /* best-effort background sync */ });
    }, 650);
    return () => window.clearTimeout(saveTimerRef.current);
  }, [file.file_id, isPdfLike, pdfPage, totalPages]);

  const handleTextSelection = useCallback<TextSelectionHandler>((value) => {
    const text = value.trim();
    if (!text) return;
    setSelectedText(text);
  }, []);

  const dispatchSelectionAction = (action: "explain" | "ask" | "quote") => {
    if (!selectedText) return;
    workspaceContextBridge.requestQuickAsk({
      action,
      resourceId,
      title: file.filename,
      selectedText,
      location: isPdfLike ? { page: pdfPage, ...(totalPages > 0 ? { total_pages: totalPages } : {}) } : {},
    });
    if (action === "quote") {
      toast.success(translateUi("已固定选中原文到对话输入框", "Selected source text pinned to composer"));
    }
    setSelectedText("");
  };

  const linkedNodes = readingSummary.data?.linked_nodes ?? [];
  const readingPct = Math.round((readingSummary.data?.state.reading_progress ?? 0) * 100);

  const kind = resolveFilePreviewKind(file.filename, file.mime_type);
  const editable = liveNative && file.size_bytes <= MIB && (
    kind === 'text' || kind === 'html' || /\.(csv|tsv|svg|env|gitignore|editorconfig)$/i.test(file.filename)
  );
  const preview = (
    <div className="right-rail-files__preview-body" ref={previewBodyRef}>
      <SessionFilePreview
        workspaceId={workspaceId}
        sessionId={sessionId}
        file={file}
        pdfPage={isPdfLike ? pdfPage : undefined}
        onPdfPageChange={isPdfLike ? setPdfPage : undefined}
        onPdfPageCountChange={isPdfLike ? setTotalPages : undefined}
        onTextSelection={handleTextSelection}
      />
    </div>
  );

  return <section {...contextMenu.bind({ kind: "file-preview", id: sessionFileKey(file), title: file.filename,
    actions: () => [{ id: "download", label: translateUi("下载文件", "Download file"), icon: <Download />, disabled, run: () => void download() }],
  })} className="session-file-preview-panel" aria-label={`文件预览：${file.filename}`}>
    <header className="right-rail-files__preview-head">
      {onOpenSources ? <Button size="icon-xs" variant="ghost" className="shrink-0" aria-label={tx("返回文件资料", "Back to sources")} title={tx("返回文件资料", "Back to sources")} onClick={onOpenSources}><ArrowLeft className="size-3.5" /></Button> : null}
      <div className="grid min-w-0 flex-1 gap-0.5"><strong title={file.filename}>{file.filename}</strong>{file.path && <span title={file.path}>{file.path}</span>}</div>
      <div className="flex shrink-0 items-center gap-1">
        {readingExcluded ? (
          <Button size="xs" variant="secondary" onClick={() => workspaceContextBridge.setFileReadingIncluded(resourceId, true)}>
            {translateUi("加回对话", "Add back to conversation")}
          </Button>
        ) : null}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={translateUi("固定此材料到对话上下文", "Pin this source to conversation context")}
          title={translateUi("固定到对话上下文", "Pin to conversation context")}
          onClick={() => {
            workspaceContextBridge.pinReference({
              kind: "file",
              resource_id: resourceId,
              title: file.filename,
              location: isPdfLike ? { page: pdfPage, ...(totalPages > 0 ? { total_pages: totalPages } : {}) } : {},
              selected_text: selectedText || null,
            });
            toast.success(translateUi("已固定到对话上下文", "Pinned to conversation context"));
          }}
        >
          <Pin className="size-3.5" />
        </Button>
        {liveNative ? <Button size="icon-xs" variant="ghost" aria-label={tx('刷新本机文件','Refresh live file')} title={tx('刷新本机文件','Refresh live file')}
          disabled={Boolean(previewReads||archiveReads)} onClick={()=>{void queryClient.invalidateQueries({queryKey:previewPrefix});void queryClient.invalidateQueries({queryKey:archivePrefix});}}>
          {previewReads||archiveReads?<LoaderCircle className="size-3.5 animate-spin"/>:<RefreshCw className="size-3.5"/>}
        </Button>:null}
        <Button size="icon-xs" variant="ghost" aria-label={translateUi("下载文件", "Download file")} title={translateUi("下载文件", "Download file")} disabled={disabled} onClick={() => void download()}><Download className="size-3.5" /></Button>
      </div>
    </header>
    {selectedText ? (
      <div className="session-file-selection-bar" role="toolbar" aria-label={translateUi("选中原文操作", "Selected source actions")}>
        <span className="session-file-selection-bar__snippet" title={selectedText}>
          「{selectedText.slice(0, 36)}{selectedText.length > 36 ? "…" : ""}」
        </span>
        <div className="session-file-selection-bar__actions">
          <Button size="xs" variant="secondary" onClick={() => dispatchSelectionAction("explain")}>
            <Sparkles className="size-3" />{translateUi("解释", "Explain")}
          </Button>
          <Button size="xs" variant="ghost" onClick={() => dispatchSelectionAction("ask")}>
            <MessageSquareText className="size-3" />{translateUi("提问", "Ask")}
          </Button>
          <Button size="xs" variant="ghost" onClick={() => dispatchSelectionAction("quote")}>
            <Pin className="size-3" />{translateUi("引用到对话", "Quote in conversation")}
          </Button>
          <Button size="icon-xs" variant="ghost" aria-label={translateUi("关闭选中栏", "Close selection toolbar")} onClick={() => setSelectedText("")}>
            <X className="size-3" />
          </Button>
        </div>
      </div>
    ) : null}
    {editable && file.path ? (
      <NativeTextEditor key={scrollStorageKey} workspaceId={workspaceId} scope={sessionId} path={file.path}>
        {preview}
      </NativeTextEditor>
    ) : preview}
    {file.file_id ? (
      <footer className="session-file-reader-footer" aria-label={translateUi("材料阅读状态与关联知识点", "Reading status & related concepts")}>
        <div className="session-file-reader-footer__row">
          <span className="session-file-reader-footer__sync">
            <span className="session-file-reader-footer__dot" aria-hidden="true" />
            {isPdfLike
              ? `已同步阅读位置 · 第 ${pdfPage}${totalPages > 0 ? ` / ${totalPages}` : ""} 页${readingPct > 0 ? ` (${readingPct}%)` : ""}`
              : syncSaved
                ? translateUi("已同步阅读状态", "Reading status synced")
                : translateUi("工作区上下文已就绪", "Workspace context ready")}
          </span>
          <button
            type="button"
            className="session-file-reader-footer__nodes-btn"
            aria-expanded={nodesOpen}
            onClick={() => setNodesOpen((open) => !open)}
          >
            <GitFork className="size-3" />
            <span>{translateUi("关联知识点 ·", "Related concepts · ")} {linkedNodes.length}</span>
            {nodesOpen ? <ChevronDown className="size-3" /> : <ChevronUp className="size-3" />}
          </button>
        </div>
        {nodesOpen ? (
          <div className="session-file-reader-footer__nodes-list">
            {linkedNodes.length === 0 ? (
              <p className="session-file-reader-footer__empty">{translateUi("暂未关联图谱知识点，可在图谱节点「学习资源」或对话中让 AI 自动关联。", "No concepts linked yet. Link them from a node's learning resources or ask AI in chat.")}</p>
            ) : (
              linkedNodes.map((node) => (
                <button
                  key={node.link_id}
                  type="button"
                  className={`session-file-reader-footer__node-chip ${node.matches_location ? "is-current-page" : ""}`}
                  onClick={() =>
                    workspaceContextBridge.requestFocusGraphNode({
                      graphId: node.graph_id,
                      nodeId: node.node_id,
                    })
                  }
                >
                  <span className="truncate">{node.node_label}</span>
                  {node.fragment_label ? <small>{node.fragment_label}</small> : null}
                </button>
              ))
            )}
          </div>
        ) : null}
      </footer>
    ) : null}
  </section>;
}

export function SessionFilePreview({
  workspaceId,
  sessionId,
  file,
  pdfPage,
  onPdfPageChange,
  onPdfPageCountChange,
  onTextSelection,
}: {
  workspaceId: string;
  sessionId: string;
  file: SessionFile;
  pdfPage?: number;
  onPdfPageChange?: (page: number) => void;
  onPdfPageCountChange?: (count: number) => void;
  onTextSelection?: TextSelectionHandler;
}) {
  useUiLocale();
  const svg = svgFile(file.filename, file.mime_type);
  const zip = zipFile(file.filename, file.mime_type);
  const kind = resolveFilePreviewKind(file.filename, file.mime_type);
  const oversized = svg && file.size_bytes > 5 * MIB;
  const nativeStream = !file.file_id && !!file.path && file.source === 'desktop_project' && !zip && !svg && kind !== 'unsupported';
  const stream = useQuery({queryKey:["workspaces",workspaceId,"sessions",sessionId,"file-preview",sessionFileKey(file),file.size_bytes,"live-stream"],
    enabled:nativeStream,queryFn:({signal})=>workspaceFileStream(sessionId,file.path!,{signal}),retry:false,gcTime:0,
    refetchOnWindowFocus:false,refetchOnReconnect:false});
  const needsBlob = !nativeStream && !zip && !oversized && (svg || (!file.file_id && !!file.path && kind !== "unsupported"));
  const preview = useQuery({ queryKey: ["workspaces", workspaceId, "sessions", sessionId, "file-preview", sessionFileKey(file), file.size_bytes], enabled: needsBlob,
    queryFn: ({ signal }) => file.file_id ? downloadFile(file.file_id, { signal }, 5 * MIB) : readWorkspaceFile(sessionId, file.path!, { signal }), retry: false, gcTime: 0 });
  if (!file.file_id && !file.path) return <p role="alert">{translateUi("文件没有可读取的内容。", "No readable content in this file.")}</p>;
  if (zip) return <ArchivePreview workspaceId={workspaceId} sessionId={sessionId} file={file} />;
  if (oversized) return <p role="alert">{translateUi("SVG 超过 5 MiB，请下载后查看。", "This SVG exceeds 5 MiB. Download it to view.")}</p>;
  if (nativeStream) {
    if(stream.isPending) return <p role="status">{translateUi("正在读取文件信息…", "Loading live file information…")}</p>;
    if(stream.isError) return <div role="alert">{errorText(stream.error)} <Button size="xs" variant="ghost" onClick={()=>void stream.refetch()}>{translateUi("重试", "Retry")}</Button></div>;
    return <FilePreviewContent url={stream.data.url} fileSize={stream.data.size} filename={file.filename} mimeType={file.mime_type}
      imageInteractive className="right-rail-files__canvas" pdfPage={pdfPage} onPdfPageChange={onPdfPageChange}
      onPdfPageCountChange={onPdfPageCountChange} onTextSelection={onTextSelection}/>;
  }
  if (!needsBlob) {
    return file.file_id ? (
      <FilePreviewContent
        fileId={file.file_id}
        fileSize={file.size_bytes}
        filename={file.filename}
        mimeType={file.mime_type}
        imageInteractive
        className="right-rail-files__canvas"
        pdfPage={pdfPage}
        onPdfPageChange={onPdfPageChange}
        onPdfPageCountChange={onPdfPageCountChange}
        onTextSelection={onTextSelection}
      />
    ) : (
      <p>{translateUi("此格式暂不支持在线预览，请下载后查看。", "Online preview is unavailable for this format. Download it to view.")}</p>
    );
  }
  if (preview.isPending) return <p role="status">{translateUi("正在读取文件内容…", "Loading file contents…")}</p>;
  if (preview.isError) return <div role="alert">{errorText(preview.error)} <Button size="xs" variant="ghost" onClick={() => void preview.refetch()}>{translateUi("重试", "Retry")}</Button></div>;
  return (
    <BlobPreview
      key={sessionFileKey(file)}
      blob={preview.data}
      name={file.filename}
      mime={file.mime_type}
      pdfPage={pdfPage}
      onPdfPageChange={onPdfPageChange}
      onPdfPageCountChange={onPdfPageCountChange}
      onTextSelection={onTextSelection}
    />
  );
}
