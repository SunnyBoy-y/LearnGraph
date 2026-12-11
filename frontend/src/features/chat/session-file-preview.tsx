import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, ChevronRight, ChevronUp, Download, Folder, GitFork, Maximize2, MessageSquareText, Minus, Pin, Plus, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { downloadFile, fileStreamUrl, listSessionArchive, readSessionArchiveEntry, readWorkspaceFile, type SessionArchiveLocation } from "@/api/files";
import { getMaterialReadingSummary, updateMaterialReadingState } from "@/api/node-resources";
import { ImageLightbox } from "@/components/chat/image-lightbox";
import { FilePreviewContent } from "@/components/resources/file-preview-content";
import type { TextSelectionHandler } from "@/components/resources/document-previewers";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { resolveFilePreviewKind } from "@/lib/file-preview";
import { sessionFileKey } from "@/lib/session-files";
import type { SessionFile } from "@/types/files";
import { useContextMenu } from "@/components/shared/context-menu";
import { toast } from "@/lib/notifications";
import { workspaceContextBridge } from "./workspace-context-bridge";
import { useI18n } from "@/lib/i18n";
import "./session-file-preview.css";

const MIB = 1024 * 1024;
const svgFile = (name: string, mime = "") => /\.svg$/i.test(name) || mime === "image/svg+xml";
const zipFile = (name: string, mime = "") => /\.zip$/i.test(name) || ["application/zip", "application/x-zip-compressed"].includes(mime);
const errorText = (reason: unknown) => reason instanceof Error ? reason.message : "无法读取文件";
const ARCHIVE_PREVIEW_KINDS = new Set(["text", "html", "image", "pdf", "word", "spreadsheet", "powerpoint", "rtf", "epub", "audio", "video"]);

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
  if (file.file_id) saveUrl(await fileStreamUrl(file.file_id), file.filename);
  else if (file.path) saveBlob(await readWorkspaceFile(sessionId, file.path, {}, true), file.filename);
}

