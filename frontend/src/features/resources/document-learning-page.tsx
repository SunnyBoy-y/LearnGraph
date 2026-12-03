import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createPortal } from "react-dom";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { createUuid } from "@/lib/uuid";
import { useLatestCallback } from "@/hooks/use-latest-callback";
import { adaptivePollInterval } from "@/lib/network-quality";
import {
  ArrowLeft,
  BookOpenText,
  FileQuestion,
  LoaderCircle,
  PanelLeft,
  PanelRight,
  Check,
  Copy,
  Paperclip,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { toast } from '@/lib/notifications';

import {
  cancelDocumentJob,
  createDocumentJob,
  getDocumentJob,
  listDocumentJobEvents,
  listDocumentRevisions,
  listFileChunks,
  listFiles,
  listAudioTranscriptions,
  retryDocumentJob,
  transcribeAudioFile,
} from "@/api/files";
import { listProviders } from "@/api/providers";
import { authStore } from "@/api/auth-store";
import type { PdfOutlineEntry, PdfPageRect } from "@/components/resources/document-previewers";
import { getMaterialReadingSummary, linkNodeResource, updateMaterialReadingState } from "@/api/node-resources";
import { getGraph, listGraphs } from "@/api/graphs";
import { ApiError } from "@/api/client";
import { createSession } from "@/api/sessions";
import { createConceptBranch, listDocumentConceptBranches } from "@/api/sessions";
import { workspaceQueryKey } from "@/lib/query-keys";
import { cacheCreatedSession } from "@/lib/session-queries";
import type { Session } from "@/types/sessions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DocumentChatPanel,
  type PendingDocumentSelection,
} from "@/features/resources/document-chat-panel";
import {
  FilePreviewContent,
} from "@/components/resources/file-preview-content";
import { DocumentImageViewer } from "@/components/resources/document-image-viewer";
import { requiresLearningIndex, resolveFilePreviewKind } from "@/lib/file-preview";
import {
  fileQuestionSuggestions,
  fileViewerLabel,
  resolveFileCapabilities,
} from "@/lib/file-capabilities";
import {
  isRealtimeTranscriptionModel,
  providerCapabilityString,
} from "@/lib/model-choices";
import { ConceptBranchWorkspace } from "@/features/resources/concept-branch-workspace";
import { workspaceContextBridge } from "@/features/chat/workspace-context-bridge";
import { FileSessionPicker } from "./file-session-picker";
import { cn } from "@/lib/utils";
import { useEscapeKey } from "@/lib/list-selection";
import type {
  DocumentJobEvent,
  DocumentJobStatus,
  DocumentQueryHit,
  FileTextChunk,
} from "@/types/files";
import "./document-learning.css";


async function sha256(value: string) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}


function pageForChunk(chunk?: FileTextChunk) {
  const page = chunk?.locator_json.page;
  return typeof page === "number" ? page : undefined;
}


function normalizedSelection(value: string) {
  return value.replace(/\s+/g, " ").trim();
}


function chunkOutlineLabel(chunk: FileTextChunk) {
  const section = chunk.section_path.at(-1)?.trim();
  if (section) return section;
  const content = normalizedSelection(chunk.content);
  return content || chunk.locator;
}


function overlapLength(haystack: string, needle: string) {
  if (!needle) return 0;
  if (haystack.includes(needle)) return needle.length;
  // Longest common substring length (dynamic programming).  Used only as a
  // fallback for cross-chunk selections, so the O(n*m) cost is acceptable on
  // the selection text against a single chunk's content.
  const n = haystack.length;
  const m = needle.length;
  let best = 0;
  let prev = new Array(m + 1).fill(0);
  for (let i = 1; i <= n; i += 1) {
    const curr = new Array(m + 1).fill(0);
    for (let j = 1; j <= m; j += 1) {
      if (haystack[i - 1] === needle[j - 1]) {
        curr[j] = prev[j - 1] + 1;
        if (curr[j] > best) best = curr[j];
      }
    }
    prev = curr;
  }
  return best;
}

function chunkForSelection(
  text: string,
  chunks: FileTextChunk[],
  page?: number,
) {
  const normalized = normalizedSelection(text);
  const candidates = page
    ? chunks.filter((chunk) => pageForChunk(chunk) === page)
    : chunks;
  if (page) {
    const matches = candidates.filter((chunk) => normalizedSelection(chunk.content).includes(normalized));
    return matches.length === 1 ? matches[0] : undefined;
  }
  const exact =
    candidates.find((chunk) => chunk.content.includes(text)) ??
    candidates.find((chunk) => normalizedSelection(chunk.content).includes(normalized)) ??
    chunks.find((chunk) => chunk.content.includes(text)) ??
    chunks.find((chunk) => normalizedSelection(chunk.content).includes(normalized));
  if (exact) return exact;
  // Cross-chunk / duplicate-text fallback: pick the chunk with the longest
  // overlap with the selection so we anchor on the best single match.  Returns
  // undefined when there is no overlap at all — the caller then degrades to
  // whole-file context with the selection attached as an unverified hint.
  const pool = candidates.length ? candidates : chunks;
  let bestChunk: FileTextChunk | undefined;
  let bestScore = 0;
  for (const chunk of pool) {
    const score = overlapLength(normalizedSelection(chunk.content), normalized);
    if (score > bestScore) {
      bestScore = score;
      bestChunk = chunk;
    }
  }
  return bestScore > 0 ? bestChunk : undefined;
}


const terminalDocumentJobStatuses = new Set<DocumentJobStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
const retryableDocumentJobStatuses = new Set<DocumentJobStatus>([
  "failed",
  "cancelled",
  "interrupted",
]);


function isDocumentJobTerminal(status?: DocumentJobStatus) {
  return status !== undefined && terminalDocumentJobStatuses.has(status);
}


function documentJobStatusLabel(status: DocumentJobStatus) {
  switch (status) {
    case "queued":
      return "等待执行";
    case "running":
      return "处理中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
    case "interrupted":
      return "已中断";
  }
}


function documentJobEventSummary(event: DocumentJobEvent) {
  const stage = typeof event.payload.stage === "string" ? event.payload.stage : undefined;
  const progress = typeof event.payload.progress === "number" ? event.payload.progress : undefined;
  const errorCode = typeof event.payload.error_code === "string" ? event.payload.error_code : undefined;
  const fields = [stage, progress === undefined ? undefined : `${progress}%`, errorCode].filter(
    (value): value is string => Boolean(value),
  );
  return fields.length ? fields.join(" · ") : "已持久化";
}


function formatEventTime(value: string) {
  const time = new Date(value);
  return Number.isNaN(time.valueOf())
    ? value
    : time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}


function formatFileSize(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}


function ChunkText({
  chunks,
  activeChunkId,
  onSelect,
}: {
  chunks: FileTextChunk[];
  activeChunkId?: string;
  onSelect: (chunk: FileTextChunk, text: string) => void;
}) {
  function capture(chunk: FileTextChunk, event: ReactMouseEvent<HTMLElement>) {
    const selection = window.getSelection()?.toString().trim() ?? "";
    if (selection && event.currentTarget.contains(window.getSelection()?.anchorNode ?? null)) {
      onSelect(chunk, selection);
    }
  }
  return (
    <div className="mx-auto max-w-3xl px-8 py-10 sm:px-12">
      {chunks.map((chunk) => (
        <article
          className={cn(
            "scroll-mt-24 border-l-2 border-transparent py-3 pl-5 text-[15px] leading-8 transition-colors",
            activeChunkId === chunk.id && "border-primary bg-primary/5",
          )}
          data-chunk-id={chunk.id}
          data-locator={chunk.locator}
          id={`chunk-${chunk.id}`}
          key={chunk.id}
          onMouseUp={(event) => capture(chunk, event)}
        >
          <div className="whitespace-pre-wrap">{chunk.content}</div>
        </article>
      ))}
    </div>
  );
}