function SvgFileView({ blob, name }: { blob: Blob; name: string }) {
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
    void blob.text().then(value => { if (!cancelled) setText(value); }, () => { if (!cancelled) setText("无法读取源码。"); });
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
      <Button size="xs" variant={!source ? "secondary" : "ghost"} aria-pressed={!source} onClick={() => setSource(false)}>预览</Button>
      <Button size="xs" variant={source ? "secondary" : "ghost"} aria-pressed={source} onClick={() => setSource(true)}>源码</Button>
      {!source && !failed && url ? <div className="session-svg-preview__zoom">
        <Button size="icon-xs" variant="ghost" aria-label="缩小 SVG" disabled={zoom <= 50} onClick={() => setZoom(value => Math.max(50, value - 25))}><Minus /></Button>
        <Button size="xs" variant="ghost" aria-label="适应画布" title="适应画布" onClick={reset}>{zoom}%</Button>
        <Button size="icon-xs" variant="ghost" aria-label="放大 SVG" disabled={zoom >= 500} onClick={() => setZoom(value => Math.min(500, value + 25))}><Plus /></Button>
      </div> : null}
      <Button size="icon-xs" variant="ghost" aria-label="全屏查看 SVG" title="全屏查看 SVG" disabled={!url || failed} onClick={() => setFull(true)}><Maximize2 className="size-3.5" /></Button>
    </div>
    {source ? <pre className="session-svg-preview__source"><code>{text}</code></pre> : failed ? <p role="alert">无法渲染此 SVG，可查看源码或下载文件。</p> : url ? <div ref={stage} className="session-svg-preview__stage" data-zoomed={zoom > 100} tabIndex={0} aria-label="SVG 画布"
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
    {url && full ? <ImageLightbox alt={name} dialogTitle={name} src={url} open={full} onOpenChange={setFull} actions={<button type="button" onClick={() => saveBlob(blob, name)}><Download className="size-4" />下载 SVG</button>} /> : null}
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
  if (svgFile(name, mime)) return blob.size > 5 * MIB ? <p role="alert">SVG 超过 5 MiB，请下载后查看。</p> : <SvgFileView blob={blob} name={name} />;
  const kind = resolveFilePreviewKind(name, mime);
  if (inArchive && !ARCHIVE_PREVIEW_KINDS.has(kind)) return <p>此条目暂不支持在线预览，请下载后查看。</p>;
  const htmlSource = inArchive && kind === "html";
  return (
    <>
      {htmlSource ? (
        <p className="border-b bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground" role="status">
          压缩包内的 HTML 出于安全隔离考虑，仅以纯文本源码形式展示；如需完整运行请下载后查看。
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
      for (const row of (groups.get(parent) ?? []).sort((a, b) => Number(b.entry.directory) - Number(a.entry.directory) || a.label.localeCompare(b.label, "zh-CN", { numeric: true }))) {
        rows.push(row);
        if (row.entry.directory && folders.has(row.entry.path)) visit(row.entry.path);
      }
    };
    visit("");
    return rows;
  }, [dir.data, folders, query]);
  const kind = resolveFilePreviewKind(name);
  const memberLimit = svgFile(name) ? 5 * MIB : ["text", "html"].includes(kind) ? MIB : 10 * MIB;
  const canPreview = !!selected && ARCHIVE_PREVIEW_KINDS.has(kind) && selected.size <= memberLimit;
  const body = useQuery({ queryKey: [...key, selection?.revision, selected?.index], enabled: canPreview && showPreview,
    queryFn: ({ signal }) => readSessionArchiveEntry(sessionId, location, selection!.revision, selected!.index, { signal }), retry: false, staleTime: 60_000, gcTime: 5 * 60_000 });
  const [saving, setSaving] = useState(false);
  if (dir.isPending) return <p role="status">正在读取 ZIP 目录…</p>;
  if (dir.isError) return <div role="alert">{errorText(dir.error)} <Button size="xs" variant="outline" onClick={() => void dir.refetch()}>重试</Button></div>;
  const currentPage = Math.min(page, Math.max(0, Math.ceil(entries.length / 100) - 1));
  return <div className="session-zip-preview" data-preview={Boolean(selected && showPreview)}>
    <nav className="session-zip-preview__directory" aria-label="压缩包目录">
      <Input aria-label="搜索压缩包文件" placeholder="搜索文件…" value={query} onChange={event => { setQuery(event.target.value); setPage(0); }} />
      <small>压缩包目录 · {entries.length} 项</small>
      <ul>{entries.slice(currentPage * 100, (currentPage + 1) * 100).map(({ entry, label, depth }) => <li key={entry.directory ? entry.path : entry.index}><button type="button" style={{ paddingInlineStart: `${0.5 + Math.min(depth, 8) * 0.75}rem` }} aria-expanded={entry.directory ? folders.has(entry.path) : undefined} aria-pressed={entry.directory ? undefined : selected?.index === entry.index} title={entry.path} onClick={() => {
        if (entry.directory) setFolders(current => {
          const next = new Set(current);
          if (next.has(entry.path)) next.delete(entry.path); else next.add(entry.path);
          return next;
        });
        else { setSelection({ index: entry.index, revision: dir.data.revision }); setShowPreview(true); }
      }}>{entry.directory ? <>{folders.has(entry.path) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<Folder className="size-3.5 shrink-0" /></> : null}<span>{label}</span>{!entry.directory && <small>{(entry.size / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} KB</small>}</button></li>)}</ul>
      {entries.length === 0 && <p>没有匹配的条目。</p>}
      {entries.length > 100 && <div className="flex gap-1"><Button size="xs" variant="ghost" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>上一页</Button><Button size="xs" variant="ghost" disabled={(currentPage + 1) * 100 >= entries.length} onClick={() => setPage(currentPage + 1)}>下一页</Button></div>}
    </nav>
    <section className="session-zip-preview__body" aria-label="压缩包文件预览">
      {selected && showPreview ? <><header>
        <Button className="session-zip-preview__back" size="xs" variant="ghost" onClick={() => setShowPreview(false)}>返回目录</Button><strong title={selected.path}>{name}</strong>
        <Button aria-label="下载压缩包条目" title="下载条目" size="icon-xs" variant="ghost" disabled={saving} onClick={async () => {
          setSaving(true);
          try { saveBlob(body.data ?? await readSessionArchiveEntry(sessionId, location, dir.data.revision, selected.index), name); }
          catch (error) { toast.error(errorText(error)); }
          finally { setSaving(false); }
        }}><Download className="size-3.5" /></Button>
      </header>{!canPreview ? <p>此条目不支持在线预览或超过预览大小限制，请下载后查看。</p> : body.isPending ? <p role="status">正在读取条目…</p> : body.isError ? <div role="alert">{errorText(body.error)} <Button size="xs" variant="ghost" onClick={() => { setSelection(undefined); void dir.refetch(); }}>刷新目录</Button></div> : <BlobPreview key={`${selection!.revision}:${selected.index}`} blob={body.data} name={name} inArchive />}</> : <p>从目录选择文件以预览。</p>}
    </section>
  </div>;
}

export function SessionFilePreviewTab({ workspaceId, sessionId, file, resourceId = sessionFileKey(file), onOpenSources }: { workspaceId: string; sessionId: string; file: SessionFile; resourceId?: string; onOpenSources?: () => void }) {
  const { tx } = useI18n();
  const contextMenu = useContextMenu();
  const [downloading, setDownloading] = useState(false);
  const [pdfPage, setPdfPage] = useState<number>(1);
  const [totalPages, setTotalPages] = useState<number>(0);
  const [selectedText, setSelectedText] = useState<string>("");
  const [nodesOpen, setNodesOpen] = useState<boolean>(false);
  const [syncSaved, setSyncSaved] = useState<boolean>(false);
  const restoredRef = useRef<string>("");
  const saveTimerRef = useRef<number | undefined>(undefined);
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

  const readingSummary = useQuery({
    queryKey: ["workspaces", workspaceId, "material-reading-summary", file.file_id, isPdfLike ? pdfPage : undefined],
    enabled: Boolean(file.file_id),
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

  const handleTextSelection: TextSelectionHandler = (value) => {
    const text = value.trim();
    if (!text) return;
    setSelectedText(text);
  };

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
      toast.success("已固定选中原文到对话输入框");
    }
    setSelectedText("");
  };

  const linkedNodes = readingSummary.data?.linked_nodes ?? [];
  const readingPct = Math.round((readingSummary.data?.state.reading_progress ?? 0) * 100);

  return <section {...contextMenu.bind({ kind: "file-preview", id: sessionFileKey(file), title: file.filename,
    actions: () => [{ id: "download", label: "下载文件", icon: <Download />, disabled, run: () => void download() }],
  })} className="session-file-preview-panel" aria-label={`文件预览：${file.filename}`}>
    <header className="right-rail-files__preview-head">
      {onOpenSources ? <Button size="icon-xs" variant="ghost" className="shrink-0" aria-label={tx("返回文件资料", "Back to sources")} title={tx("返回文件资料", "Back to sources")} onClick={onOpenSources}><ArrowLeft className="size-3.5" /></Button> : null}
      <div className="grid min-w-0 flex-1 gap-0.5"><strong title={file.filename}>{file.filename}</strong>{file.path && <span title={file.path}>{file.path}</span>}</div>
      <div className="flex shrink-0 items-center gap-1">
        {readingExcluded ? (
          <Button size="xs" variant="secondary" onClick={() => workspaceContextBridge.setFileReadingIncluded(resourceId, true)}>
            加回对话
          </Button>
        ) : null}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="固定此材料到对话上下文"
          title="固定到对话上下文"
          onClick={() => {
            workspaceContextBridge.pinReference({
              kind: "file",
              resource_id: resourceId,
              title: file.filename,
              location: isPdfLike ? { page: pdfPage, ...(totalPages > 0 ? { total_pages: totalPages } : {}) } : {},
              selected_text: selectedText || null,
            });
            toast.success("已固定到对话上下文");
          }}
        >
          <Pin className="size-3.5" />
        </Button>
        <Button size="icon-xs" variant="ghost" aria-label="下载文件" title="下载文件" disabled={disabled} onClick={() => void download()}><Download className="size-3.5" /></Button>
      </div>
    </header>
    {selectedText ? (
      <div className="session-file-selection-bar" role="toolbar" aria-label="选中原文操作">
        <span className="session-file-selection-bar__snippet" title={selectedText}>
          「{selectedText.slice(0, 36)}{selectedText.length > 36 ? "…" : ""}」
        </span>
        <div className="session-file-selection-bar__actions">
          <Button size="xs" variant="secondary" onClick={() => dispatchSelectionAction("explain")}>
            <Sparkles className="size-3" />解释
          </Button>
          <Button size="xs" variant="ghost" onClick={() => dispatchSelectionAction("ask")}>
            <MessageSquareText className="size-3" />提问
          </Button>
          <Button size="xs" variant="ghost" onClick={() => dispatchSelectionAction("quote")}>
            <Pin className="size-3" />引用到对话
          </Button>
          <Button size="icon-xs" variant="ghost" aria-label="关闭选中栏" onClick={() => setSelectedText("")}>
            <X className="size-3" />
          </Button>
        </div>
      </div>
    ) : null}
    <div className="right-rail-files__preview-body">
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
    {file.file_id ? (
      <footer className="session-file-reader-footer" aria-label="材料阅读状态与关联知识点">
        <div className="session-file-reader-footer__row">
          <span className="session-file-reader-footer__sync">
            <span className="session-file-reader-footer__dot" aria-hidden="true" />
            {isPdfLike
              ? `已同步阅读位置 · 第 ${pdfPage}${totalPages > 0 ? ` / ${totalPages}` : ""} 页${readingPct > 0 ? ` (${readingPct}%)` : ""}`
              : syncSaved
                ? "已同步阅读状态"
                : "工作区上下文已就绪"}
          </span>
          <button
            type="button"
            className="session-file-reader-footer__nodes-btn"
            aria-expanded={nodesOpen}
            onClick={() => setNodesOpen((open) => !open)}
          >
            <GitFork className="size-3" />
            <span>关联知识点 · {linkedNodes.length}</span>
            {nodesOpen ? <ChevronDown className="size-3" /> : <ChevronUp className="size-3" />}
          </button>
        </div>
        {nodesOpen ? (
          <div className="session-file-reader-footer__nodes-list">
            {linkedNodes.length === 0 ? (
              <p className="session-file-reader-footer__empty">暂未关联图谱知识点，可在图谱节点「学习资源」或对话中让 AI 自动关联。</p>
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
  const svg = svgFile(file.filename, file.mime_type);
  const zip = zipFile(file.filename, file.mime_type);
  const kind = resolveFilePreviewKind(file.filename, file.mime_type);
  const oversized = svg && file.size_bytes > 5 * MIB;
  const needsBlob = !zip && !oversized && (svg || (!file.file_id && !!file.path && kind !== "unsupported"));
  const preview = useQuery({ queryKey: ["workspaces", workspaceId, "sessions", sessionId, "file-preview", sessionFileKey(file), file.size_bytes], enabled: needsBlob,
    queryFn: ({ signal }) => file.file_id ? downloadFile(file.file_id, { signal }, 5 * MIB) : readWorkspaceFile(sessionId, file.path!, { signal }), retry: false, gcTime: 0 });
  if (!file.file_id && !file.path) return <p role="alert">文件没有可读取的内容。</p>;
  if (zip) return <ArchivePreview workspaceId={workspaceId} sessionId={sessionId} file={file} />;
  if (oversized) return <p role="alert">SVG 超过 5 MiB，请下载后查看。</p>;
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
      <p>此格式暂不支持在线预览，请下载后查看。</p>
    );
  }
  if (preview.isPending) return <p role="status">正在读取文件内容…</p>;
  if (preview.isError) return <div role="alert">{errorText(preview.error)} <Button size="xs" variant="ghost" onClick={() => void preview.refetch()}>重试</Button></div>;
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