export function DocumentLearningPage() {
  const { fileId, workspaceId } = useParams();
  return <DocumentLearningWorkspace key={JSON.stringify([workspaceId, fileId])} />;
}

interface ReaderSelection {
  text: string;
  locator: Record<string, unknown>;
  knownChunk?: FileTextChunk;
}

interface ReaderMark {
  id: string;
  page: number;
  kind: "highlight" | "note" | "bookmark";
  text: string;
  note?: string;
  rects: PdfPageRect[];
}

function ReaderGraphDialog({ fileId, workspaceId, mark, onClose }: {
  fileId: string;
  workspaceId: string;
  mark: ReaderMark;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [graphId, setGraphId] = useState("");
  const [nodeId, setNodeId] = useState("");
  const graphs = useQuery({ queryKey: workspaceQueryKey(workspaceId, "graphs"), queryFn: listGraphs });
  const graph = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graph", graphId),
    queryFn: () => getGraph(graphId),
    enabled: Boolean(graphId),
  });
  const link = useMutation({
    mutationFn: () => linkNodeResource(graphId, nodeId, {
      resource_kind: "file",
      file_id: fileId,
      locator: "page:" + mark.page,
      page_start: mark.page,
      page_end: mark.page,
      fragment_label: Array.from(mark.text || mark.note || "论文批注").slice(0, 240).join(""),
      reason: Array.from(mark.note ?? "").slice(0, 500).join(""),
      source: "user",
      status: "confirmed",
    }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["graph-node-resources", graphId, nodeId] });
      await client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "material-reading-summary", fileId) });
      toast.success("已关联学习图谱");
      onClose();
    },
  });
  const error = graphs.error ?? graph.error ?? link.error;
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !link.isPending) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>关联到学习图谱</DialogTitle>
          <DialogDescription>第 {mark.page} 页 · {mark.note}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-3" onSubmit={(event) => {
          event.preventDefault();
          if (graphId && nodeId && !link.isPending) link.mutate();
        }}>
          <label className="grid gap-1 text-sm">学习图谱
            <select className="rounded border bg-background p-2" value={graphId} disabled={link.isPending} onChange={(event) => {
              setGraphId(event.target.value);
              setNodeId("");
              link.reset();
            }}>
              <option value="">{graphs.isPending ? "正在加载图谱…" : "选择学习图谱"}</option>
              {graphs.data?.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-sm">图谱节点
            <select className="rounded border bg-background p-2" value={nodeId} disabled={!graph.data || link.isPending} onChange={(event) => setNodeId(event.target.value)}>
              <option value="">{graphId && graph.isFetching ? "正在加载节点…" : "选择图谱节点"}</option>
              {graph.data?.nodes.map((node) => <option key={node.id} value={node.id}>{node.label}</option>)}
            </select>
          </label>
          {error ? <p role="alert" className="text-sm text-destructive">{error.message}</p> : null}
          <DialogFooter>
            <Button type="submit" disabled={!nodeId || link.isPending}>{link.isPending ? "正在关联…" : "确认关联"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DocumentLearningWorkspace() {
  const { fileId = "", workspaceId = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const activeChunkId = searchParams.get("chunk") ?? undefined;
  const citationLocator = searchParams.get("locator") ?? "";
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false);
  const jobId = searchParams.get("job") ?? "";
  const chatSessionId = searchParams.get("chat") ?? "";
  // 阅读选区只是临时状态；只有用户明确点击“询问 AI”后才会成为对话引用。
  const [selected, setSelected] = useState<ReaderSelection | null>(null);
  const [attachedSelections, setAttached] = useState<PendingDocumentSelection[]>([]);
  const [translationDraft, setTranslationDraft] = useState<{ id: string; text: string }>();
  const [branchSelection, setBranchSelection] = useState<PendingDocumentSelection | null>(null);
  const [selectionCopied, setSelectionCopied] = useState(false);
  const [pageNumber, setPageNumber] = useState(1);
  const account = authStore.getSession()?.userId ?? "local";
  const marksKey = "lg:pdf-marks:" + JSON.stringify([account, workspaceId, fileId]);
  const [marks, setMarks] = useState<ReaderMark[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(marksKey) ?? "[]");
      return Array.isArray(saved) ? saved : [];
    } catch {
      return [];
    }
  });
  const [jumpTo, setJumpTo] = useState<{ rect?: PdfPageRect }>();
  const [noteDraft, setNoteDraft] = useState<{ mark: ReaderMark; text: string }>();
  const [graphMark, setGraphMark] = useState<ReaderMark>();
  const highlightsByPage = useMemo(() => {
    const byPage: Record<number, PdfPageRect[]> = {};
    for (const mark of marks) (byPage[mark.page] ??= []).push(...mark.rects);
    return byPage;
  }, [marks]);
  const [pdfPageCount, setPdfPageCount] = useState(0);
  const [readingReady, setReadingReady] = useState(false);
  const pageChosen = useRef(false);
  const [visitedPages, setVisitedPages] = useState<string[]>([]);
  const [jobEventsExpanded, setJobEventsExpanded] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outlineSearch, setOutlineSearch] = useState("");
  const [pdfOutline, setPdfOutline] = useState<PdfOutlineEntry[]>([]);
  const [thumbnailsOpen, setThumbnailsOpen] = useState(false);
  const [thumbnailHost, setThumbnailHost] = useState<HTMLDivElement | null>(null);
  const initialPanel = searchParams.get("panel");
  const [desktopToolsOpen, setDesktopToolsOpen] = useState(initialPanel === "chat");
  const [mobilePane, setMobilePane] = useState<"outline" | "reader" | "chat">(initialPanel === "chat" ? "chat" : "reader");
  const [selectionMenu, setSelectionMenu] = useState<DOMRect | null>(null);
  const selectionToolbar = useRef<HTMLDivElement>(null);
  const previewSource = searchParams.get("fromPreview");
  const workspacePrefix = `/w/${encodeURIComponent(workspaceId)}/`;
  const returnToPreview = previewSource?.startsWith(workspacePrefix) && !previewSource.includes("\\") ? previewSource : null;
  const returnToLibrary = () => {
    if (returnToPreview) navigate(returnToPreview, { replace: true, preventScrollReset: true });
    else navigate({ pathname: `${workspacePrefix}sources`, search: searchParams.get("fromLibrary") ?? "" }, { replace: searchParams.has("fromLibrary"), preventScrollReset: true });
  };
  useEscapeKey((Boolean(returnToPreview) || searchParams.has("fromLibrary")) && !selectionMenu, () => {
    if (document.fullscreenElement) return;
    if (desktopToolsOpen || mobilePane === "chat") {
      setDesktopToolsOpen(false);
      setMobilePane("reader");
    } else returnToLibrary();
  });
  useLayoutEffect(() => {
    const menu = selectionToolbar.current;
    if (!selectionMenu || !menu) return;
    const padding = 8;
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const right = left + (viewport?.width ?? window.innerWidth);
    const bottom = top + (viewport?.height ?? window.innerHeight);
    const above = selectionMenu.top - menu.offsetHeight - padding;
    const x = selectionMenu.left + (selectionMenu.width - menu.offsetWidth) / 2;
    const y = above >= top + padding ? above : selectionMenu.bottom + padding;
    menu.style.left = `${Math.max(left + padding, Math.min(x, right - menu.offsetWidth - padding))}px`;
    menu.style.top = `${Math.max(top + padding, Math.min(y, bottom - menu.offsetHeight - padding))}px`;
    const close = () => setSelectionMenu(null);
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    const onPointerDown = (event: PointerEvent) => {
      if (!menu.contains(event.target as Node)) close();
    };
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown, true);
    viewport?.addEventListener("resize", close);
    return () => {
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown, true);
      viewport?.removeEventListener("resize", close);
    };
  }, [selectionMenu]);
  const [embeddedImages, setEmbeddedImages] = useState<Array<{ id: string; blob: Blob; filename: string; locator: Record<string, unknown> }>>([]);
  const [dismissedBranches, setDismissedBranches] = useState<string[]>([]);
  const conceptBranchesKey = workspaceQueryKey(workspaceId, "sessions", "document-concept-branches", fileId);
  const savedBranches = useQuery({
    queryKey: conceptBranchesKey,
    queryFn: ({ signal }) => listDocumentConceptBranches(fileId, { signal }),
    enabled: Boolean(fileId),
  });
  const conceptBranches = (savedBranches.data ?? [])
    .map((branch) => branch.id)
    .filter((id) => !dismissedBranches.includes(id));

  function setActiveJobId(nextJobId: string) {
    const next = new URLSearchParams(searchParams);
    if (nextJobId) {
      next.set("job", nextJobId);
    } else {
      next.delete("job");
    }
    setSearchParams(next);
  }

  function setChatSessionId(nextSessionId: string) {
    const next = new URLSearchParams(searchParams);
    if (nextSessionId) {
      next.set("chat", nextSessionId);
    } else {
      next.delete("chat");
    }
    setSearchParams(next, { replace: true });
  }

  const files = useQuery({ queryKey: workspaceQueryKey(workspaceId, "files"), queryFn: () => listFiles() });
  const file = files.data?.find((item) => item.id === fileId);
  const isPdf = Boolean(file && resolveFilePreviewKind(file.original_name, file.mime_type) === "pdf");
  const readingState = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "material-reading-summary", fileId),
    queryFn: () => getMaterialReadingSummary("file", fileId),
    enabled: isPdf,
    retry: false,
  });
  useEffect(() => {
    if (readingReady || (!readingState.isSuccess && !readingState.isError)) return;
    const state = readingState.data?.state;
    const savedPage = state?.last_location.page;
    if (!pageChosen.current && !activeChunkId && !citationLocator && typeof savedPage === "number" && Number.isSafeInteger(savedPage) && savedPage > 0) {
      setPageNumber(savedPage);
    }
    setVisitedPages(state?.visited_locations ?? []);
    setReadingReady(true);
  }, [readingReady, readingState.isSuccess, readingState.isError, readingState.data, activeChunkId, citationLocator]);
  const changeReaderPage = useLatestCallback((page: number) => {
    pageChosen.current = true;
    setPageNumber(page);
    setSelectionMenu(null);
    setJumpTo(undefined);
  });
  const chooseReaderPage = useLatestCallback((page: number) => {
    changeReaderPage(page);
    setMobilePane("reader");
  });
  useEffect(() => {
    if (!fileId) return;
    const pending = workspaceContextBridge.consumePendingNavigation(fileId);
    const applyNavigation = (request: { page?: number; locator?: string }) => {
      const nextPage = request.page;
      if (typeof nextPage === "number" && Number.isSafeInteger(nextPage) && nextPage > 0) {
        chooseReaderPage(nextPage);
        setJumpTo(undefined);
      }
      setDesktopToolsOpen(false);
      setMobilePane("reader");
    };
    if (pending) applyNavigation(pending);
    return workspaceContextBridge.subscribeNavigateResource((request) => {
      if (request.fileId === fileId) applyNavigation(request);
    });
  }, [chooseReaderPage, fileId]);
  useEffect(() => {
    if (!isPdf || !readingReady || !pdfPageCount) return;
    if (pageNumber > pdfPageCount) {
      setPageNumber(pdfPageCount);
      return;
    }
    const unit = "page:" + pageNumber;
    const timer = window.setTimeout(() => {
      setVisitedPages((current) => current.includes(unit) ? current : [...current, unit]);
      void updateMaterialReadingState("file", fileId, {
        last_location: { page: pageNumber, total_pages: pdfPageCount },
        visited_unit: unit,
        total_units: pdfPageCount,
      }).catch(() => undefined);
    }, 500);
    return () => window.clearTimeout(timer);
  }, [fileId, isPdf, pageNumber, pdfPageCount, readingReady]);
  const chunks = useQuery({
    queryKey: ["file-chunks", fileId],
    queryFn: () => listFileChunks(fileId),
    enabled: Boolean(fileId),
  });
  const revisions = useQuery({
    queryKey: ["document-revisions", fileId],
    queryFn: () => listDocumentRevisions(fileId),
    enabled: Boolean(fileId),
  });
  const providers = useQuery({ queryKey: ["providers"], queryFn: listProviders });
  const [previewError, setPreviewError] = useState<Error | null>(null);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  useEffect(() => { setPreviewError(null); setPreviewAttempt(0); }, [fileId]);
  const job = useQuery({
    queryKey: ["document-job", jobId],
    queryFn: () => getDocumentJob(jobId),
    enabled: Boolean(jobId),
    refetchInterval: (state) =>
      adaptivePollInterval(
        isDocumentJobTerminal(state.state.data?.status)
          ? false
          : 800,
      ),
  });
  const jobEvents = useQuery({
    queryKey: ["document-job-events", jobId],
    queryFn: () => listDocumentJobEvents(jobId),
    enabled: Boolean(jobId && job.data?.file_id === fileId),
    refetchInterval: () => adaptivePollInterval(isDocumentJobTerminal(job.data?.status) ? false : 800),
  });
  const transcriptions = useQuery({
    queryKey: ["audio-transcriptions", fileId],
    queryFn: () => listAudioTranscriptions(fileId),
    enabled: Boolean(fileId && (file?.mime_type.startsWith("audio/") || /\.(mp3|m4a|wav|webm|ogg|flac|aac)$/iu.test(file?.original_name ?? ""))),
    refetchInterval: (query) =>
      adaptivePollInterval(query.state.data?.[0]?.status === "running" ? 1_000 : false),
  });
  const transcriptionProviders = (providers.data ?? []).filter((provider) =>
    provider.enabled &&
    provider.remote_capability &&
    provider.provider_type === "openai_compatible_transcription",
  );
  const storedTranscriptionProvider = transcriptionProviders.find((provider) => {
    const modelId = providerCapabilityString(
      provider,
      "default_transcription_model_id",
    );
    return Boolean(modelId && !isRealtimeTranscriptionModel(modelId));
  });
  const realtimeOnlyTranscription =
    transcriptionProviders.length > 0 && !storedTranscriptionProvider;

  useEffect(() => {
    if (!jobId || job.data?.status === undefined) return;
    setJobEventsExpanded(false);
  }, [job.data?.status, jobId]);

  useEffect(() => {
    if (job.data?.status !== "completed" || job.data.file_id !== fileId) return;
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") });
    void queryClient.invalidateQueries({ queryKey: ["file-chunks", fileId] });
    void queryClient.invalidateQueries({ queryKey: ["document-revisions", fileId] });
    void queryClient.invalidateQueries({ queryKey: ["document-job-events", jobId] });
    // Re-indexing invalidates the stored chunk_id anchor; clear the selection
    // so a stale chunk_id is never sent (the user must re-select for the new
    // revision, which now degrades gracefully instead of erroring).
    setSelected(null);
    setAttached([]);
    setBranchSelection(null);
    setSelectionMenu(null);
  }, [workspaceId, fileId, job.data?.file_id, job.data?.status, jobId, queryClient]);

  const activeChunk = chunks.data?.find((item) => item.id === activeChunkId);
  useEffect(() => {
    const page = pageForChunk(activeChunk) ?? Number(citationLocator.match(/(?:第\s*(\d+)\s*页|\b(?:p(?:age)?)[.=: ]*\s*(\d+))/i)?.slice(1).find(Boolean));
    if (Number.isSafeInteger(page) && page > 0) setPageNumber(page);
    if (activeChunkId) {
      requestAnimationFrame(() =>
        document.getElementById(`chunk-${activeChunkId}`)?.scrollIntoView({ block: "center" }),
      );
    }
  }, [activeChunk, activeChunkId, citationLocator]);

  function resolveSelection() {
    if (!selected || !file) return null;
    if (Array.from(selected.text).length > 50_000) {
      toast.error("选区超过 50,000 字符，请缩小范围后再询问。");
      return null;
    }
    const page = typeof selected.locator.page === "number" ? selected.locator.page : undefined;
    const chunk = selected.knownChunk ?? chunkForSelection(selected.text, chunks.data ?? [], page);
    const revisionId = chunk?.document_revision_id ?? revisions.data?.[0]?.id;
    if (!revisionId) {
      toast.error("该选区还未关联到已索引的原文，请先建立索引。");
      return null;
    }
    const evidence: PendingDocumentSelection = {
      file_id: file.id,
      document_revision_id: revisionId,
      chunk_id: chunk?.id ?? null,
      locator: { ...chunk?.locator_json, ...selected.locator },
      locator_label: chunk?.locator ?? (page ? "第 " + page + " 页" : ""),
      selected_text: selected.text,
    };
    return { evidence, chunk };
  }

  const selectDocumentText = useLatestCallback((
    text: string,
    locatorHint?: Record<string, unknown>,
    firstLineRect?: DOMRect,
    knownChunk?: FileTextChunk,
  ) => {
    if (!text.trim()) return;
    setSelected({ text, locator: locatorHint ?? {}, knownChunk });
    setSelectionCopied(false);
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
    setSelectionMenu(firstLineRect ?? range?.getBoundingClientRect?.() ?? null);
  });

  const addEmbeddedImage = useLatestCallback(
    (image: { blob: Blob; filename: string; locator: Record<string, unknown> }) =>
      setEmbeddedImages((current) => [...current, { id: createUuid(), ...image }]),
  );

  function attachSelectionToChat(translate = false) {
    const resolved = resolveSelection();
    if (!resolved) return;
    const evidence = resolved.evidence;
    if (translate) {
      setTranslationDraft({ id: createUuid(), text: "请将所引用的论文原文翻译为中文，保留专业术语和原意。" });
    }
    setAttached((current) => current.some((item) => item.locator.page === evidence.locator.page && item.chunk_id === evidence.chunk_id && item.selected_text === evidence.selected_text)
      ? current : [...current, evidence]);
    setSelectionMenu(null);
    setMobilePane("chat");
    setDesktopToolsOpen(true);
  }

  async function copySelection() {
    if (!selected) return;
    try {
      await navigator.clipboard.writeText(selected.text);
      setSelectionCopied(true);
    } catch {
      toast.error("复制失败，请使用 Ctrl+C 复制选中文字");
    }
  }

  function saveMarks(next: ReaderMark[]) {
    try {
      localStorage.setItem(marksKey, JSON.stringify(next));
      setMarks(next);
      return true;
    } catch {
      toast.error("无法保存阅读标记");
      return false;
    }
  }

  function markSelection(kind: ReaderMark["kind"]) {
    const page = selected?.locator.page;
    if (typeof page !== "number" || !selected) return;
    const rects = selected.locator.bounding_rects;
    const mark: ReaderMark = {
      id: createUuid(), page, kind, text: selected.text,
      rects: Array.isArray(rects) && kind !== "bookmark" ? rects : [],
    };
    if (kind === "note") {
      setNoteDraft({ mark, text: "" });
      setSelectionMenu(null);
    } else if (saveMarks([...marks, mark])) {
      setSelectionMenu(null);
    }
  }

  function goToMark(mark: ReaderMark) {
    changeReaderPage(mark.page);
    setMobilePane("reader");
    setJumpTo({ rect: mark.rects[0] });
  }

  async function openConceptBranch() {
    const resolved = resolveSelection();
    if (!resolved || !file) return;
    const { evidence: pendingSelection, chunk } = resolved;
    let parentSessionId = chatSessionId;
    if (!parentSessionId) {
      const created = await createSession({
        title: `阅读 ${file.original_name}`,
        memory_enabled: false,
      });
      parentSessionId = created.id;
      setChatSessionId(created.id);
    }
    const branch = await createConceptBranch(parentSessionId, {
      title: pendingSelection.selected_text.slice(0, 80),
      document_selection: {
        file_id: pendingSelection.file_id,
        document_revision_id: pendingSelection.document_revision_id,
        chunk_id: pendingSelection.chunk_id,
        locator: pendingSelection.locator,
        selected_text: pendingSelection.selected_text,
        selected_text_hash: await sha256(pendingSelection.selected_text),
      },
      selected_sentence: pendingSelection.selected_text,
      surrounding_text: chunk?.content.slice(0, 8_000) ?? "",
      source_title: file.original_name,
    });
    await queryClient.cancelQueries({ queryKey: conceptBranchesKey, exact: true });
    cacheCreatedSession(queryClient, workspaceId, branch);
    queryClient.setQueryData<Session[]>(conceptBranchesKey, (current) => [
      ...(current ?? []).filter((item) => item.id !== branch.id), branch,
    ]);
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "sessions") });
    setSelectionMenu(null);
    setBranchSelection(pendingSelection);
  }

  const transcription = useMutation({
    mutationFn: () => {
      if (!storedTranscriptionProvider) {
        throw new Error(
          realtimeOnlyTranscription
            ? "当前 ASR 模型仅支持实时听写。文件转写需在 Provider 管理中选择非 realtime 模型。"
            : "没有可用的文件转写 ASR Provider，请先在 Provider 管理中配置。",
        );
      }
      return transcribeAudioFile(fileId, {
        provider_id: storedTranscriptionProvider.id,
        model_id: providerCapabilityString(
          storedTranscriptionProvider,
          "default_transcription_model_id",
        ),
      });
    },
    onSuccess: () => {
      toast.success("音频转写已完成");
    },
    onError: (error) => {
      if (
        error instanceof ApiError &&
        error.code === "stored_transcription_model_required"
      ) {
        toast.error("当前 ASR 模型仅支持实时听写", {
          description: "请在 Provider 管理中选择支持文件转写的非 realtime 模型。",
        });
        return;
      }
      toast.error(error.message);
    },
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: ["audio-transcriptions", fileId],
      }),
  });

  const startJob = useMutation({
    mutationFn: () => createDocumentJob(fileId, `document-${createUuid()}`),
    onSuccess: (created) => {
      setActiveJobId(created.id);
      queryClient.setQueryData(["document-job", created.id], created);
      toast.success("文档处理任务已创建");
    },
    onError: (error) => toast.error(error.message),
  });
  const retryJob = useMutation({
    mutationFn: () => retryDocumentJob(jobId),
    onSuccess: (retried) => {
      setActiveJobId(retried.id);
      queryClient.setQueryData(["document-job", retried.id], retried);
      void queryClient.invalidateQueries({ queryKey: ["document-job-events", retried.id] });
      toast.success("已从失败阶段重新排队");
    },
    onError: (error) => toast.error(error.message),
  });
  const cancelJob = useMutation({
    mutationFn: () => cancelDocumentJob(jobId),
    onSuccess: (cancelled) => {
      setActiveJobId(cancelled.id);
      queryClient.setQueryData(["document-job", cancelled.id], cancelled);
      void queryClient.invalidateQueries({ queryKey: ["document-job-events", cancelled.id] });
      if (cancelled.status === "cancelled") {
        toast.success("文档处理任务已取消");
      } else {
        toast.message(`任务当前状态为${documentJobStatusLabel(cancelled.status)}`);
      }
    },
    onError: (error) => toast.error(error.message),
  });

  function focusHit(hit: DocumentQueryHit) {
    const next = new URLSearchParams(searchParams);
    next.set("chunk", hit.chunk_id);
    setSearchParams(next);
    const page = hit.locator_json.page;
    if (typeof page === "number") changeReaderPage(page);
  }

  if (files.isPending || chunks.isPending) {
    return <div className="grid min-h-[70svh] place-items-center"><LoaderCircle className="size-5 animate-spin" /></div>;
  }
  if (!file) {
    return <div className="grid min-h-[70svh] place-items-center text-sm text-muted-foreground">文档不存在或无权访问。</div>;
  }

  const capabilities = resolveFileCapabilities(
    file.original_name,
    file.mime_type,
    file.parse_capability,
  );
  const previewKind = capabilities.previewKind;
  const isAudio = previewKind === "audio";
  const indexRequired = requiresLearningIndex(
    file.original_name,
    file.mime_type,
    file.parse_capability,
  );
  const hasOriginalPreview = capabilities.preview;
  const fileSizeLabel = formatFileSize(file.size_bytes);
  const surfaceLabel =
    capabilities.surface === "image"
      ? "图片"
      : capabilities.surface === "data"
        ? "表格"
        : capabilities.surface === "media"
          ? "音视频"
          : capabilities.surface === "other"
            ? "文件"
            : "文档";
  // 只有真正具备版本历史的文件才谈"版本"；图片等文件显示类型与体积。
  const headerMeta =
    capabilities.versionHistory && revisions.data?.[0]
      ? `版本 ${revisions.data[0].revision_no} · ${chunks.data?.length ?? 0} 个可定位内容块`
      : `${surfaceLabel} · ${fileSizeLabel}`;
  const documentJob = job.data;
  const jobBelongsToFile = !documentJob || documentJob.file_id === fileId;
  const jobIsActive = Boolean(
    documentJob && jobBelongsToFile && !isDocumentJobTerminal(documentJob.status),
  );
  const jobCanRetry = Boolean(
    documentJob &&
      jobBelongsToFile &&
      retryableDocumentJobStatuses.has(documentJob.status),
  );
  const originalUnavailable = Boolean(previewError);
  const searchTerm = normalizedSelection(outlineSearch).toLocaleLowerCase();
  const outlineChunks = (chunks.data ?? []).filter((chunk) => !searchTerm ||
    normalizedSelection([chunk.locator, ...chunk.section_path, chunk.content].join(" ")).toLocaleLowerCase().includes(searchTerm));

  return (
    <div
      className="document-learning-page min-h-[calc(100svh-3.5rem)] bg-background lg:min-h-svh"
      data-surface={capabilities.surface}
    >
      <header className="sticky top-14 z-20 flex flex-wrap items-center gap-3 border-b bg-background/95 px-4 py-3 backdrop-blur lg:top-0">
        <Button aria-label={returnToPreview ? "返回来源" : "返回资料库"} onClick={returnToLibrary} size="icon-sm" variant="ghost">
          <ArrowLeft />
        </Button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-semibold">{file.original_name}</h1>
          <p className="text-[11px] text-muted-foreground">{headerMeta}</p>
        </div>
        <Button aria-label="添加到会话" title="添加到会话" onClick={() => setSessionPickerOpen(true)} size="icon-sm" variant="ghost"><Paperclip className="size-4" /></Button>
        {capabilities.outline ? (
          <Button
            aria-pressed={outlineOpen}
            className="doc-outline-toggle"
            onClick={() => setOutlineOpen((current) => !current)}
            size="sm"
            variant="ghost"
          >
            <PanelLeft className="size-3.5" />
            {outlineOpen ? "隐藏目录" : "显示目录"}
          </Button>
        ) : null}
        <Button aria-pressed={desktopToolsOpen} className="doc-tools-toggle" onClick={() => {
          const open = !desktopToolsOpen;
          setDesktopToolsOpen(open);
          setMobilePane(open ? "chat" : "reader");
        }} size="sm" variant={desktopToolsOpen ? "secondary" : "default"}>
          <Sparkles className="size-3.5" />{desktopToolsOpen ? "收起对话" : "提问"}
        </Button>
        {(savedBranches.data?.length ?? 0) > conceptBranches.length ? (
          <Button onClick={() => setDismissedBranches((current) => current.filter((id) => !savedBranches.data?.some((branch) => branch.id === id)))} size="sm" variant="ghost">
            重新打开概念分支
          </Button>
        ) : null}
        {savedBranches.isError ? (
          <Button onClick={() => void savedBranches.refetch()} size="sm" variant="ghost">
            重试加载概念分支
          </Button>
        ) : null}
        {file.parse_status !== "indexed" && !jobId && indexRequired ? (
          <Button disabled={startJob.isPending} onClick={() => startJob.mutate()} size="sm">
            {startJob.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
            建立索引
          </Button>
        ) : null}
      </header>

      {jobId && (!documentJob || jobIsActive) ? (
        <div className="border-b bg-muted/20 px-5 py-2">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-2 text-xs">
            <span className="flex-1 font-medium">文档索引</span>
            {documentJob ? <Badge variant="outline">{documentJobStatusLabel(documentJob.status)}</Badge> : null}
            <Button
              aria-label="刷新文档处理任务状态和事件"
              disabled={job.isFetching || jobEvents.isFetching}
              onClick={() => {
                void job.refetch();
                void jobEvents.refetch();
              }}
              size="icon-xs"
              variant="ghost"
            >
              <RefreshCw className={job.isFetching || jobEvents.isFetching ? "size-3 animate-spin" : "size-3"} />
            </Button>
            {jobIsActive ? (
              <Button
                disabled={cancelJob.isPending}
                onClick={() => cancelJob.mutate()}
                size="xs"
                variant="outline"
              >
                {cancelJob.isPending ? <LoaderCircle className="size-3 animate-spin" /> : null}
                取消任务
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {job.isError ? (
        <div className="border-b border-destructive/20 bg-destructive/5 px-5 py-3" role="alert">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-3 text-xs">
            <span className="font-semibold text-destructive">无法读取索引进度</span>
            <span className="min-w-0 flex-1 text-muted-foreground">{job.error.message}</span>
            <Button disabled={job.isFetching} onClick={() => void job.refetch()} size="sm" variant="outline">重新读取</Button>
            <Button onClick={() => setActiveJobId("")} size="sm" variant="ghost">清除任务引用</Button>
          </div>
        </div>
      ) : null}

      {documentJob && !jobBelongsToFile ? (
        <div className="border-b border-destructive/20 bg-destructive/5 px-5 py-3" role="alert">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-3 text-xs">
            <span className="font-semibold text-destructive">任务不属于当前文件</span>
            <span className="min-w-0 flex-1 text-muted-foreground">
              已阻止读取事件、取消和重试；请清除 URL 中的任务引用。
            </span>
            <Button onClick={() => setActiveJobId("")} size="sm" variant="outline">
              清除任务引用
            </Button>
          </div>
        </div>
      ) : null}

      {documentJob && jobIsActive ? (
        <div className="border-b bg-primary/5 px-5 py-2">
          <div className="mx-auto flex max-w-5xl items-center gap-3 text-xs">
            <span className="min-w-0 flex-1 truncate font-medium">正在建立索引</span>
            <span className="tabular-nums text-muted-foreground">{documentJob.progress}%</span>
          </div>
        </div>
      ) : null}
      {documentJob && jobCanRetry ? (
        <div className="border-b border-destructive/20 bg-destructive/5 px-5 py-3" role="alert">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-3 text-xs">
            <span className="font-semibold text-destructive">
              {documentJob.status === "cancelled" ? "索引已取消" : documentJob.status === "interrupted" ? "索引已中断" : "索引失败"}
            </span>
            <span className="min-w-0 flex-1 text-muted-foreground">
              {documentJob.error_code && documentJob.error_message
                ? `${documentJob.error_code} · ${documentJob.error_message}`
                : "可以重试建立索引。"}
            </span>
            <Button
              disabled={retryJob.isPending}
              onClick={() => retryJob.mutate()}
              size="sm"
              variant="outline"
            >
              {retryJob.isPending ? <LoaderCircle className="size-4 animate-spin" /> : null}
              重试
            </Button>
          </div>
        </div>
      ) : null}
      {jobId && jobBelongsToFile && (jobIsActive || jobCanRetry) ? (
        <details
          className="border-b bg-background px-5 py-2"
          onToggle={(event) => setJobEventsExpanded(event.currentTarget.open)}
          open={jobEventsExpanded}
        >
          <summary className="mx-auto flex max-w-5xl cursor-pointer list-none items-center gap-2 text-xs font-medium">
            技术详情
            {documentJob ? <Badge variant="outline">{documentJobStatusLabel(documentJob.status)}</Badge> : null}
            <span className="font-mono text-[10px] text-muted-foreground">{jobEvents.data?.length ?? 0}</span>
          </summary>
          <div className="mx-auto mt-2 max-w-5xl divide-y rounded-md border text-[11px]">
            {jobEvents.isPending ? (
              <div className="flex items-center gap-2 p-3 text-muted-foreground"><LoaderCircle className="size-3 animate-spin" />读取服务端事件…</div>
            ) : null}
            {jobEvents.isError ? (
              <div className="flex flex-wrap items-center gap-2 p-3 text-destructive" role="alert">
                <span className="min-w-0 flex-1">无法读取索引日志：{jobEvents.error.message}</span>
                <Button disabled={jobEvents.isFetching} onClick={() => void jobEvents.refetch()} size="xs" variant="outline">重新读取</Button>
              </div>
            ) : null}
            {jobEvents.data?.map((event) => (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3" key={event.id}>
                <span className="w-8 font-mono text-muted-foreground">#{event.sequence}</span>
                <span className="min-w-28 font-medium">{event.event_type}</span>
                <span className="min-w-0 flex-1 text-muted-foreground">{documentJobEventSummary(event)}</span>
                <time className="font-mono text-[10px] text-muted-foreground" dateTime={event.created_at}>{formatEventTime(event.created_at)}</time>
              </div>
            ))}
            {jobEvents.isSuccess && !jobEvents.data.length ? (
              <p className="p-3 text-muted-foreground">服务端尚未写入事件。</p>
            ) : null}
          </div>
        </details>
      ) : null}

      <div
        className="document-learning-workspace"
        data-outline-open={capabilities.outline && outlineOpen}
        data-surface={capabilities.surface}
        data-tools-open={desktopToolsOpen}
      >
        {/*
          窄屏时这里是一条普通文档流里的轻量导航；宽屏由容器查询隐藏，
          面板本身始终挂载，切换布局不会重建会话或丢掉草稿。
        */}
        <div aria-label="学习面板切换" className="document-pane-tabs" role="tablist">
          {capabilities.outline ? (
            <Button
              aria-selected={mobilePane === "outline"}
              onClick={() => setMobilePane("outline")}
              role="tab"
              size="sm"
              variant={mobilePane === "outline" ? "secondary" : "ghost"}
            >
              <PanelLeft className="size-3.5" />定位
            </Button>
          ) : null}
          <Button
            aria-selected={mobilePane === "reader"}
            onClick={() => setMobilePane("reader")}
            role="tab"
            size="sm"
            variant={mobilePane === "reader" ? "secondary" : "ghost"}
          >
            <BookOpenText className="size-3.5" />{fileViewerLabel(capabilities)}
          </Button>
          <Button
            aria-selected={mobilePane === "chat"}
            onClick={() => setMobilePane("chat")}
            role="tab"
            size="sm"
            variant={mobilePane === "chat" ? "secondary" : "ghost"}
          >
            <PanelRight className="size-3.5" />对话
          </Button>
        </div>

        <div className="document-learning-body">
          {capabilities.outline ? (
            <aside
              className="document-learning-outline"
              data-open={outlineOpen}
              data-pane-active={mobilePane === "outline"}
            >
              <div className="document-learning-outline__scroll">
                <div className="mb-3 flex items-center gap-2 text-xs font-semibold"><BookOpenText className="size-4" />文档定位</div>
                {isPdf && pdfPageCount > 0 ? (
                  <div className="mb-3 space-y-1 text-xs text-muted-foreground">
                    <div>第 {pageNumber} / {pdfPageCount} 页</div>
                    <progress aria-label="论文阅读进度" className="h-1.5 w-full accent-primary" max={pdfPageCount} value={Math.min(visitedPages.length, pdfPageCount)} />
                  </div>
                ) : null}
                {isPdf ? (
                  <section aria-label="阅读标记" className="mb-3 border-b pb-2">
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-semibold">阅读标记</span>
                      <Button size="xs" variant="ghost" onClick={() => saveMarks([...marks, { id: createUuid(), page: pageNumber, kind: "bookmark", text: "", rects: [] }])}>添加本页书签</Button>
                    </div>
                    {marks.map((mark) => (
                      <div key={mark.id} className="flex items-center gap-1">
                        <button type="button" className="min-w-0 flex-1 truncate rounded px-2 py-1 text-left text-xs hover:bg-muted" title={mark.note ?? mark.text} onClick={() => goToMark(mark)}>
                          第 {mark.page} 页 · {mark.note || mark.text || "书签"}
                        </button>
                        {mark.kind === "note" ? <>
                          <Button size="xs" variant="ghost" onClick={() => setNoteDraft({ mark, text: mark.note ?? "" })}>编辑</Button>
                          <Button size="xs" variant="ghost" aria-label="关联批注到学习图谱" onClick={() => setGraphMark(mark)}>关联</Button>
                        </> : null}
                        <Button size="xs" variant="ghost" aria-label={"删除第 " + mark.page + " 页标记"} onClick={() => saveMarks(marks.filter((item) => item.id !== mark.id))}>删除</Button>
                      </div>
                    ))}
                  </section>
                ) : null}
                {isPdf ? <>
                  <Button size="xs" variant="ghost" aria-expanded={thumbnailsOpen} onClick={() => setThumbnailsOpen((open) => !open)}>页面缩略图</Button>
                  {thumbnailsOpen ? <div ref={setThumbnailHost} /> : null}
                </> : null}
                {(chunks.data?.length ?? 0) > 0 ? (
                  <input type="search" aria-label="搜索索引原文" placeholder="搜索索引原文" className="mb-2 w-full rounded border bg-background px-2 py-1.5 text-xs" value={outlineSearch} onChange={(event) => setOutlineSearch(event.target.value)} />
                ) : null}
                {searchTerm && outlineChunks.length === 0 ? <p role="status" className="p-2 text-xs text-muted-foreground">没有匹配内容</p> : null}
                {!searchTerm && pdfOutline.length > 0 ? (
                  <nav aria-label="PDF 章节目录" className="mb-3 border-b pb-2">
                    {pdfOutline.map((entry, index) => (
                      <button type="button" key={index} title={entry.title} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-muted" onClick={() => {
                        changeReaderPage(entry.page);
                        setMobilePane("reader");
                        setJumpTo({ rect: entry.rect });
                      }}>
                        <span className="min-w-0 flex-1 truncate" style={{ paddingInlineStart: Math.min(entry.depth, 4) * 8 }}>{entry.title}</span>
                        <span className="tabular-nums text-muted-foreground">{entry.page}</span>
                      </button>
                    ))}
                  </nav>
                ) : null}
                <nav aria-label="文档内容定位" className="space-y-0.5">
                  {outlineChunks.map((chunk) => (
                    <button
                      className={cn(
                        "block w-full truncate rounded-md px-2 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                        activeChunkId === chunk.id && "bg-primary/10 text-primary",
                      )}
                      key={chunk.id}
                      onClick={() => focusHit({
                        rank: chunk.ordinal,
                        score: 0,
                        chunk_id: chunk.id,
                        file_id: chunk.file_id,
                        document_revision_id: chunk.document_revision_id,
                        filename: file.original_name,
                        locator: chunk.locator,
                        locator_json: chunk.locator_json,
                        section_path: chunk.section_path,
                        quote: chunk.content,
                        content_hash: chunk.content_hash,
                      })}
                      title={`${chunkOutlineLabel(chunk)} · ${chunk.locator}`}
                      type="button"
                    >
                      <span className="mr-2 font-mono text-[10px]">{String(chunk.ordinal).padStart(2, "0")}</span>
                      {chunkOutlineLabel(chunk)}
                    </button>
                  ))}
                </nav>
                {!chunks.data?.length && indexRequired ? (
                  <p className="mt-3 text-[11px] leading-5 text-muted-foreground">
                    原文件仍可预览；建立索引后这里会显示可验证定位。
                  </p>
                ) : null}
              </div>
            </aside>
          ) : null}

          <main className="document-learning-main" data-pane-active={mobilePane === "reader"}>
          {originalUnavailable ? (
            <div className="flex flex-wrap items-center gap-3 border-b border-destructive/20 bg-destructive/5 px-5 py-3 text-xs" role="alert">
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-destructive">原文件暂时无法加载</p>
                <p className="mt-0.5 truncate text-muted-foreground" title={previewError?.message}>
                  {chunks.data?.length ? "已切换到可定位的索引文本。" : previewError?.message}
                </p>
              </div>
              <Button onClick={() => { setPreviewError(null); setPreviewAttempt((value) => value + 1); }} size="sm" variant="outline">
                <RefreshCw className="size-3.5" />
                重试原文件
              </Button>
            </div>
          ) : null}
          {capabilities.imageTools && hasOriginalPreview ? (
            <DocumentImageViewer
              alt={file.original_name}
              className="document-learning-image"
              fileId={file.id}
              key={`${file.id}:${previewAttempt}`}
            />
          ) : hasOriginalPreview ? (
            <FilePreviewContent
              key={`${file.id}:${previewAttempt}`}
              fileId={file.id}
              fileSize={file.size_bytes}
              onPreviewError={setPreviewError}
              hideError
              audioDetails={isAudio ? (
              <section className="audio-transcript">
                <div className="audio-transcript__header">
                  <div><p>ASR 文稿</p><span>远程 Provider 结果会持久保存</span></div>
                  <Button
                    disabled={
                      transcription.isPending ||
                      transcriptions.data?.[0]?.status === "running" ||
                      !storedTranscriptionProvider
                    }
                    onClick={() => transcription.mutate()}
                    size="sm"
                    title={
                      realtimeOnlyTranscription
                        ? "当前模型仅支持实时听写；文件转写需选择非 realtime 模型"
                        : storedTranscriptionProvider
                          ? undefined
                          : "请先配置文件转写 ASR Provider"
                    }
                  >
                    {transcription.isPending || transcriptions.data?.[0]?.status === "running" ? (
                      <LoaderCircle className="size-4 animate-spin" />
                    ) : (
                      <Sparkles className="size-4" />
                    )}
                    {transcription.isPending || transcriptions.data?.[0]?.status === "running"
                      ? "正在转写"
                      : transcriptions.data?.[0]?.status === "completed"
                        ? "重新转写"
                        : transcriptions.data?.[0]?.status === "failed"
                          ? "重试转写"
                          : "开始转写"}
                  </Button>
                </div>
                {transcriptions.isPending ? (
                  <p className="audio-transcript__empty">正在读取转写记录…</p>
                ) : transcriptions.isError ? (
                  <div className="audio-transcript__error" role="alert">
                    <p>无法读取转写记录：{transcriptions.error.message}</p>
                    <Button
                      disabled={transcriptions.isFetching}
                      onClick={() => void transcriptions.refetch()}
                      size="xs"
                      variant="outline"
                    >
                      重新读取
                    </Button>
                  </div>
                ) : realtimeOnlyTranscription ? (
                  <p className="audio-transcript__error">
                    当前 ASR 模型仅支持实时听写。请在 Provider 管理中选择支持文件转写的非 realtime 模型。
                  </p>
                ) : !storedTranscriptionProvider ? (
                  <p className="audio-transcript__error">
                    尚未配置可用的文件转写 ASR Provider。
                  </p>
                ) : transcriptions.data?.[0]?.status === "completed" ? (
                  <div className="audio-transcript__text">{transcriptions.data[0].transcript}</div>
                ) : transcriptions.data?.[0]?.status === "failed" ? (
                  <p className="audio-transcript__error">
                    {transcriptions.data[0].error_code
                      ? `${transcriptions.data[0].error_code} · `
                      : ""}
                    {transcriptions.data[0].error_message ?? "音频转写失败"}
                  </p>
                ) : transcriptions.data?.[0]?.status === "running" ? (
                  <p className="audio-transcript__empty">服务端正在转写，结果完成后会自动刷新。</p>
                ) : (
                  <p className="audio-transcript__empty">尚无转写文稿。</p>
                )}
              </section>
              ) : undefined}
              filename={file.original_name}
              mimeType={file.mime_type}
              onEmbeddedImage={addEmbeddedImage}
              onPdfPageChange={chooseReaderPage}
              onPdfVisiblePageChange={isPdf ? changeReaderPage : undefined}
              onPdfPageCountChange={setPdfPageCount}
              onPdfOutline={setPdfOutline}
              pdfThumbnailHost={thumbnailHost}
              onTextSelection={selectDocumentText}
              pdfPage={pageNumber}
              pdfHighlightsByPage={highlightsByPage}
              pdfJumpTo={jumpTo}
            />
          ) : !hasOriginalPreview ? (
            <ChunkText
              activeChunkId={activeChunkId}
              chunks={chunks.data ?? []}
              onSelect={(chunk, text) => selectDocumentText(text, chunk.locator_json, undefined, chunk)}
            />
          ) : null}
          {originalUnavailable && hasOriginalPreview && chunks.data?.length ? (
            <ChunkText
              activeChunkId={activeChunkId}
              chunks={chunks.data}
              onSelect={(chunk, text) => selectDocumentText(text, chunk.locator_json, undefined, chunk)}
            />
          ) : null}
          {originalUnavailable && hasOriginalPreview && !chunks.data?.length ? (
            <div className="grid min-h-[28rem] place-items-center px-8 text-center text-sm text-muted-foreground">
              {indexRequired
                ? "原文件读取失败，且尚无可用的索引文本。请重试或重新建立索引。"
                : "原文件读取失败，请重试。"}
            </div>
          ) : null}
          {!chunks.data?.length && !hasOriginalPreview ? (
            <div className="grid min-h-[36rem] place-items-center p-8 text-center text-sm text-muted-foreground">
              <div>
                <FileQuestion className="mx-auto mb-3 size-7" />
                {indexRequired
                  ? "先建立索引，才能阅读可定位文本并进行文档问答。"
                  : "该文件暂不支持在学习页中预览。"}
              </div>
            </div>
          ) : null}
          </main>

          <aside
            aria-label="文档学习对话"
            className="document-learning-chat-dock"
            data-open={desktopToolsOpen}
            data-pane-active={mobilePane === "chat"}
          >
            <div className="document-learning-chat-dock__inner">
              <div className="document-learning-chat-dock__chat">
                <DocumentChatPanel
                  embeddedImages={embeddedImages}
                  file={file}
                  onRemoveEmbeddedImage={(id) => setEmbeddedImages((current) => current.filter((image) => image.id !== id))}
                  onClearSelection={() => setAttached([])}
                  onRemoveSelection={(selection) => setAttached((current) => current.filter((item) => item !== selection))}
                  onLocateSelection={(selection) => {
                    const page = selection.locator.page;
                    if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1) return;
                    const rects = selection.locator.bounding_rects;
                    changeReaderPage(page);
                    setMobilePane("reader");
                    setJumpTo({ rect: Array.isArray(rects) ? rects[0] : undefined });
                  }}
                  onSessionChange={setChatSessionId}
                  selection={attachedSelections[0] ?? null}
                  additionalSelections={attachedSelections.slice(1)}
                  questionSeed={translationDraft}
                  sessionId={chatSessionId}
                  suggestions={fileQuestionSuggestions(capabilities)}
                  workspaceId={workspaceId}
                />
              </div>
            </div>
          </aside>
        </div>
      </div>
      {selectionMenu && selected ? createPortal(
        <div
          aria-label="划词操作"
          role="toolbar"
          className="document-reader-selection-toolbar"
          onMouseDown={(event) => event.preventDefault()}
          ref={selectionToolbar}
        >
          <Button
            onClick={() => attachSelectionToChat()}
            size="sm"
            variant="ghost"
          >
            询问 AI
          </Button>
          <Button onClick={() => void openConceptBranch().catch((error: Error) => toast.error(error.message))} size="sm" variant="ghost">
            单独解释
          </Button>
          <Button onClick={() => void copySelection()} size="sm" variant="ghost">
            {selectionCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {selectionCopied ? "已复制" : "复制"}
          </Button>
          {isPdf && typeof selected.locator.page === "number" ? <>
            <Button size="sm" variant="ghost" onClick={() => attachSelectionToChat(true)}>翻译</Button>
            <Button size="sm" variant="ghost" onClick={() => markSelection("highlight")}>高亮</Button>
            <Button size="sm" variant="ghost" onClick={() => markSelection("note")}>批注</Button>
            <Button size="sm" variant="ghost" onClick={() => markSelection("bookmark")}>书签</Button>
          </> : null}
        </div>
      , document.body) : null}
      {noteDraft ? (
        <form className="fixed bottom-4 right-4 z-[91] grid w-[min(24rem,calc(100vw-2rem))] gap-2 rounded-lg border bg-popover p-3 shadow-lg" onSubmit={(event) => {
          event.preventDefault();
          const note = noteDraft.text.trim();
          if (!note) return;
          const updated = { ...noteDraft.mark, note };
          const next = marks.some((mark) => mark.id === updated.id)
            ? marks.map((mark) => mark.id === updated.id ? updated : mark)
            : [...marks, updated];
          if (saveMarks(next)) setNoteDraft(undefined);
        }}>
          <label className="grid gap-1 text-sm">阅读批注
            <textarea className="min-h-24 rounded border bg-background p-2" value={noteDraft.text} onChange={(event) => setNoteDraft({ ...noteDraft, text: event.target.value })} maxLength={4000} required />
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setNoteDraft(undefined)}>取消</Button>
            <Button type="submit" size="sm" disabled={!noteDraft.text.trim()}>保存批注</Button>
          </div>
        </form>
      ) : null}
      {graphMark ? <ReaderGraphDialog fileId={fileId} workspaceId={workspaceId} mark={graphMark} onClose={() => setGraphMark(undefined)} /> : null}
      {sessionPickerOpen ? <FileSessionPicker workspaceId={workspaceId} onClose={() => setSessionPickerOpen(false)} onPick={(id) => {
        setChatSessionId(id);
        setDesktopToolsOpen(true);
        setMobilePane("chat");
      }} /> : null}
      {conceptBranches.length ? (
        <ConceptBranchWorkspace
          branchIds={conceptBranches}
          file={file}
          onCloseBranch={(id) => setDismissedBranches((current) => [...current, id])}
          selection={branchSelection}
          workspaceId={workspaceId}
        />
      ) : null}
    </div>
  );
}
