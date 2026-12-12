import { tx as translateUi, useI18n as useUiLocale, getLocale as uiLocale } from '@/lib/i18n'
import { useFileStreamUrl } from "@/hooks/use-file-stream-url";
import { ContextMenuProvider, useContextMenu } from "@/components/shared/context-menu";
import type { ContextTarget } from "@/components/shared/context-actions";
import { downloadFile as readDownloadFile, renameFile } from "@/api/files";
import { listLibraryFolders, moveLibraryFiles } from "@/api/file-library";
import { Pencil } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArrowDownWideNarrow,
  ChevronDown,
  Download,
  File,
  FileImage,
  FileText,
  FileSpreadsheet,
  Presentation,
  FileCode,
  Music,
  Video,
  LayoutGrid,
  List,
  Globe2,
  HardDrive,
  LoaderCircle,
  Menu,
  MoreHorizontal,
  RefreshCcw,
  Search,
  SlidersHorizontal,
  Trash2,
  UploadCloud,
  X,
  SquareCheck,
  Paperclip,
  BookOpen,
  Box,
  Info,
  Maximize2,
  PanelLeftClose,
  PanelLeftOpen,
  Sparkles,
  FolderInput,
} from "lucide-react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from '@/lib/notifications';

import {
  deleteFileConfirmed,
  deleteFilesBatch,
  deleteSourceConfirmed,
  fileStreamUrl,
  fetchSource,
  getFileBatchDeleteImpact,
  getFileDeleteImpact,
  getSourceDeleteImpact,
  listFileParserCapabilities,
  listFiles,
  listSourceRecords,
  parseFile,
  pollParseJob,
  searchWeb,
  uploadFile,
} from "@/api";
import { FileDiagnosticsDialog } from "@/components/resources/file-diagnostics-dialog";
import { SourceAssociationDialog } from "@/components/resources/source-association-dialog";
import { SourceDetailDialog } from "@/components/resources/source-detail-dialog";
import { PaperSearchPanel } from "@/features/resources/paper-panels";
import { ClearableSearchInput } from "@/components/shared/clearable-search-input";
import { DeleteImpactDialog } from "@/components/shared/delete-impact-dialog";
import { ResearchDomainAllowlistEditor } from "@/components/shared/domain-allowlist-editor";
import { useActionConfirmation } from "@/components/shared/use-action-confirmation";
import { applyRangeSelection, useEscapeKey, useListSelection } from "@/lib/list-selection";
import { downloadViaNative, nativeDownloadSupported, nativeLargeDownloadSupported, NATIVE_EXPORT_MAX_BYTES, saveBlobViaNative, toAbsoluteApiUrl } from "@/lib/native-download";
import { workspaceQueryKey } from "@/lib/query-keys";
import { resolveFilePreviewKind } from "@/lib/file-preview";
import {
  ErrorState,
  LoadingState,
  PageFrame,
  PageIntro,
  SectionHeading,
  StatePill,
  Surface,
} from "@/components/shared/page-elements";
import { Pagination } from "@/components/shared/pagination";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { listSettings, updateSetting } from "@/api/settings";
import type { WebFetchPolicy } from "@/types/settings";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { SearchResponse } from "@/types/search";
import type { SearchResult } from "@/types/search";
import type { FileParserCapability, FileRecord } from "@/types/files";
import type { SourceRecord } from "@/types/workflow";
import { FileSessionPicker } from "./file-session-picker";
import { FileGraphLinks } from "./file-graph-links";
import { FileWorkspace, type FileWorkspaceView } from "./file-workspace";
import { notifyLibraryBatch, runLibraryBatch, type LibraryBatchItem } from "./library-batch";
import { LibraryFolders, LIBRARY_FILE_DRAG_TYPE, MoveLibraryFilesDialog, libraryChildFolders } from "./library-folders";
import { LibraryAiDialog } from "./library-ai-dialog";
import { LocalVocabularyButton } from "./local-vocabulary-dialog";
import "./file-library.css";

const MIN_LIST_WIDTH = 220;
const COLLAPSE_LIST_THRESHOLD = 150;
const MAX_LIST_WIDTH = 560;
const DEFAULT_LIST_WIDTH = 300;
const DEFAULT_CHAT_WIDTH = 360;

function readStoredWidth(key: string, fallback: number, min: number, max: number) {
  try {
    const parsed = Number(window.localStorage.getItem(key));
    if (Number.isFinite(parsed) && parsed >= min && parsed <= max) return Math.round(parsed);
  } catch {
    // Ignore storage read failures.
  }
  return fallback;
}

const FILE_PAGE_SIZE = 20;
const MAX_LIBRARY_ZIP_BYTES = 18 * 1024 * 1024;
const FILE_PAGE_SIZES = [20, 40, 60];
const MAX_BATCH_DELETE_FILES = 100; // FileBatchSelection API limit.

function bytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

type IndexStatus = "indexed" | "pending" | "attachment" | "processing" | "failed" | "unavailable";
type FileFilter = "all" | IndexStatus;

const indexStatuses: Record<IndexStatus, { label: string; description: string; color: string }> = {
  indexed: { get label() { return translateUi("可问答", "Ready for questions") }, get description() { return translateUi("已建立知识索引，可以被 Agent 检索。", "Indexed and available for agent retrieval.") }, color: "text-emerald-700 dark:text-emerald-400" },
  attachment: { get label() { return translateUi("仅附件", "Attachment only") }, get description() { return translateUi("文件已保存，但不进入知识检索范围。", "Saved, but not included in knowledge retrieval.") }, color: "text-muted-foreground" },
  pending: { get label() { return translateUi("未建索引", "Not indexed") }, get description() { return translateUi("尚未建立知识索引，可按需建立。", "Not indexed yet. Build an index when needed.") }, color: "text-amber-700 dark:text-amber-400" },
  processing: { get label() { return translateUi("解析中", "Parsing") }, get description() { return translateUi("已排队或正在提取内容、建立索引。", "Queued or extracting content and building an index.") }, color: "text-blue-700 dark:text-blue-400" },
  failed: { label: "解析失败", description: "请查看失败原因，或重新解析文件。", color: "text-destructive" },
  unavailable: { label: "缺少解析器", description: "当前环境缺少此格式所需的解析器。", color: "text-amber-700 dark:text-amber-400" },
};

const primaryFilters: FileFilter[] = ["all", "indexed", "attachment"];
const secondaryFilters: IndexStatus[] = ["pending", "processing", "failed", "unavailable"];
/** 筛选菜单里的状态顺序：先看"能不能用"，再看处理链路的状态。 */
const statusFilterMenu: FileFilter[] = [...primaryFilters, ...secondaryFilters];
const originFilters = [
  { value: "all", label: "全部文件", icon: null },
  { value: "learning", get label() { return translateUi("学习资料", "Learning sources") }, icon: BookOpen },
  { value: "conversation", label: "会话附件", icon: Paperclip },
  { value: "generated", label: "生成文件", icon: Box },
] as const;
type OriginFilter = typeof originFilters[number]["value"];

function fileOrigin(file: FileRecord) {
  return file.origin ?? (file.source === "chat_attachment" ? "conversation" : !file.source || file.source === "upload" ? "learning" : "other");
}

/** 已应用的筛选条件：只在用户真的筛过之后才出现。 */
function FileFilterChip({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <span className="file-library-chip">
      {label}
      <button aria-label={`移除筛选 ${label}`} onClick={onClear} type="button">
        <X aria-hidden="true" className="size-3" />
      </button>
    </span>
  );
}

const fileSorts = [
  ["recent", "最近上传"], ["oldest", "最早上传"],
  ["name-asc", "名称正序"], ["name-desc", "名称倒序"],
  ["size-desc", "大小从大到小"], ["size-asc", "大小从小到大"],
] as const;
type FileSort = typeof fileSorts[number][0];
const fileNameCollator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

function compareFiles(a: FileRecord, b: FileRecord, sort: FileSort) {
  const recent = () => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0);
  switch (sort) {
    case "oldest": return -recent();
    case "name-asc": return fileNameCollator.compare(a.original_name, b.original_name) || recent();
    case "name-desc": return fileNameCollator.compare(b.original_name, a.original_name) || recent();
    case "size-desc": return b.size_bytes - a.size_bytes || recent();
    case "size-asc": return a.size_bytes - b.size_bytes || recent();
    default: return recent();
  }
}

function fileType(file: Pick<FileRecord, "original_name" | "mime_type">) {
  const extension = file.original_name.split(".").pop()?.toLowerCase();
  const extensionLabels: Record<string, string> = {
    csv: "CSV",
    doc: "Word",
    docx: "Word",
    md: "Markdown",
    pdf: "PDF",
    ppt: "PowerPoint",
    pptx: "PowerPoint",
    txt: "文本",
    xls: "Excel",
    xlsx: "Excel",
  };
  if (extension && extensionLabels[extension]) return extensionLabels[extension];
  if (file.mime_type.startsWith("image/")) return translateUi("图片", "Images");
  if (file.mime_type.startsWith("audio/")) return translateUi("音频", "Audio");
  if (file.mime_type.startsWith("video/")) return translateUi("视频", "Video");
  return extension ? extension.toUpperCase() : translateUi("文件", "File");
}

/**
 * 资料库状态口径（与后端 parse_status / parse_capability 对齐）：
 * - 可问答：已建文本索引；
 * - 未建索引：本可解析、但还没请求过解析（需要时才做）；
 * - 仅附件：按设计只作附件直接使用（图片/音视频/压缩包/SVG，以及智能体产物导出的文件），
 *   不建立文本索引，因此不能叫「待解析」；
 * - 缺少解析器 / 解析失败 / 解析中：解析链路自己的状态。
 */
const ATTACHMENT_ONLY_CATEGORIES: ReadonlySet<FileCategory> = new Set([
  "image",
  "audio",
  "video",
  "archive",
]);

function isAttachmentOnlyFile(file: FileRecord) {
  if (file.parse_capability === "attachment_only") return true;
  return ATTACHMENT_ONLY_CATEGORIES.has(fileCategory(file));
}

function fileStatus(file: FileRecord, active = false): IndexStatus {
  if (active || ["queued", "running", "processing"].includes(file.parse_status)) return "processing";
  if (file.parse_status === "indexed") return "indexed";
  if (file.parse_status === "failed") return "failed";
  if (file.parse_status === "processor_required") return "unavailable";
  return isAttachmentOnlyFile(file) ? "attachment" : "pending";
}

function IndexStatusButton({ status, onClick }: { status: IndexStatus; onClick: () => void }) {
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

function formatUploadTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(uiLocale(), {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function parserModeLabel(mode: FileParserCapability["mode"]) {
  if (mode === "built_in") return "内置";
  if (mode === "optional") return translateUi("可选", "Optional");
  return "隔离处理";
}

const fileCategories = [
  ["all", "全部类型"], ["image", "图片"], ["document", "文档"],
  ["spreadsheet", "电子表格"], ["powerpoint", "演示文稿"], ["pdf", "PDF"],
  ["audio", "音频"], ["video", "视频"], ["archive", "压缩包"], ["other", "其他"],
] as const;
type FileCategory = typeof fileCategories[number][0];

function fileCategory(file: FileRecord): FileCategory {
  const ext = file.original_name.split(".").pop()?.toLowerCase();
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext ?? "")) return "archive";
  if (["xls", "csv", "tsv", "ods"].includes(ext ?? "")) return "spreadsheet";
  if (["ppt", "odp"].includes(ext ?? "")) return "powerpoint";
  if (["doc", "odt", "rtf"].includes(ext ?? "")) return "document";
  const kind = resolveFilePreviewKind(file.original_name, file.mime_type);
  if (["word", "rtf", "text", "html"].includes(kind)) return "document";
  if (["image", "spreadsheet", "powerpoint", "pdf", "audio", "video"].includes(kind)) return kind as FileCategory;
  return "other";
}

const fileTones: Record<FileCategory, string> = {
  all: "slate", other: "slate", image: "violet", document: "blue", spreadsheet: "green",
  powerpoint: "amber", pdf: "rose", audio: "violet", video: "violet", archive: "amber",
};

function FileIcon({ file }: { file: FileRecord }) {
  const category = fileCategory(file);
  const Icon = { image: FileImage, document: FileText, spreadsheet: FileSpreadsheet,
    powerpoint: Presentation, pdf: FileText, audio: Music, video: Video,
    archive: Archive, other: File, all: File }[category];
  const DisplayIcon = /\.(html?|jsx?|tsx?|py|json|css)$/i.test(file.original_name) ? FileCode : Icon;
  return <span aria-hidden="true" className={`file-library-tone file-library-tone--${fileTones[category]} grid size-8 shrink-0 place-items-center rounded-md`}><DisplayIcon className="size-4" /></span>;
}

async function saveLibraryZip(blob: Blob) {
  const name = "资料库.zip";
  if (nativeDownloadSupported()) {
    if (!(await saveBlobViaNative(blob, name))) toast.error("无法保存压缩包，请单独下载文件。");
    return;
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function LibraryBatchProgress({ title, items, onDismiss }: { title: string; items: LibraryBatchItem[]; onDismiss: () => void }) {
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

function FileThumbnail({ file }: { file: FileRecord }) {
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

function parserCapabilityForFile(
  file: Pick<FileRecord, "original_name">,
  capabilities: FileParserCapability[] | undefined,
) {
  const extensionIndex = file.original_name.lastIndexOf(".");
  if (extensionIndex < 0) return undefined;
  const extension = file.original_name.slice(extensionIndex).toLowerCase();
  return capabilities?.find((capability) =>
    capability.extensions.some((item) => item.toLowerCase() === extension),
  );
}

/**
 * 可执行文件 / 脚本 / 磁盘镜像：与后端 `SPECIAL_BINARY_EXTENSIONS` 对齐。
 * 上传前先给即时提示，服务端仍会二次校验（前端提示不是安全边界）。
 */
const BLOCKED_UPLOAD_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".msi",
  ".bat",
  ".cmd",
  ".com",
  ".scr",
  ".sys",
  ".apk",
  ".dmg",
  ".iso",
  ".img",
  ".bin",
  ".appimage",
]);

/** 小写扩展名（含点）；无扩展名时返回空串。 */
function uploadExtension(name: string) {
  const index = name.lastIndexOf(".");
  if (index <= 0) return "";
  return name.slice(index).toLowerCase();
}

let pendingLibraryReturn: { url: string; mainTop: number; documentTop: number } | undefined;

export function SourcesPage() {
  return <ContextMenuProvider><SourcesPageContent /></ContextMenuProvider>;
}

function SourcesPageContent() {
  useUiLocale();
  const contextMenu = useContextMenu();
  const { workspaceId = "" } = useParams();
  const { pathname, search } = useLocation();
  const libraryUrl = pathname + search;
  const inputRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [policyOpen, setPolicyOpen] = useState(false);
  const [supportOpen, setSupportOpen] = useState(false);
  const [params, setParams] = useSearchParams();
  const paperSearchOpen = params.get("papers") === "search";
  const readOption = <T extends string,>(key: string, values: readonly T[], fallback: T): T =>
    values.find((value) => value === params.get(key)) ?? fallback;
  const fileFilter = readOption("status", [...primaryFilters, ...secondaryFilters], "all");
  const typeFilter = readOption("type", fileCategories.map(([value]) => value), "all");
  const originFilter = readOption("origin", originFilters.map(({ value }) => value), "all");
  const fileSort = readOption("sort", fileSorts.map(([value]) => value), "recent");
  const fileSearch = params.get("q") ?? "";
  const folderFilter = params.get("folder") ?? "";
  // Keep in-progress IME text in the input until the composition commits.
  const [fileSearchDraft, setFileSearchDraft] = useState<string | null>(null);
  const fileSearchComposing = useRef(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState(
    () => typeof window !== "undefined" && Boolean(window.matchMedia?.("(max-width: 767px)").matches),
  );
  useEffect(() => {
    const mq = window.matchMedia?.("(max-width: 767px)");
    if (!mq) return;
    const onChange = (event: MediaQueryListEvent) => setIsNarrowViewport(event.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);
  const viewParam = params.get("view");
  const viewMode: "list" | "grid" =
    viewParam === "list" || viewParam === "grid"
      ? viewParam
      : isNarrowViewport
        ? "list"
        : "grid";
  const pageParam = params.get("page");
  const pageNumber = Number(pageParam);
  const filePage = pageParam && /^\d+$/.test(pageParam) && Number.isSafeInteger(pageNumber) && pageNumber > 0 ? pageNumber : 1;
  const sizeParam = params.get("pageSize");
  const pageSize = FILE_PAGE_SIZES.find((size) => String(size) === sizeParam) ?? FILE_PAGE_SIZE;
  const pageRootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const resultsScrollRef = useRef<HTMLDivElement>(null);
  const savedListScrollTopRef = useRef(0);
  const listTop = useRef<HTMLDivElement>(null);
  const scrollAfterChange = useRef(false);
  const updateParams = (changes: Record<string, string>, replace = false) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    if (next.toString() !== params.toString()) setParams(next, { replace, preventScrollReset: true });
  };
  const setFileFilter = (value: FileFilter) => updateParams({ status: value === "all" ? "" : value, page: "1" });
  const setTypeFilter = (value: FileCategory) => updateParams({ type: value === "all" ? "" : value, page: "1" });
  const setOriginFilter = (value: OriginFilter) => updateParams({ origin: value === "all" ? "" : value, page: "1" });
  const setFileSort = (value: FileSort) => updateParams({ sort: value === "recent" ? "" : value, page: "1" });
  const setFileSearch = (value: string) => updateParams({ q: value, page: "1" }, true);
  const setViewMode = (value: "list" | "grid") => updateParams({ view: value });
  const [multiSelect, setMultiSelect] = useState(false);
  const inspectedId = params.get("preview");
  const inspectorTrigger = useRef<HTMLElement | null>(null);
  const inspectorClose = useRef<HTMLButtonElement>(null);
  const previewTimer = useRef<number | undefined>(undefined);
  const longPressCleanupRef = useRef<(() => void) | undefined>(undefined);
  const [infoId, setInfoId] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ file: FileRecord; name: string } | null>(null);
  const [moveTargets, setMoveTargets] = useState<FileRecord[]>([]);
  const [aiTargets, setAiTargets] = useState<{ files: FileRecord[]; renameOnly?: boolean } | null>(null);
  const [chatFileIds, setChatFileIds] = useState<string[]>([]);
  const [chatOpen, setChatOpen] = useState(false);
  const [workspaceView, setWorkspaceView] = useState<FileWorkspaceView>("preview");
  const [chatSessionId, setChatSessionId] = useState("");
  const [sessionPickerFiles, setSessionPickerFiles] = useState<string[]>([]);
  const [addChatFilesOpen, setAddChatFilesOpen] = useState(false);
  const [addChatFileQuery, setAddChatFileQuery] = useState("");
  const [uploadingChatFile, setUploadingChatFile] = useState(false);
  const addChatFileInputRef = useRef<HTMLInputElement>(null);
  const [listCollapsed, setListCollapsed] = useState(false);
  const [listWidth, setListWidth] = useState(() =>
    readStoredWidth("lg-library-list-width", DEFAULT_LIST_WIDTH, MIN_LIST_WIDTH, MAX_LIST_WIDTH),
  );
  const [chatWidth, setChatWidth] = useState(() =>
    readStoredWidth("lg-library-chat-width", DEFAULT_CHAT_WIDTH, 280, 560),
  );
  const handleListWidthChange = useCallback((width: number) => {
    setListWidth(width);
    try {
      window.localStorage.setItem("lg-library-list-width", String(width));
    } catch {
      // Ignore storage write failures.
    }
  }, []);
  const handleChatWidthChange = useCallback((width: number) => {
    setChatWidth(width);
    try {
      window.localStorage.setItem("lg-library-chat-width", String(width));
    } catch {
      // Ignore storage write failures.
    }
  }, []);
  useEffect(() => () => {
    window.clearTimeout(previewTimer.current);
    longPressCleanupRef.current?.();
  }, [libraryUrl]);

  // Fit the full-height library workbench to the visual viewport when mobile soft keyboard opens.
  useLayoutEffect(() => {
    const main = pageRootRef.current?.closest<HTMLElement>(".workspace-main--sources");
    const viewport = window.visualViewport;
    if (!main || !viewport) return;
    let frame = 0;
    const clear = () => {
      main.style.removeProperty("--library-visible-height");
      main.style.removeProperty("--library-bottom-safe-area");
    };
    const update = () => {
      frame = 0;
      if (Math.abs(viewport.scale - 1) > 0.01) { clear(); return; }
      const bottom = viewport.height + viewport.offsetTop;
      const height = bottom - Math.max(0, main.getBoundingClientRect().top);
      if (height <= 0) { clear(); return; }
      main.style.setProperty("--library-visible-height", `${Math.floor(height)}px`);
      if (document.documentElement.clientHeight - bottom > 80) {
        main.style.setProperty("--library-bottom-safe-area", "0px");
      } else {
        main.style.removeProperty("--library-bottom-safe-area");
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    viewport.addEventListener("resize", schedule);
    viewport.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
      clear();
    };
  }, []);

  const [selectedFileIds, setSelectedFileIds] = useState<Set<string>>(
    () => new Set(),
  );
  const fileAnchorRef = useRef<string | null>(null);
  const fileShiftRef = useRef(false);
  const exitFileMultiSelect = useCallback(() => {
    setMultiSelect(false);
    setSelectedFileIds(new Set());
    fileAnchorRef.current = null;
  }, []);
  useEscapeKey(multiSelect, exitFileMultiSelect);
  const [deleteTarget, setDeleteTarget] = useState<FileRecord | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [diagnosticFile, setDiagnosticFile] = useState<FileRecord | null>(null);
  const [sourceDetail, setSourceDetail] = useState<SourceRecord | null>(null);
  const [sourceAssociation, setSourceAssociation] =
    useState<SourceRecord | null>(null);
  const [sourceDeleteTarget, setSourceDeleteTarget] =
    useState<SourceRecord | null>(null);
  // 全局拖入检测：鼠标松开前显示整页“拖入文件”遮罩
  const [dropActive, setDropActive] = useState(false);
  const files = useQuery({ queryKey: workspaceQueryKey(workspaceId, "files"), queryFn: () => listFiles() });
  const libraryFolders = useQuery({ queryKey: workspaceQueryKey(workspaceId, "library-folders"), queryFn: listLibraryFolders });
  const refreshLibrary = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") }),
      queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "library-folders") }),
    ]);
  };
  const parserCapabilities = useQuery({
    queryKey: ["file-parser-capabilities"],
    queryFn: listFileParserCapabilities,
  });
  const sources = useQuery({
    queryKey: ["source-records"],
    queryFn: listSourceRecords,
  });
  const [uploadItems, setUploadItems] = useState<LibraryBatchItem[]>([]);
  const [indexItems, setIndexItems] = useState<LibraryBatchItem[]>([]);
  const [downloadItems, setDownloadItems] = useState<LibraryBatchItem[]>([]);
  const [downloadTargets, setDownloadTargets] = useState<FileRecord[]>([]);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const uploadInFlight = useRef(false);
  const upload = useMutation({
    mutationFn: async (items: File[]) => {
      let stored = false;
      const batch = items.map((file, index) => ({ file, id: String(index), name: file.name }));
      const result = await runLibraryBatch(batch, 3, async ({ file }, report) => {
        const record = await uploadFile(file, {
          source: "library_upload",
          onProgress: ({ percent }) => report(percent > 0 && percent < 100 ? `上传中 ${percent}%` : "上传中"),
        });
        stored = true;
        if (folderFilter && folderFilter !== "unfiled" && libraryFolders.data?.some(folder => folder.id === folderFilter)) {
          await moveLibraryFiles([record.id], folderFilter);
        }
      }, setUploadItems, "已存储");
      if (stored) await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") });
      notifyLibraryBatch(result, "已存储", translateUi("上传失败", "Upload failed"));
    },
    onSettled: () => { uploadInFlight.current = false; },
  });
  const uploadRef = useRef(upload.mutate);
  useEffect(() => { uploadRef.current = upload.mutate; }, [upload.mutate]);
  const uploadFiles = useCallback((selectedFiles: FileList | File[]) => {
    if (uploadInFlight.current) {
      toast.info("当前批次还在上传，请完成后再添加文件。");
      return;
    }
    const allowed = Array.from(selectedFiles).filter((file) => {
      if (!BLOCKED_UPLOAD_EXTENSIONS.has(uploadExtension(file.name))) return true;
      toast.error(`「${file.name}」属于可执行文件、脚本或磁盘镜像，无法上传。`);
      return false;
    });
    if (!allowed.length) return;
    uploadInFlight.current = true;
    uploadRef.current(allowed);
  }, []);
  const downloadFile = async (file: FileRecord) => {
    if (downloadViaNative(
      toAbsoluteApiUrl(`/api/v1/files/${encodeURIComponent(file.id)}/content`),
      file.original_name || "download",
    )) return;
    const url = await fileStreamUrl(file.id);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = file.original_name || "download";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };
  const download = useMutation({
    mutationFn: downloadFile,
    onError: (error) => toast.error(error.message),
  });
  const batchDownload = useMutation({
    mutationFn: async (selected: FileRecord[]) => {
      const { BlobReader, BlobWriter, ZipWriter } = await import("@zip.js/zip.js");
      const archive = new ZipWriter(new BlobWriter("application/zip"));
      const usedNames = new Set<string>();
      let remaining = nativeLargeDownloadSupported() ? NATIVE_EXPORT_MAX_BYTES - 16 * 1024 * 1024 : MAX_LIBRARY_ZIP_BYTES;
      const result = await runLibraryBatch(selected.map((file) => ({ id: file.id, name: file.original_name, size: file.size_bytes })), 1, async ({ id, name, size }, report) => {
        if (size > remaining) throw new Error("超过剩余打包容量，请单独下载此文件。");
        report(translateUi("正在读取文件", "Reading file"));
        let blob: Blob;
        try {
          blob = await readDownloadFile(id, {}, remaining);
        } catch (error) {
          if (error instanceof Error && error.message.includes("超过直接预览限制")) {
            throw new Error("超过剩余打包容量，请单独下载此文件。");
          }
          throw error;
        }
        const base = name.replace(/[\\/\\\\]/g, "_").replace(/^\.+$/, "_") || translateUi("文件", "File");
        let entry = base;
        for (let suffix = 2; usedNames.has(entry.toLowerCase()); suffix++) entry = `${suffix}-${base}`;
        await archive.add(entry, new BlobReader(blob), { level: 0 });
        usedNames.add(entry.toLowerCase());
        remaining -= blob.size;
      }, setDownloadItems, "已加入压缩包");
      const blob = await archive.close();
      return result.completed > 0 ? blob : undefined;
    },
    onError: (error) => toast.error(error.message),
  });
  const openBatchDownload = (selected: FileRecord[]) => {
    batchDownload.reset();
    setDownloadItems([]);
    setDownloadTargets(selected);
    setDownloadOpen(true);
  };
  const invalidateFileIndex = (fileId: string) => Promise.all([
    queryClient.invalidateQueries({ queryKey: ["file-chunks", fileId] }),
    queryClient.invalidateQueries({ queryKey: ["file-references", fileId] }),
    queryClient.invalidateQueries({ queryKey: ["document-revisions", fileId] }),
  ]);
  const parse = useMutation({
    mutationFn: async (fileId: string) => pollParseJob(await parseFile(fileId)),
    onSuccess: () => toast.success("解析任务已完成"),
    onError: (error) => toast.error(error.message),
    onSettled: async (_job, _error, fileId) => {
      await Promise.all([invalidateFileIndex(fileId), queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") })]);
    },
  });
  const batchParse = useMutation({
    mutationFn: async (filesToParse: FileRecord[]) => {
      const targets = filesToParse.map((file) => ({ id: file.id, name: file.original_name }));
      return runLibraryBatch(targets, 4, async ({ id }, report) => {
        report(translateUi("解析中", "Parsing"));
        await pollParseJob(await parseFile(id));
      }, setIndexItems, "已完成索引");
    },
    onSuccess: (result) => notifyLibraryBatch(result, "已完成索引", "解析失败"),
    onSettled: async (_result, _error, targets) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") }),
        ...targets.map(({ id }) => invalidateFileIndex(id)),
      ]);
    },
  });
  const deleteImpact = useQuery({
    enabled: Boolean(deleteTarget),
    queryKey: ["file-delete-impact", deleteTarget?.id],
    queryFn: () => getFileDeleteImpact(deleteTarget!.id),
  });
  const remove = useMutation({
    mutationFn: ({
      fileId,
      confirmationText,
    }: {
      fileId: string;
      confirmationText: string;
    }) => deleteFileConfirmed(fileId, confirmationText),
    onSuccess: (_result, variables) => {
      toast.success("文件和元数据已删除");
      setDeleteTarget(null);
      setSelectedFileIds((current) => {
        const next = new Set(current);
        next.delete(variables.fileId);
        return next;
      });
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files-storage-summary") }),
      ]);
    },
    onError: (error) => toast.error(error.message),
  });
  const batchFileIds = useMemo(
    () => Array.from(selectedFileIds),
    [selectedFileIds],
  );
  const batchDeleteImpact = useQuery({
    enabled: batchDeleteOpen && batchFileIds.length > 0,
    queryKey: ["file-batch-delete-impact", batchFileIds.join("|")],
    queryFn: () => getFileBatchDeleteImpact(batchFileIds),
  });
  const removeBatch = useMutation({
    mutationFn: ({
      fileIds,
      confirmationText,
    }: {
      fileIds: string[];
      confirmationText: string;
    }) => deleteFilesBatch(fileIds, confirmationText),
    onSuccess: (result) => {
      toast.success(`已删除 ${result.deleted_count} 个文件`);
      setBatchDeleteOpen(false);
      setSelectedFileIds(new Set());
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files-storage-summary") }),
      ]);
    },
    onError: (error) => toast.error(error.message),
  });
  const sourceDeleteImpact = useQuery({
    enabled: Boolean(sourceDeleteTarget),
    queryKey: ["source-delete-impact", sourceDeleteTarget?.id],
    queryFn: () => getSourceDeleteImpact(sourceDeleteTarget!.id),
  });
  const removeSource = useMutation({
    mutationFn: ({
      sourceId,
      confirmationText,
    }: {
      sourceId: string;
      confirmationText: string;
    }) => deleteSourceConfirmed(sourceId, confirmationText),
    onSuccess: async () => {
      toast.success("来源、引用和关联已删除");
      setSourceDeleteTarget(null);
      setSourceDetail(null);
      setSourceAssociation(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["source-records"] }),
        queryClient.invalidateQueries({ queryKey: ["source-record"] }),
        queryClient.invalidateQueries({ queryKey: ["source-links"] }),
      ]);
    },
    onError: (error) => toast.error(error.message),
  });

  useEffect(() => {
    const list = listTop.current;
    if (!list) return;
    if (pendingLibraryReturn?.url === libraryUrl) {
      const { mainTop, documentTop } = pendingLibraryReturn;
      pendingLibraryReturn = undefined;
      const scroller = resultsScrollRef.current ?? list.closest<HTMLElement>(".workspace-main");
      if (scroller) scroller.scrollTop = mainTop;
      if (document.scrollingElement) document.scrollingElement.scrollTop = documentTop;
      return;
    }
    if (!scrollAfterChange.current) return;
    scrollAfterChange.current = false;
    list.scrollIntoView?.({ block: "start", behavior: "instant" });
  }, [files.data, libraryUrl]);

  const openDocument = (fileId: string, panel?: "chat" | "graph") => {
    const returnParams = new URLSearchParams(search);
    if (panel !== "graph") returnParams.set("preview", fileId);
    const returnSearch = returnParams.size ? `?${returnParams}` : "";
    pendingLibraryReturn = {
      url: pathname + returnSearch,
      mainTop: resultsScrollRef.current?.scrollTop ?? listTop.current?.closest<HTMLElement>(".workspace-main")?.scrollTop ?? 0,
      documentTop: document.scrollingElement?.scrollTop ?? 0,
    };
    window.clearTimeout(previewTimer.current);
    const query = new URLSearchParams({ fromLibrary: returnSearch });
    if (panel) query.set("panel", panel);
    navigate(`/w/${encodeURIComponent(workspaceId)}/documents/${encodeURIComponent(fileId)}?${query}`);
  };

  const restoreListScroll = () => {
    requestAnimationFrame(() => {
      if (resultsScrollRef.current) {
        resultsScrollRef.current.scrollTop = savedListScrollTopRef.current;
      }
    });
  };
  const closeInspector = () => {
    updateParams({ preview: "" }, true);
    setListCollapsed(false);
    restoreListScroll();
    (inspectorTrigger.current ?? listTop.current?.querySelector<HTMLElement>('[aria-pressed="true"]'))?.focus({ preventScroll: true });
  };
  const closeWorkspace = () => {
    updateParams({ preview: "" }, true);
    setChatOpen(false);
    setListCollapsed(false);
    restoreListScroll();
    (inspectorTrigger.current ?? listTop.current?.querySelector<HTMLElement>('[aria-pressed="true"]'))?.focus({ preventScroll: true });
  };
  useEscapeKey(Boolean(inspectedId || chatOpen), () => {
    window.clearTimeout(previewTimer.current);
    if (chatOpen) setChatOpen(false);
    else closeInspector();
  });

  const clampListWidth = useCallback((value: number) => {
    const containerWidth = bodyRef.current?.clientWidth ?? 0;
    const dynamicMax =
      containerWidth > 0
        ? Math.min(MAX_LIST_WIDTH, Math.max(MIN_LIST_WIDTH, containerWidth - 340))
        : MAX_LIST_WIDTH;
    return Math.max(MIN_LIST_WIDTH, Math.min(dynamicMax, Math.round(value)));
  }, []);

  const beginListResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startWidth = listWidth;
      const handle = event.currentTarget;
      const previousSelect = document.body.style.userSelect;
      document.body.style.userSelect = "none";
      document.body.classList.add("is-resizing");
      handle.dataset.resizing = "true";
      try {
        handle.setPointerCapture?.(pointerId);
      } catch {
        // Ignore pointer capture errors in unsupported environments.
      }

      const cleanup = () => {
        document.body.style.userSelect = previousSelect;
        document.body.classList.remove("is-resizing");
        delete handle.dataset.resizing;
        delete handle.dataset.collapsePending;
        if (pageRootRef.current) {
          delete pageRootRef.current.dataset.listCollapsePending;
        }
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancel);
        window.removeEventListener("keydown", onEscape);
        window.removeEventListener("blur", cancel);
      };
      const onMove = (native: globalThis.PointerEvent) => {
        if (native.pointerId !== pointerId) return;
        const rawWidth = startWidth + (native.clientX - startX);
        const willCollapse = rawWidth < COLLAPSE_LIST_THRESHOLD;
        handle.dataset.collapsePending = willCollapse ? "true" : "false";
        if (pageRootRef.current) {
          pageRootRef.current.dataset.listCollapsePending = willCollapse ? "true" : "false";
        }
        const next = willCollapse ? Math.max(120, rawWidth) : clampListWidth(rawWidth);
        pageRootRef.current?.style.setProperty("--library-list-width", `${next}px`);
      };
      const finish = (native?: globalThis.PointerEvent) => {
        if (native && native.pointerId !== pointerId) return;
        cleanup();
        if (!native) return;
        const rawWidth = startWidth + (native.clientX - startX);
        if (rawWidth < COLLAPSE_LIST_THRESHOLD) {
          pageRootRef.current?.style.setProperty("--library-list-width", `${startWidth}px`);
          setListCollapsed(true);
          return;
        }
        handleListWidthChange(clampListWidth(rawWidth));
      };
      const cancel = () => {
        cleanup();
        pageRootRef.current?.style.setProperty("--library-list-width", `${startWidth}px`);
      };
      const onEscape = (native: globalThis.KeyboardEvent) => {
        if (native.key !== "Escape") return;
        native.preventDefault();
        native.stopImmediatePropagation();
        cancel();
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("keydown", onEscape);
      window.addEventListener("blur", cancel);
    },
    [clampListWidth, handleListWidthChange, listWidth],
  );
  const onListResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 48 : 16;
      if (event.key === "ArrowRight") {
        event.preventDefault();
        handleListWidthChange(clampListWidth(listWidth + step));
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        handleListWidthChange(clampListWidth(listWidth - step));
      } else if (event.key === "Home") {
        event.preventDefault();
        handleListWidthChange(MIN_LIST_WIDTH);
      } else if (event.key === "End") {
        event.preventDefault();
        handleListWidthChange(clampListWidth(MAX_LIST_WIDTH));
      }
    },
    [clampListWidth, handleListWidthChange, listWidth],
  );

  useEffect(() => {
    // 资料库整页接管拖入：dragover/drop 默认行为必须拦掉，否则浏览器会直接打开文件
    const hasFiles = (event: DragEvent) =>
      Array.from(event.dataTransfer?.types ?? []).includes("Files");
    let depth = 0;
    const onDragEnter = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      depth += 1;
      setDropActive(true);
    };
    const onDragOver = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setDropActive(true);
    };
    const onDragLeave = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDropActive(false);
    };
    const onDrop = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setDropActive(false);
      const dropped = event.dataTransfer?.files;
      if (dropped && dropped.length > 0) uploadFiles(dropped);
    };
    const reset = () => {
      depth = 0;
      setDropActive(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // 拖拽过程中按 Esc 取消：浏览器不一定补发 dragleave，这里兜底
      if (event.key === "Escape") reset();
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [uploadFiles]);

  const rename = useMutation({
    mutationFn: ({ file, name }: NonNullable<typeof renameTarget>) => renameFile(file.id, name.trim()),
    onSuccess: async (file) => {
      setRenameTarget(null);
      queryClient.setQueryData<FileRecord[]>(workspaceQueryKey(workspaceId, "files"), current => current?.map(item => item.id === file.id ? file : item));
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") });
      toast.success("文件已重命名");
    },
    onError: (error) => toast.error(error.message),
  });

  const currentIndexItems = useMemo(() => new Map(indexItems.map((item) => [item.id, item])), [indexItems]);
  const activeFileIds = useMemo(() => {
    const ids = new Set(indexItems.filter(({ phase }) => phase === "running" || phase === "queued").map(({ id }) => id));
    if (parse.isPending) ids.add(parse.variables);
    return ids;
  }, [indexItems, parse.isPending, parse.variables]);
  const indexStatus = useCallback((file: FileRecord): IndexStatus => {
    const item = currentIndexItems.get(file.id);
    if (batchParse.isPending && item?.phase === "done") return "indexed";
    if (batchParse.isPending && item?.phase === "failed") return "failed";
    if (item?.phase === "queued") return "pending";
    return fileStatus(file, activeFileIds.has(file.id));
  }, [activeFileIds, batchParse.isPending, currentIndexItems]);
  const libraryRecords = files.data;
  const fileById = useMemo(() => new Map(libraryRecords?.map((file) => [file.id, file])), [libraryRecords]);
  const originCounts = useMemo(() => {
    const result: Record<string, number> = { all: 0, learning: 0, conversation: 0, generated: 0 };
    for (const file of libraryRecords ?? []) {
      result.all++;
      const origin = fileOrigin(file);
      result[origin] = (result[origin] ?? 0) + 1;
    }
    return result;
  }, [libraryRecords]);
  const { counts, filteredFiles } = useMemo(() => {
    const counts: Record<FileFilter, number> = { all: 0, indexed: 0, attachment: 0, pending: 0, processing: 0, failed: 0, unavailable: 0 };
    const search = fileSearch.trim().toLocaleLowerCase();
    const matches: FileRecord[] = [];
    for (const file of libraryRecords ?? []) {
      if (folderFilter === "unfiled" ? Boolean(file.folder_id) : folderFilter && file.folder_id !== folderFilter) continue;
      if (originFilter !== "all" && fileOrigin(file) !== originFilter) continue;
      const status = indexStatus(file);
      counts.all++;
      counts[status]++;
      if (fileFilter !== "all" && status !== fileFilter) continue;
      if (typeFilter !== "all" && fileCategory(file) !== typeFilter) continue;
      if (search && !file.original_name.toLocaleLowerCase().includes(search)) continue;
      matches.push(file);
    }
    return { counts, filteredFiles: matches.sort((a, b) => compareFiles(a, b, fileSort)) };
  }, [libraryRecords, folderFilter, originFilter, fileSearch, fileFilter, typeFilter, fileSort, indexStatus]);
  const selectedFiles = useMemo(() => (libraryRecords ?? []).filter((file) => selectedFileIds.has(file.id)), [libraryRecords, selectedFileIds]);
  const storageBytes = useMemo(() => (libraryRecords ?? []).reduce((sum, file) => sum + file.size_bytes, 0), [libraryRecords]);
  const visibleFolders = useMemo(() => libraryChildFolders(libraryFolders.data ?? [], folderFilter)
    .filter(folder => !fileSearch.trim() || folder.path.toLocaleLowerCase().includes(fileSearch.trim().toLocaleLowerCase()))
    .sort((a, b) => fileNameCollator.compare(a.path, b.path) * (fileSort === "name-desc" ? -1 : 1)),
  [libraryFolders.data, folderFilter, fileSearch, fileSort]);

  if (files.isPending)
    return (
      <PageFrame>
        <LoadingState />
      </PageFrame>
    );
  if (files.isError && !files.data)
    return (
      <PageFrame>
        <ErrorState message={files.error.message} />
      </PageFrame>
    );
  const hasActiveFilters =
    originFilter !== "all" ||
    fileFilter !== "all" ||
    typeFilter !== "all" ||
    Boolean(fileSearch.trim());
  const resetLibraryFilters = () =>
    updateParams({ status: "", type: "", origin: "", q: "", page: "1" });
  const totalEntries = visibleFolders.length + filteredFiles.length;
  const totalPages = Math.max(
    1,
    Math.ceil(totalEntries / pageSize),
  );
  const safePage = Math.min(filePage, totalPages);
  const pageStart = (safePage - 1) * pageSize;
  const pagedFolders = visibleFolders.slice(pageStart, pageStart + pageSize);
  const pagedFiles = filteredFiles.slice(Math.max(0, pageStart - visibleFolders.length), Math.max(0, pageStart + pageSize - visibleFolders.length));
  const pageFileIds = pagedFiles.map((file) => file.id);
  const selectedOnPageCount = pageFileIds.filter((id) =>
    selectedFileIds.has(id),
  ).length;
  const allPageSelected =
    pageFileIds.length > 0 && selectedOnPageCount === pageFileIds.length;
  const somePageSelected =
    selectedOnPageCount > 0 && selectedOnPageCount < pageFileIds.length;
  const indexBusy = parse.isPending || batchParse.isPending;
  const canIndex = (file: FileRecord, status = indexStatus(file)) => {
    const available = parserCapabilityForFile(file, parserCapabilities.data)?.available;
    return !isAttachmentOnlyFile(file) && available !== false &&
      (status === "pending" || status === "failed" || (status === "unavailable" && available === true));
  };
  const selectedToIndex = selectedFiles.filter((file) => ["pending", "unavailable"].includes(indexStatus(file)) && canIndex(file));
  const selectedToRetry = selectedFiles.filter((file) => indexStatus(file) === "failed" && canIndex(file));
  const currentDiagnosticFile = diagnosticFile ? fileById.get(diagnosticFile.id) : undefined;
  const inspectedFile = inspectedId ? fileById.get(inspectedId) : undefined;
  const infoFile = infoId ? fileById.get(infoId) : undefined;
  const chatFiles = chatFileIds.flatMap((id) => fileById.get(id) ?? []);
  const openFileChat = (items: FileRecord[], targetSessionId?: string) => {
    if (resultsScrollRef.current && !inspectedFile && !chatOpen) {
      savedListScrollTopRef.current = resultsScrollRef.current.scrollTop;
    }
    setChatFileIds(items.map((file) => file.id));
    if (targetSessionId !== undefined) setChatSessionId(targetSessionId);
    setChatOpen(true);
    setWorkspaceView("chat");
  };
  const openChatForWorkspaceFile = (file: FileRecord) => {
    setChatFileIds((current) => {
      if (current.includes(file.id)) return current;
      return [file.id];
    });
    setChatOpen(true);
  };
  const handleWorkspaceViewChange = (nextView: FileWorkspaceView) => {
    if (nextView === "preview" && !inspectedFile && chatFiles[0]) {
      updateParams({ preview: chatFiles[0].id }, true);
    } else if (nextView === "chat" && inspectedFile) {
      openChatForWorkspaceFile(inspectedFile);
    }
    setWorkspaceView(nextView);
  };
  const pickSession = (items: FileRecord[]) => setSessionPickerFiles(items.map((file) => file.id));
  const fileTarget = (file: FileRecord, preview = false): ContextTarget => ({
    kind: preview ? "file-preview" : "file", id: file.id, title: file.original_name, description: bytes(file.size_bytes),
    actions: () => {
      window.clearTimeout(previewTimer.current);
      if (!preview && selectedFileIds.has(file.id) && selectedFiles.length > 1) return [
        { id: "ask", label: "联合提问", icon: <Sparkles />, run: () => openFileChat(selectedFiles) },
        { id: "attach", label: "添加到会话", icon: <Paperclip />, run: () => pickSession(selectedFiles) },
        { id: "move", label: "移动到目录", icon: <FolderInput />, disabled: libraryFolders.isPending || libraryFolders.isError, run: () => setMoveTargets(selectedFiles) },
        { id: "organize", label: "AI 整理", icon: <Sparkles />, run: () => setAiTargets({ files: selectedFiles }) },
        { id: "download", label: "批量下载", icon: <Download />, disabled: download.isPending || batchDownload.isPending, run: () => openBatchDownload(selectedFiles) },
        { id: "index", label: "批量建索引", icon: <RefreshCcw />, disabled: indexBusy || !selectedToIndex.length, run: () => batchParse.mutate(selectedToIndex) },
        { id: "retry", label: "批量重新解析", icon: <RefreshCcw />, disabled: indexBusy || !selectedToRetry.length, run: () => batchParse.mutate(selectedToRetry) },
        { id: "delete", label: translateUi("批量删除", "Delete selected"), icon: <Trash2 />, destructive: true,
          disabled: removeBatch.isPending || batchFileIds.length > MAX_BATCH_DELETE_FILES || selectedFiles.some(item => activeFileIds.has(item.id)), run: () => setBatchDeleteOpen(true) },
      ];
      return [
        { id: "preview", label: preview ? translateUi("完整阅读", "Read full document") : translateUi("预览", "Preview"), icon: <Maximize2 />, run: () => preview ? openDocument(file.id) : (setWorkspaceView("preview"), updateParams({ preview: file.id }, true)) },
        { id: "ask", label: "围绕此文件提问", icon: <Sparkles />, run: () => openFileChat([file]) },
        { id: "attach", label: "添加到会话", icon: <Paperclip />, run: () => pickSession([file]) },
        ...(!preview ? [{ id: "select", label: "选择多个文件", icon: <SquareCheck />, run: () => { setMultiSelect(true); toggleFileSelected(file.id, true, false); } }] : []),
        { id: "download", label: translateUi("下载文件", "Download file"), icon: <Download />, disabled: download.isPending || batchDownload.isPending, run: () => download.mutate(file) },
        { id: "rename", label: translateUi("重命名", "Rename"), icon: <Pencil />, run: () => setRenameTarget({ file, name: file.original_name }) },
        { id: "ai-rename", label: "AI 重命名", icon: <Sparkles />, run: () => setAiTargets({ files: [file], renameOnly: true }) },
        { id: "move", label: "移动到目录", icon: <FolderInput />, disabled: libraryFolders.isPending || libraryFolders.isError, run: () => setMoveTargets([file]) },
        { id: "details", label: "文件信息", icon: <Info />, run: () => setInfoId(file.id) },
        ...(canIndex(file) ? [{ id: "index", label: indexStatus(file) === "failed" ? "重新解析" : "建立索引", icon: <RefreshCcw />, disabled: indexBusy, run: () => parse.mutate(file.id) }] : []),
        { id: "diagnostic", label: "解析与引用诊断", icon: <Search />, run: () => setDiagnosticFile(file) },
        { id: "delete", label: "删除文件", icon: <Trash2 />, destructive: true, disabled: remove.isPending || activeFileIds.has(file.id), run: () => setDeleteTarget(file) },
      ];
    },
  });
  const quickActions = (file: FileRecord) => (
    <div className="file-library-quick-actions" onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
      <Button aria-label={`提问 ${file.original_name}`} className="file-library-quick-ask" title={translateUi("提问", "Ask")} onClick={() => openFileChat([file])} size="icon-sm" variant="ghost"><Sparkles className="size-4" /></Button>
      <Button {...contextMenu.trigger(fileTarget(file))} aria-label={`打开 ${file.original_name} 的更多操作`} size="icon-sm" variant="ghost"><MoreHorizontal className="size-4" /></Button>
    </div>
  );
  const filePointerHandlers = (file: FileRecord) => {
    const contextBind = contextMenu.bind(fileTarget(file));
    return {
      draggable: true,
      onDragStart: (event: React.DragEvent<HTMLElement>) => {
        window.clearTimeout(previewTimer.current);
        event.dataTransfer.effectAllowed = "copyMove";
        event.dataTransfer.setData(LIBRARY_FILE_DRAG_TYPE, JSON.stringify(selectedFileIds.has(file.id) ? selectedFiles.map((item) => item.id) : [file.id]));
      },
      "data-context-target": (contextBind as { "data-context-target"?: string })["data-context-target"],
      onContextMenu: (contextBind as { onContextMenu?: (event: React.MouseEvent<HTMLElement>) => void }).onContextMenu,
      onKeyDown: (contextBind as { onKeyDown?: (event: ReactKeyboardEvent<HTMLElement>) => void }).onKeyDown,
      onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
        if (!event.isPrimary || event.pointerType !== "touch" || event.button !== 0 || multiSelect) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest('[role="checkbox"], [data-context-trigger], .file-library-quick-actions')) return;
        longPressCleanupRef.current?.();
        const doc = event.currentTarget.ownerDocument;
        const { pointerId, clientX: startX, clientY: startY } = event;
        const cancel = () => {
          window.clearTimeout(timer);
          doc.removeEventListener("pointermove", onMove, true);
          doc.removeEventListener("pointerup", cancel, true);
          doc.removeEventListener("pointercancel", cancel, true);
          doc.removeEventListener("scroll", cancel, true);
          longPressCleanupRef.current = undefined;
        };
        const onMove = (next: globalThis.PointerEvent) => {
          if (next.pointerId === pointerId && Math.hypot(next.clientX - startX, next.clientY - startY) > 8) cancel();
        };
        const timer = window.setTimeout(() => {
          cancel();
          setMultiSelect(true);
          toggleFileSelected(file.id, true, false);
          const clearSuppress = () => {
            window.clearTimeout(expiry);
            doc.removeEventListener("click", suppress, true);
            doc.removeEventListener("pointerdown", clearSuppress, true);
          };
          const suppress = (click: globalThis.MouseEvent) => {
            if (click.detail === 0) return;
            click.preventDefault();
            click.stopImmediatePropagation();
            clearSuppress();
          };
          const expiry = window.setTimeout(clearSuppress, 800);
          doc.addEventListener("click", suppress, true);
          doc.addEventListener("pointerdown", clearSuppress, true);
        }, 460);
        longPressCleanupRef.current = cancel;
        doc.addEventListener("pointermove", onMove, true);
        doc.addEventListener("pointerup", cancel, true);
        doc.addEventListener("pointercancel", cancel, true);
        doc.addEventListener("scroll", cancel, true);
      },
      onDoubleClick: (event: React.MouseEvent<HTMLElement>) => {
        if (!multiSelect && !(event.target as HTMLElement).closest('[role="checkbox"]')) openDocument(file.id);
      },
    };
  };
  const chooseFiles = () => inputRef.current?.click();
  const toggleMultiSelect = () => {
    setMultiSelect(!multiSelect);
    if (multiSelect) {
      setSelectedFileIds(new Set());
      fileAnchorRef.current = null;
    } else updateParams({ preview: "" }, true);
  };
  const toggleFileSelected = (fileId: string, checked: boolean, shiftKey?: boolean) => {
    const useShift = shiftKey ?? fileShiftRef.current;
    fileShiftRef.current = false;
    setSelectedFileIds((current) => {
      if (useShift && fileAnchorRef.current) {
        return applyRangeSelection(current, pageFileIds, fileAnchorRef.current, fileId, checked);
      }
      const next = new Set(current);
      if (checked) next.add(fileId);
      else next.delete(fileId);
      return next;
    });
    fileAnchorRef.current = fileId;
  };
  const activateFile = (file: FileRecord, trigger: HTMLElement, shiftKey = false, clickCount = 0, toggleKey = false) => {
    window.clearTimeout(previewTimer.current);
    if (multiSelect || shiftKey || toggleKey) {
      if (!multiSelect) setMultiSelect(true);
      if (clickCount < 2) toggleFileSelected(file.id, shiftKey || !selectedFileIds.has(file.id), shiftKey);
      return;
    }
    if (clickCount > 1) return;
    inspectorTrigger.current = trigger.matches("button") ? trigger : trigger.querySelector("button");
    const show = () => {
      if (resultsScrollRef.current && !inspectedFile && !chatOpen) {
        savedListScrollTopRef.current = resultsScrollRef.current.scrollTop;
      }
      setWorkspaceView("preview");
      updateParams({ preview: file.id }, true);
      if (window.matchMedia?.("(max-width: 767px)").matches) requestAnimationFrame(() => inspectorClose.current?.focus());
    };
    // Enter and in-pane switching are immediate; the first pointer click can be a double click.
    if (!inspectedFile && clickCount === 1) previewTimer.current = window.setTimeout(show, 260);
    else show();
  };
  const togglePageSelection = (checked: boolean) => {
    setSelectedFileIds((current) => {
      const next = new Set(current);
      for (const id of pageFileIds) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };
  const allFilteredIds = filteredFiles.map((file) => file.id);
  const allFilteredSelected =
    allFilteredIds.length > 0 && allFilteredIds.every((id) => selectedFileIds.has(id));
  const otherPageSelectedCount = Math.max(0, selectedFiles.length - selectedOnPageCount);
  const selectAllFiltered = () => {
    setSelectedFileIds(new Set(allFilteredIds));
  };
  const workspaceActive = Boolean(inspectedFile || (chatOpen && chatFiles.length > 0));
  const activeFilterCount = (fileFilter !== "all" ? 1 : 0) + (typeFilter !== "all" ? 1 : 0);
  const workspacePrimaryFile = inspectedFile ?? chatFiles[0];
  const normalizedAddQuery = addChatFileQuery.trim().toLocaleLowerCase();
  const addableFiles = addChatFilesOpen
    ? files.data.filter(
        (item) => !normalizedAddQuery || item.original_name.toLocaleLowerCase().includes(normalizedAddQuery),
      )
    : [];

  return (
    <div
      className="file-library-page"
      data-list-collapsed={listCollapsed && workspaceActive}
      data-workspace-open={workspaceActive}
      ref={pageRootRef}
      style={{ "--library-list-width": `${listWidth}px` } as CSSProperties}
    >
      {dropActive
        ? createPortal(
            <div
              aria-hidden="true"
              className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-background/70 p-6 backdrop-blur-sm"
            >
              <div className="flex w-full max-w-xl flex-col items-center gap-3 rounded-2xl border-2 border-dashed border-primary/50 bg-card/95 px-8 py-14 text-center shadow-lg">
                <span className="grid size-14 place-items-center rounded-2xl bg-primary/10 text-primary ring-1 ring-primary/25">
                  {upload.isPending ? (
                    <LoaderCircle className="size-6 animate-spin" />
                  ) : (
                    <UploadCloud className="size-6" />
                  )}
                </span>
                <strong className="text-lg">
                  {upload.isPending ? "上传中…" : "拖入文件"}
                </strong>
                <span className="text-sm text-muted-foreground">
                  文件会先存入资料库。需要 AI 检索内容时，可再为支持的文件建立索引。
                </span>
                <span className="text-xs text-muted-foreground">
                  支持 PDF、Word、Excel、Markdown 等格式；不可解析的文件仍会安全存储。
                </span>
              </div>
            </div>,
            document.body,
          )
        : null}

      {/* Unified single-row top header: mobile nav menu + title + upload button */}
      <header className="file-library-header">
        <div className="flex min-w-0 items-center gap-2">
          {workspaceActive ? (
            <Button
              aria-label={listCollapsed ? "展开文件列表" : "折叠文件列表"}
              className="hidden shrink-0 lg:inline-flex"
              onClick={() => setListCollapsed((current) => !current)}
              size="icon-sm"
              title={listCollapsed ? "展开文件列表" : "折叠文件列表"}
              type="button"
              variant="ghost"
            >
              {listCollapsed ? (
                <PanelLeftOpen className="size-4" />
              ) : (
                <PanelLeftClose className="size-4" />
              )}
            </Button>
          ) : null}
          <Button
            aria-label="打开导航菜单"
            className="lg:hidden"
            onClick={() => window.dispatchEvent(new CustomEvent("learngraph:open-mobile-nav"))}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <Menu className="size-5" />
          </Button>
          <h1 data-page-title className="truncate text-lg font-semibold tracking-tight sm:text-xl">
            资料库
          </h1>
        </div>
        <div className="flex shrink-0 items-center gap-2">
        <Button className="h-8 sm:h-9" variant="outline" disabled={!selectedFiles.length && !filteredFiles.length} onClick={() => setAiTargets({ files: selectedFiles.length ? selectedFiles : filteredFiles })} size="sm"><Sparkles className="size-4" />AI 整理</Button>
        <Button className="h-8 shrink-0 sm:h-9" disabled={upload.isPending} onClick={chooseFiles} size="sm">
          {upload.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <UploadCloud className="size-4" />}
          {upload.isPending ? "上传中…" : "上传资料"}
        </Button>
        </div>
      </header>

      <Input
        className="hidden"
        multiple
        onChange={(event) => {
          uploadFiles(event.target.files ?? []);
          event.currentTarget.value = "";
        }}
        ref={inputRef}
        type="file"
      />

      <div
        className="file-library-body"
        data-chat={chatOpen && chatFiles.length > 0}
        data-list-collapsed={listCollapsed && workspaceActive}
        data-preview={Boolean(inspectedFile)}
        data-workspace-open={workspaceActive}
        ref={bodyRef}
      >
        <div className="file-library-results min-w-0" ref={resultsScrollRef}>
          <div className="file-library-results__inner">
            {/* 文件来源：横向可滑动，不强制换行，豁免侧栏手势避免冲突。 */}
            <nav aria-label="文件来源" className="file-library-origin" data-drawer-swipe="ignore">
              {originFilters.map(({ value, label, icon: Icon }) => (
                <button
                  aria-current={originFilter === value ? "page" : undefined}
                  className="file-library-origin__tab"
                  key={value}
                  onClick={() => setOriginFilter(value)}
                  type="button"
                >
                  {Icon ? <Icon aria-hidden="true" className="size-3.5" /> : null}
                  <span className="truncate">{label}</span>
                  <span className="file-library-origin__count tabular-nums">{originCounts[value] ?? 0}</span>
                </button>
              ))}
            </nav>

            <LibraryFolders
              folders={libraryFolders.data ?? []} files={files.data} current={folderFilter}
              onNavigate={id => updateParams({ folder: id, page: "1" })} onChanged={refreshLibrary}
              loading={libraryFolders.isPending} error={libraryFolders.error} onRetry={() => void libraryFolders.refetch()}
            >{renderFolder => <>

            {/* 搜索 + 合并后的统一筛选菜单（索引状态 + 文件类型） */}
            <div className="file-library-toolbar">
              <ClearableSearchInput
                aria-label={translateUi("搜索资料", "Search sources")}
                containerClassName="min-w-0 flex-1"
                inputClassName="h-9"
                onChange={(value) => {
                  if (fileSearchComposing.current) setFileSearchDraft(value);
                  else setFileSearch(value);
                }}
                onCompositionStart={() => { fileSearchComposing.current = true; }}
                onCompositionEnd={(event) => {
                  fileSearchComposing.current = false;
                  setFileSearchDraft(null);
                  setFileSearch(event.currentTarget.value);
                }}
                placeholder="搜索文件名"
                value={fileSearchDraft ?? fileSearch}
              />
              <Button aria-label={translateUi("论文检索与渠道", "Paper search and channels")} title={translateUi("论文检索与渠道", "Paper search and channels")}
                className="h-9 shrink-0 gap-1.5" type="button" variant="outline" onClick={() => updateParams({ papers: "search" })}>
                <BookOpen className="size-4" />{translateUi("论文", "Papers")}
              </Button>
              <LocalVocabularyButton workspaceId={workspaceId} files={files.data} />
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    aria-label="筛选资料"
                    className="h-9 shrink-0 gap-1.5"
                    variant={activeFilterCount > 0 ? "secondary" : "outline"}
                  >
                    <SlidersHorizontal className="size-4" />
                    <span className="hidden sm:inline">筛选</span>
                    {activeFilterCount > 0 ? (
                      <span className="inline-flex size-4 items-center justify-center rounded-full bg-primary text-[10px] font-semibold text-primary-foreground tabular-nums">
                        {activeFilterCount}
                      </span>
                    ) : null}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="max-h-[70dvh] w-60 overflow-y-auto">
                  <DropdownMenuLabel>索引状态</DropdownMenuLabel>
                  {statusFilterMenu.map((filter) => (
                    <DropdownMenuItem key={filter} onSelect={() => setFileFilter(filter)}>
                      <span className="flex-1">{filter === "all" ? translateUi("全部", "All") : indexStatuses[filter].label}</span>
                      <span className="text-xs tabular-nums text-muted-foreground">{counts[filter]}</span>
                      {fileFilter === filter ? <span aria-label={translateUi("已选", "Selected ")} className="ml-1">✓</span> : null}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>文件类型</DropdownMenuLabel>
                  {fileCategories.map(([value, label]) => (
                    <DropdownMenuItem key={value} onSelect={() => setTypeFilter(value)}>
                      <span className="flex-1">{label}</span>
                      {typeFilter === value ? <span aria-label={translateUi("已选", "Selected ")} className="ml-1">✓</span> : null}
                    </DropdownMenuItem>
                  ))}
                  {activeFilterCount > 0 ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onSelect={() => updateParams({ status: "", type: "", page: "1" })}>
                        <span className="text-muted-foreground">重置筛选条件</span>
                      </DropdownMenuItem>
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {/* 数量、排序、视图切换合并在同一行 */}
            <div className="file-library-controls">
              <span aria-label={`共 ${filteredFiles.length} 个文件，占用 ${bytes(storageBytes)}`} className="file-library-stats min-w-0 truncate">
                <HardDrive aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="truncate">
                  {filteredFiles.length} {translateUi("个文件", " files")}
                  {visibleFolders.length > 0 && <span className="file-library-stats-folders"> · {visibleFolders.length} 个文件夹</span>}
                  <span className="file-library-stats-size hidden sm:inline"> · {bytes(storageBytes)}</span>
                </span>
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      aria-label={`排序：${fileSorts.find(([value]) => value === fileSort)?.[1]}`}
                      className="h-7 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                      size="xs"
                      variant="ghost"
                    >
                      <ArrowDownWideNarrow className="size-3.5" />
                      <span>{fileSorts.find(([value]) => value === fileSort)?.[1]}</span>
                      <ChevronDown className="size-3" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {fileSorts.map(([value, label]) => (
                      <DropdownMenuItem key={value} onSelect={() => setFileSort(value)}>
                        <span className="flex-1">{label}</span>
                        {fileSort === value ? <span aria-label={translateUi("已选", "Selected ")}>✓</span> : null}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
                <div role="group" aria-label="资料显示方式" className="flex shrink-0 gap-0.5 rounded-md border p-0.5">
                  <Button
                    aria-label="列表视图"
                    aria-pressed={viewMode === "list"}
                    className="size-6"
                    onClick={() => setViewMode("list")}
                    size="icon-xs"
                    variant={viewMode === "list" ? "secondary" : "ghost"}
                  >
                    <List className="size-3.5" />
                  </Button>
                  <Button
                    aria-label="网格视图"
                    aria-pressed={viewMode === "grid"}
                    className="size-6"
                    onClick={() => setViewMode("grid")}
                    size="icon-xs"
                    variant={viewMode === "grid" ? "secondary" : "ghost"}
                  >
                    <LayoutGrid className="size-3.5" />
                  </Button>
                </div>
                <Button
                  aria-pressed={multiSelect}
                  className="hidden h-7 shrink-0 gap-1 px-2 text-xs sm:inline-flex"
                  onClick={toggleMultiSelect}
                  size="xs"
                  variant={multiSelect ? "secondary" : "ghost"}
                >
                  <SquareCheck className="size-3.5" />
                  {multiSelect ? translateUi("退出多选", "Exit selection") : translateUi("多选", "Select multiple")}
                </Button>
              </div>
            </div>

            {/* 已应用的筛选条件：仅在用户筛选后展示可移除标签 */}
            {hasActiveFilters ? (
              <div aria-label="已应用的筛选" className="file-library-chips">
                {originFilter !== "all" ? (
                  <FileFilterChip
                    label={`来源：${originFilters.find(({ value }) => value === originFilter)?.label ?? originFilter}`}
                    onClear={() => setOriginFilter("all")}
                  />
                ) : null}
                {fileFilter !== "all" ? (
                  <FileFilterChip label={`状态：${indexStatuses[fileFilter].label}`} onClear={() => setFileFilter("all")} />
                ) : null}
                {typeFilter !== "all" ? (
                  <FileFilterChip
                    label={`类型：${fileCategories.find(([value]) => value === typeFilter)?.[1] ?? typeFilter}`}
                    onClear={() => setTypeFilter("all")}
                  />
                ) : null}
                {fileSearch.trim() ? (
                  <FileFilterChip label={`搜索：${fileSearch.trim()}`} onClear={() => setFileSearch("")} />
                ) : null}
                <Button className="h-6 px-1.5 text-xs text-muted-foreground" onClick={resetLibraryFilters} size="xs" variant="ghost">
                  清除筛选
                </Button>
              </div>
            ) : null}

            {/* 多选上下文操作栏 */}
            {multiSelect || selectedFiles.length > 0 ? (
              <div aria-label="批量操作" className="file-library-batch-bar">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2.5">
                    {pageFileIds.length > 0 ? (
                      <label className="flex w-fit items-center gap-2 text-xs font-medium">
                        <Checkbox
                          aria-label="全选当前页"
                          checked={allPageSelected || (somePageSelected ? "indeterminate" : false)}
                          onCheckedChange={(value) => togglePageSelection(value === true)}
                        />
                        全选当前页
                      </label>
                    ) : null}
                    <span aria-live="polite" className="text-xs font-medium tabular-nums text-muted-foreground">
                      {translateUi("已选", "Selected ")} {selectedFiles.length} {translateUi("项", " items")}
                      {otherPageSelectedCount > 0 ? `（本页 ${selectedOnPageCount} 项，其他页 ${otherPageSelectedCount} 项）` : ""}
                    </span>
                    {filteredFiles.length > pageFileIds.length ? (
                      <Button
                        className="h-auto p-0 text-xs"
                        onClick={() => (allFilteredSelected ? setSelectedFileIds(new Set()) : selectAllFiltered())}
                        size="xs"
                        type="button"
                        variant="link"
                      >
                        {allFilteredSelected ? "取消全选筛选结果" : `选择全部 ${filteredFiles.length} 个筛选结果`}
                      </Button>
                    ) : null}
                  </div>
                  <Button onClick={exitFileMultiSelect} size="xs" variant="ghost">
                    {translateUi("完成", "Done")}
                  </Button>
                </div>
                {selectedFiles.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1.5">
                    <Button onClick={() => openFileChat(selectedFiles)} size="xs"><Sparkles className="size-3.5" /> 联合提问</Button>
                    <Button onClick={() => pickSession(selectedFiles)} size="xs" variant="outline"><Paperclip className="size-3.5" /> 添加到会话</Button>
                    <Button disabled={libraryFolders.isPending || libraryFolders.isError} onClick={() => setMoveTargets(selectedFiles)} size="xs" variant="outline"><FolderInput className="size-3.5" />移动到目录</Button>
                    <Button onClick={() => setAiTargets({ files: selectedFiles })} size="xs" variant="outline"><Sparkles className="size-3.5" />AI 整理所选</Button>
                    <Button disabled={download.isPending || batchDownload.isPending} onClick={() => openBatchDownload(selectedFiles)} size="xs" variant="outline">
                      {batchDownload.isPending ? <LoaderCircle className="size-3.5 animate-spin" /> : <Download className="size-3.5" />} 批量下载
                    </Button>
                    <Button disabled={indexBusy || !selectedToIndex.length} onClick={() => batchParse.mutate(selectedToIndex)} size="xs" variant="outline">
                      <RefreshCcw className={batchParse.isPending ? "size-3.5 animate-spin" : "size-3.5"} /> 批量建索引{selectedToIndex.length ? ` (${selectedToIndex.length})` : ""}
                    </Button>
                    <Button disabled={indexBusy || !selectedToRetry.length} onClick={() => batchParse.mutate(selectedToRetry)} size="xs" variant="outline">
                      <RefreshCcw className={batchParse.isPending ? "size-3.5 animate-spin" : "size-3.5"} /> 批量重新解析{selectedToRetry.length ? ` (${selectedToRetry.length})` : ""}
                    </Button>
                    <Button disabled={removeBatch.isPending || batchFileIds.length > MAX_BATCH_DELETE_FILES || selectedFiles.some((file) => activeFileIds.has(file.id))} onClick={() => setBatchDeleteOpen(true)} size="xs" variant="destructive">
                      <Trash2 className="size-3.5" /> {translateUi("批量删除", "Delete selected")}
                    </Button>
                    {batchFileIds.length > MAX_BATCH_DELETE_FILES ? <span className="text-xs text-muted-foreground">每次最多删除 {MAX_BATCH_DELETE_FILES} {translateUi("个文件", " files")}</span> : null}
                    <Button onClick={() => setSelectedFileIds(new Set())} size="xs" variant="ghost">{translateUi("取消选择", "Deselect")}</Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            <LibraryBatchProgress title="上传" items={uploadItems} onDismiss={() => setUploadItems([])} />
            <LibraryBatchProgress title="批量索引" items={indexItems} onDismiss={() => setIndexItems([])} />
            <div ref={listTop} className="scroll-mt-3">
              {totalEntries > 0 && (viewMode === "grid" ? (
                <div className="file-library-grid grid gap-2.5">
                  {pagedFolders.map(folder => renderFolder(folder, "grid", multiSelect))}
                  {pagedFiles.map((file) => {
                    const isSelected = selectedFileIds.has(file.id);
                    const isActive = inspectedId === file.id;
                    return (
                      <article
                        {...filePointerHandlers(file)}
                        key={file.id}
                        className={`file-library-card group relative flex min-w-0 flex-col rounded-lg border bg-card p-2 transition-colors ${isSelected || isActive ? "border-primary/60 bg-primary/[0.04] ring-1 ring-primary/30" : "hover:border-foreground/25"}`}
                      >
                        {multiSelect ? <Checkbox className="absolute left-3 top-3 z-10 bg-background" aria-label={`选择 ${file.original_name}`} checked={isSelected} onClickCapture={(event) => { fileShiftRef.current = event.shiftKey; }} onCheckedChange={(value) => toggleFileSelected(file.id, value === true)} /> : null}
                        <button type="button" aria-label={`查看 ${file.original_name}`} aria-pressed={multiSelect ? isSelected : isActive} className="file-library-thumbnail block w-full rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={(event) => activateFile(file, event.currentTarget, event.shiftKey, event.detail, event.ctrlKey || event.metaKey)}><FileThumbnail file={file} /></button>
                        <button type="button" aria-pressed={multiSelect ? isSelected : isActive} className="file-library-name file-library-card-name line-clamp-2 min-h-9 min-w-0 px-1 pt-1.5 text-left text-sm leading-5 font-medium hover:underline" title={file.original_name} onClick={(event) => activateFile(file, event.currentTarget, event.shiftKey, event.detail, event.ctrlKey || event.metaKey)}>{file.original_name}</button>
                        <p className="file-library-card-meta truncate px-1 text-xs text-muted-foreground">{uploadExtension(file.original_name).slice(1).toUpperCase() || fileType(file)} · {bytes(file.size_bytes)}</p>
                        {!folderFilter && <p className="truncate px-1 text-xs text-muted-foreground" title={libraryFolders.data?.find(folder => folder.id === file.folder_id)?.path}>{libraryFolders.data?.find(folder => folder.id === file.folder_id)?.path ?? "未归类"}</p>}
                        {quickActions(file)}
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div className="file-library-table-wrap rounded-lg border bg-card">
                  <table className="file-library-table w-full table-fixed text-left text-sm">
                    <thead className="bg-muted/35 text-xs text-muted-foreground">
                      <tr>
                        {multiSelect ? <th className="w-11 rounded-tl-lg px-3 py-2.5" scope="col"><span className="sr-only">{translateUi("选择", "Select")}</span></th> : null}
                        <th data-file-col="name" className={`${multiSelect ? "px-2" : "rounded-tl-lg pl-4 pr-2"} py-2.5 font-medium`} scope="col">文件名称</th>
                        <th className="w-22 px-2 py-2.5 font-medium" scope="col">{translateUi("类型", "Type")}</th>
                        <th className="w-22 px-2 py-2.5 font-medium" scope="col">{translateUi("大小", "Size")}</th>
                        <th className="w-24 px-2 py-2.5 font-medium" scope="col">索引状态</th>
                        <th className="w-30 px-2 py-2.5 font-medium" scope="col">上传时间</th>
                        <th className="w-18 rounded-tr-lg" scope="col"><span className="sr-only">{translateUi("更多操作", "More actions")}</span></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {pagedFolders.map(folder => renderFolder(folder, "list", multiSelect))}
                      {pagedFiles.map((file) => {
                        const isSelected = selectedFileIds.has(file.id);
                        const isActive = inspectedId === file.id;
                        const shortExt = uploadExtension(file.original_name).slice(1).toUpperCase() || fileType(file);
                        return (
                          <tr
                            {...filePointerHandlers(file)}
                            className={`file-library-row cursor-pointer transition-colors hover:bg-muted/40 ${isSelected || isActive ? "bg-primary/[0.06]" : ""}`}
                            key={file.id}
                            onClick={(event) => activateFile(file, event.currentTarget, event.shiftKey, event.detail, event.ctrlKey || event.metaKey)}
                          >
                            {multiSelect ? (
                              <td data-file-col="select" className="px-3 py-1" onClick={(event) => event.stopPropagation()}>
                                <Checkbox aria-label={`选择 ${file.original_name}`} checked={isSelected} onClickCapture={(event) => { fileShiftRef.current = event.shiftKey; }} onCheckedChange={(value) => toggleFileSelected(file.id, value === true)} />
                              </td>
                            ) : null}
                            <td data-file-col="name" className={multiSelect ? "px-2 py-1" : "pl-4 pr-2 py-1"}>
                              <button
                                aria-pressed={multiSelect ? isSelected : isActive}
                                className="flex w-full min-w-0 items-center gap-2.5 rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  activateFile(file, event.currentTarget, event.shiftKey, event.detail, event.ctrlKey || event.metaKey);
                                }}
                                title={file.original_name}
                                type="button"
                              >
                                <FileIcon file={file} />
                                <span className="min-w-0 flex-1">
                                  <span className="file-library-name block truncate text-sm leading-5">{file.original_name}</span>
                                  <span className="file-library-row-submeta">{shortExt} · {bytes(file.size_bytes)}{!folderFilter ? ` · ${libraryFolders.data?.find(folder => folder.id === file.folder_id)?.path ?? "未归类"}` : ""}</span>
                                </span>
                              </button>
                            </td>
                            <td data-file-col="type" className="truncate px-2 py-1 text-xs text-muted-foreground" title={fileType(file)}>{fileType(file)}</td>
                            <td data-file-col="size" className="whitespace-nowrap px-2 py-1 text-xs tabular-nums text-muted-foreground">{bytes(file.size_bytes)}</td>
                            <td data-file-col="status" className="px-2 py-1" onClick={(event) => event.stopPropagation()}>
                              {indexStatus(file) !== "attachment" ? <IndexStatusButton status={indexStatus(file)} onClick={() => setDiagnosticFile(file)} /> : <span className="text-muted-foreground">—</span>}
                            </td>
                            <td data-file-col="time" className="whitespace-nowrap px-2 py-1 text-xs tabular-nums text-muted-foreground"><time dateTime={file.created_at} title={file.created_at}>{formatUploadTime(file.created_at)}</time></td>
                            <td data-file-col="actions" className="px-1 py-1 text-right" onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>{quickActions(file)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ))}
              {!totalEntries && !files.data.length && !libraryFolders.data?.length ? (
                <div className="grid min-h-48 place-items-center p-6 text-center">
                  <div>
                    <Archive className="mx-auto size-7 text-muted-foreground" />
                    <p className="mt-2 text-sm font-medium">还没有资料</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      上传文件后，存储与解析状态会显示在这里。
                    </p>
                  </div>
                </div>
              ) : !totalEntries ? (
                <div className="grid min-h-48 place-items-center p-6 text-center">
                  <div>
                    <Search className="mx-auto size-7 text-muted-foreground" />
                    <p className="mt-2 text-sm font-medium">{folderFilter && !hasActiveFilters ? "此目录暂无文件" : "没有符合条件的资料"}</p>
                    {hasActiveFilters && <><p className="mt-1 text-xs text-muted-foreground">
                      调整状态筛选或文件名后重试。
                    </p>
                    <Button
                      className="mt-3"
                      onClick={() => updateParams({ status: "", origin: "", type: "", q: "", page: "1" })}
                      size="xs"
                      variant="outline"
                    >
                      清除筛选
                    </Button>
                    </>}
                  </div>
                </div>
              ) : (
                <div className="mt-3 pb-4">
                  <Pagination
                    page={safePage} pageSize={pageSize} total={totalEntries} sizes={FILE_PAGE_SIZES}
                    onPageChange={(page) => {
                      scrollAfterChange.current = true;
                      updateParams({ page: String(page), pageSize: String(pageSize) });
                    }}
                    onPageSizeChange={(size) => {
                      scrollAfterChange.current = true;
                      updateParams({ page: "1", pageSize: String(size) });
                    }}
                  />
                </div>
              )}
            </div>
            </>}</LibraryFolders>

            {sources.data?.length ? (
              <div className="mt-4 pb-6">
                <WebSourcesSection
                  onInspect={(source) => setSourceDetail(source)}
                  onRequestDelete={(source) => {
                    removeSource.reset();
                    setSourceDeleteTarget(source);
                  }}
                  sources={sources.data}
                />
              </div>
            ) : null}
            {sources.isError ? (
              <Surface className="mt-4 p-5" role="alert">
                <p className="text-sm text-destructive">无法读取网页资料：{sources.error.message}</p>
              </Surface>
            ) : null}
          </div>
        </div>

        {/* Desktop resizable splitter between File List and FileWorkspace */}
        {workspaceActive && !listCollapsed ? (
          <div
            aria-label="调整文件列表栏宽度"
            aria-orientation="vertical"
            aria-valuemax={MAX_LIST_WIDTH}
            aria-valuemin={MIN_LIST_WIDTH}
            aria-valuenow={Math.round(listWidth)}
            aria-valuetext={translateUi("{v0} 像素", "{v0} pixels", { v0: String(Math.round(listWidth)) })}
            className="file-library-resizer file-library-resizer--list"
            onDoubleClick={() => handleListWidthChange(DEFAULT_LIST_WIDTH)}
            onKeyDown={onListResizeKeyDown}
            onPointerDown={beginListResize}
            role="separator"
            tabIndex={0}
            title="拖动调整文件列表宽度，向左拖到底可收起（双击恢复默认）"
          />
        ) : null}

        {/* Unified FileWorkspace: shares file/chat state across mobile, tablet, and desktop */}
        {workspaceActive ? (
          <FileWorkspace
            activeView={workspaceView}
            allFiles={files.data}
            chatFiles={chatFiles}
            chatOpen={chatOpen}
            chatSessionId={chatSessionId}
            chatWidth={chatWidth}
            closeButtonRef={inspectorClose}
            downloadPending={download.isPending || batchDownload.isPending}
            dragType={LIBRARY_FILE_DRAG_TYPE}
            inspectedFile={inspectedFile}
            moreTriggerProps={workspacePrimaryFile ? contextMenu.trigger(fileTarget(workspacePrimaryFile, true)) : undefined}
            onActiveViewChange={handleWorkspaceViewChange}
            onAddFilesToChat={() => {
              setAddChatFileQuery("");
              setAddChatFilesOpen(true);
            }}
            onBack={closeWorkspace}
            onChatWidthChange={handleChatWidthChange}
            onCloseChat={() => setChatOpen(false)}
            onClosePreview={closeInspector}
            onDownload={(file) => download.mutate(file)}
            onDropLibraryFiles={(ids) =>
              setChatFileIds((current) => [...new Set([...current, ...ids])])
            }
            onIndexFile={(file) => {
              if (!indexBusy && canIndex(file)) parse.mutate(file.id);
              else setDiagnosticFile(file);
            }}
            onOpenChatForFile={(file) => openChatForWorkspaceFile(file)}
            onOpenFullReader={(file) => openDocument(file.id)}
            onPickSession={() => pickSession(chatFiles)}
            onRemoveChatFile={(id) =>
              setChatFileIds((current) => current.filter((fileId) => fileId !== id))
            }
            onSessionChange={setChatSessionId}
            onShowInfo={(file) => setInfoId(file.id)}
            previewContextMenuProps={inspectedFile ? contextMenu.bind(fileTarget(inspectedFile, true)) : undefined}
            workspaceId={workspaceId}
          />
        ) : null}
      </div>

      <Dialog open={downloadOpen} onOpenChange={(open) => { if (!batchDownload.isPending) setDownloadOpen(open); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>批量下载</DialogTitle>
            <DialogDescription>每个 ZIP 最多打包 18 MB 的资料。也可以逐个下载文件。</DialogDescription>
          </DialogHeader>
          <ul className="max-h-[45dvh] space-y-2 overflow-y-auto" aria-label={translateUi("下载文件", "Download file")}>
            {downloadTargets.map((file, index) => {
              const item = downloadItems[index];
              return <li key={file.id} className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <p className="break-all text-sm">{file.original_name}</p>
                  <p className={`text-xs ${item?.phase === "failed" ? "text-destructive" : "text-muted-foreground"}`}>{item?.detail ?? bytes(file.size_bytes)}</p>
                </div>
                {!batchDownload.isPending ? <Button size="xs" variant="outline" disabled={download.isPending} onClick={() => download.mutate(file)}>单独下载</Button> : null}
              </li>;
            })}
          </ul>
          {batchDownload.isPending ? <p role="status" className="text-sm">正在打包，已处理 {downloadItems.filter(({ phase }) => phase === "done" || phase === "failed").length}/{downloadTargets.length} {translateUi("项", " items")}</p> : null}
          <DialogFooter>
            <Button variant="outline" disabled={batchDownload.isPending} onClick={() => setDownloadOpen(false)}>{translateUi("关闭", "Close")}</Button>
            {batchDownload.data ? <Button onClick={() => void saveLibraryZip(batchDownload.data!)}>保存 ZIP</Button> : (
              <Button disabled={batchDownload.isPending} onClick={() => batchDownload.mutate(downloadTargets)}>打包 ZIP</Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add additional files to current file conversation context */}
      <Dialog onOpenChange={setAddChatFilesOpen} open={addChatFilesOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>添加资料到当前对话</DialogTitle>
            <DialogDescription>勾选要一起加入对话上下文的文件。</DialogDescription>
          </DialogHeader>
          <ClearableSearchInput
            aria-label="搜索要添加的资料"
            onChange={setAddChatFileQuery}
            placeholder="搜索文件名"
            value={addChatFileQuery}
          />
          <div className="max-h-[45dvh] space-y-1 overflow-y-auto pr-1">
            {addableFiles.length ? (
              addableFiles.map((item) => {
                const included = chatFileIds.includes(item.id);
                return (
                  <label
                    className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-2 text-sm transition-colors hover:bg-muted/50"
                    key={item.id}
                  >
                    <Checkbox
                      aria-label={`引用 ${item.original_name}`}
                      checked={included}
                      onCheckedChange={(checked) => {
                        setChatFileIds((current) => {
                          if (checked === true) return [...new Set([...current, item.id])];
                          if (current.length <= 1) return current;
                          return current.filter((id) => id !== item.id);
                        });
                      }}
                    />
                    <FileIcon file={item} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{item.original_name}</span>
                      <span className="block text-xs text-muted-foreground">
                        {fileType(item)} · {bytes(item.size_bytes)}
                      </span>
                    </span>
                  </label>
                );
              })
            ) : (
              <p className="py-6 text-center text-sm text-muted-foreground">没有匹配的资料</p>
            )}
          </div>
          <div className="flex items-center justify-between gap-2">
            <input
              aria-hidden="true"
              className="hidden"
              multiple
              onChange={async (event) => {
                const selected = Array.from(event.target.files ?? []);
                event.currentTarget.value = "";
                if (!selected.length) return;
                setUploadingChatFile(true);
                try {
                  const uploadedIds: string[] = [];
                  for (const item of selected) {
                    const record = await uploadFile(item, { source: "library_upload" });
                    uploadedIds.push(record.id);
                  }
                  setChatFileIds((current) => [...new Set([...current, ...uploadedIds])]);
                  await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") });
                  toast.success(`已上传并添加 ${uploadedIds.length} 个文件`);
                } catch (error) {
                  toast.error(error instanceof Error ? `上传失败：${error.message}` : translateUi("上传失败", "Upload failed"));
                } finally {
                  setUploadingChatFile(false);
                }
              }}
              ref={addChatFileInputRef}
              type="file"
            />
            <Button
              disabled={uploadingChatFile}
              onClick={() => addChatFileInputRef.current?.click()}
              size="sm"
              type="button"
              variant="outline"
            >
              {uploadingChatFile ? <LoaderCircle className="size-3.5 animate-spin" /> : <UploadCloud className="size-3.5" />}
              {uploadingChatFile ? "上传中…" : "上传本地文件"}
            </Button>
            <Button onClick={() => setAddChatFilesOpen(false)} size="sm" type="button">
              完成（已选 {chatFileIds.length} 个）
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {!!moveTargets.length && <MoveLibraryFilesDialog files={moveTargets} folders={libraryFolders.data ?? []} onClose={() => setMoveTargets([])} onChanged={refreshLibrary} />}
      {aiTargets && <LibraryAiDialog files={aiTargets.files} folders={libraryFolders.data ?? []} renameOnly={aiTargets.renameOnly} onClose={() => setAiTargets(null)} onChanged={refreshLibrary} />}
      {renameTarget && <Dialog open onOpenChange={(open) => { if (!open && !rename.isPending) setRenameTarget(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>重命名文件</DialogTitle><DialogDescription>修改文件名，保留原有扩展名。</DialogDescription></DialogHeader>
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (renameTarget.name.trim() && !rename.isPending) rename.mutate(renameTarget); }}>
            <Input aria-label="文件名称" autoFocus maxLength={255} value={renameTarget.name} onChange={(event) => setRenameTarget({ ...renameTarget, name: event.target.value })} />
            <Button type="submit" disabled={rename.isPending || !renameTarget.name.trim() || renameTarget.name.trim() === renameTarget.file.original_name}>{translateUi("保存", "Save")}</Button>
          </form>
        </DialogContent>
      </Dialog>}
      {sessionPickerFiles.length ? <FileSessionPicker workspaceId={workspaceId} onClose={() => setSessionPickerFiles([])} onPick={(sessionId) => {
        openFileChat(sessionPickerFiles.flatMap((id) => files.data.find((file) => file.id === id) ?? []), sessionId);
      }} /> : null}
      {infoFile ? (
        <Dialog open onOpenChange={(open) => { if (!open) setInfoId(null); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>文件信息</DialogTitle>
              <DialogDescription className="file-library-name">{infoFile.original_name} · {fileType(infoFile)} · {bytes(infoFile.size_bytes)}</DialogDescription>
            </DialogHeader>
            <dl className="file-library-inspector__meta">
              <dt>上传时间</dt><dd><time dateTime={infoFile.created_at}>{formatUploadTime(infoFile.created_at)}</time></dd>
              <dt>文件来源</dt><dd>{originFilters.find(({ value }) => value === fileOrigin(infoFile))?.label ?? "其他来源"}</dd>
              {infoFile.source_session_id ? (
                <>
                  <dt>{translateUi("来源会话", "Source conversation")}</dt>
                  <dd className="file-library-name">
                    <button className="underline-offset-4 hover:underline" onClick={() => navigate(`../chat/${encodeURIComponent(infoFile.source_session_id!)}`)} type="button">{infoFile.source_session_title || "查看会话"} ›</button>
                  </dd>
                </>
              ) : null}
              <dt>知识索引</dt><dd>{indexStatuses[indexStatus(infoFile)].label}</dd>
            </dl>
            {resolveFilePreviewKind(infoFile.original_name, infoFile.mime_type) === "html" ? (
              <p className="rounded-md border bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
                安全提示：HTML 内联脚本在隔离沙箱中运行，宿主页面访问已禁用。
              </p>
            ) : null}
            <details className="file-library-inspector__notes">
              <summary>索引状态说明</summary>
              <p className={`mt-2 text-xs ${indexStatuses[indexStatus(infoFile)].color}`}>{indexStatuses[indexStatus(infoFile)].description}</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button onClick={() => { setInfoId(null); setDiagnosticFile(infoFile); }} size="xs" variant="outline">查看索引详情</Button>
                {canIndex(infoFile) ? <Button disabled={indexBusy} onClick={() => parse.mutate(infoFile.id)} size="xs" variant="outline">{indexStatus(infoFile) === "failed" ? "重新解析" : "建立索引"}</Button> : null}
                {indexStatus(infoFile) === "indexed" ? <Button onClick={() => openDocument(infoFile.id, "graph")} size="xs" variant="outline">从文件构建图谱</Button> : null}
              </div>
            </details>
            <FileGraphLinks key={infoFile.id} fileId={infoFile.id} />
          </DialogContent>
        </Dialog>
      ) : null}
      <DeleteImpactDialog
        error={deleteImpact.error?.message ?? remove.error?.message}
        impact={deleteImpact.data}
        isConfirming={remove.isPending}
        isLoading={deleteImpact.isPending && Boolean(deleteTarget)}
        objectLabel={deleteTarget?.original_name ?? translateUi("文件", "File")}
        onConfirm={() => {
          if (!deleteTarget || !deleteImpact.data) return;
          remove.mutate({
            fileId: deleteTarget.id,
            confirmationText: deleteImpact.data.confirmation_text,
          });
        }}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setDeleteTarget(null);
        }}
        open={Boolean(deleteTarget)}
      />
      <DeleteImpactDialog
        confirmLabel={`删除 ${batchFileIds.length} 个文件`}
        error={
          batchDeleteImpact.error?.message ?? removeBatch.error?.message
        }
        impact={batchDeleteImpact.data}
        isConfirming={removeBatch.isPending}
        isLoading={batchDeleteImpact.isPending && batchDeleteOpen}
        objectLabel={`${batchFileIds.length} 个文件`}
        onConfirm={() => {
          if (!batchDeleteImpact.data || !batchFileIds.length) return;
          removeBatch.mutate({
            fileIds: batchFileIds,
            confirmationText: batchDeleteImpact.data.confirmation_text,
          });
        }}
        onOpenChange={(open) => {
          if (!open && !removeBatch.isPending) setBatchDeleteOpen(false);
        }}
        open={batchDeleteOpen}
        title={`永久删除选中的 ${batchFileIds.length} 个文件？`}
      />
      {currentDiagnosticFile ? (
        <FileDiagnosticsDialog
          capability={parserCapabilityForFile(currentDiagnosticFile, parserCapabilities.data)}
          file={currentDiagnosticFile}
          indexStatus={indexStatuses[indexStatus(currentDiagnosticFile)]}
          isIndexing={activeFileIds.has(currentDiagnosticFile.id)}
          indexAction={canIndex(currentDiagnosticFile) ? {
            label: indexStatus(currentDiagnosticFile) === "failed" ? "重新解析" : "建立索引",
            disabled: indexBusy,
            run: () => parse.mutate(currentDiagnosticFile.id),
          } : undefined}
          onOpenChange={(open) => {
            if (!open) setDiagnosticFile(null);
          }}
          open
        />
      ) : null}
      {sourceDetail ? (
        <SourceDetailDialog
          onOpenChange={(open) => {
            if (!open) setSourceDetail(null);
          }}
          onRequestDelete={(source) => {
            removeSource.reset();
            setSourceDetail(null);
            setSourceDeleteTarget(source);
          }}
          open={Boolean(sourceDetail)}
          source={sourceDetail}
        />
      ) : null}
      {sourceAssociation ? (
        <SourceAssociationDialog
          onLinked={() => setSourceDetail(sourceAssociation)}
          onOpenChange={(open) => {
            if (!open) setSourceAssociation(null);
          }}
          open
          requireAssociation
          source={sourceAssociation}
        />
      ) : null}
      <DeleteImpactDialog
        error={sourceDeleteImpact.error?.message ?? removeSource.error?.message}
        impact={sourceDeleteImpact.data}
        isConfirming={removeSource.isPending}
        isLoading={
          sourceDeleteImpact.isPending && Boolean(sourceDeleteTarget)
        }
        objectLabel={sourceDeleteTarget?.title ?? "网页来源"}
        onConfirm={() => {
          if (!sourceDeleteTarget || !sourceDeleteImpact.data) return;
          removeSource.mutate({
            sourceId: sourceDeleteTarget.id,
            confirmationText: sourceDeleteImpact.data.confirmation_text,
          });
        }}
        onOpenChange={(open) => {
          if (!open && !removeSource.isPending) {
            removeSource.reset();
            setSourceDeleteTarget(null);
          }
        }}
        open={Boolean(sourceDeleteTarget)}
        title={
          sourceDeleteTarget
            ? `永久删除网页来源「${sourceDeleteTarget.title}」？`
            : undefined
        }
      />
      <Dialog open={paperSearchOpen} onOpenChange={open => updateParams({ papers: open ? "search" : "" }, true)}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-4xl"
          onPointerDownOutside={event => event.preventDefault()}>
          <DialogHeader><DialogTitle>{translateUi("论文检索与渠道", "Paper search and channels")}</DialogTitle>
            <DialogDescription className="sr-only">{translateUi("论文检索条件、已保存渠道和结果", "Paper search filters, saved channels and results")}</DialogDescription></DialogHeader>
          {paperSearchOpen ? <PaperSearchPanel key={workspaceId} workspaceId={workspaceId} embedded /> : null}
        </DialogContent>
      </Dialog>
      <Dialog onOpenChange={setSupportOpen} open={supportOpen}>
        <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>支持的文件格式</DialogTitle>
            <DialogDescription>
              以下能力来自当前服务端。文件可以安全上传，不代表其内容一定能够解析或用于问答。
            </DialogDescription>
          </DialogHeader>
          {parserCapabilities.isPending ? (
            <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <LoaderCircle className="size-4 animate-spin" />
              正在读取服务端格式能力…
            </p>
          ) : null}
          {parserCapabilities.isError ? (
            <p
              className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive"
              role="alert"
            >
              无法读取服务端格式能力：{parserCapabilities.error.message}。上传和解析仍会由服务端再次校验。
            </p>
          ) : null}
          {!parserCapabilities.isPending && !parserCapabilities.isError ? (
            <div className="divide-y border-y">
              {(parserCapabilities.data ?? []).map((capability) => (
                <div
                  className="grid gap-2 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start"
                  key={capability.capability_id}
                >
                  <div className="min-w-0">
                    <p className="font-mono text-xs font-medium">
                      {capability.extensions.join(" · ")}
                    </p>
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">
                      {capability.reason}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 sm:justify-end">
                    <Badge variant="secondary">
                      {parserModeLabel(capability.mode)}
                    </Badge>
                    <StatePill
                      label={capability.available ? "可解析" : "当前不可用"}
                      status={capability.available ? "approved" : "pending"}
                    />
                  </div>
                </div>
              ))}
              {!parserCapabilities.data?.length ? (
                <p className="py-6 text-sm text-muted-foreground">
                  服务端当前未声明可用的解析器。
                </p>
              ) : null}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
      <Dialog onOpenChange={setPolicyOpen} open={policyOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>网页缓存策略</DialogTitle>
            <DialogDescription>
              每条网页资料保留原始 URL、最终 URL、抓取时间、内容哈希、授权域名和
              Provider 标识；重复正文会复用
              SourceRecord。删除或重新抓取不会静默改写图谱、路线或掌握度。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 text-sm">
            {(sources.data ?? []).slice(0, 5).map((source) => (
              <div className="rounded-lg border p-3" key={source.id}>
                <p className="font-medium">{source.title}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {source.authorized_domain} ·{" "}
                  {new Date(source.created_at).toLocaleString()} ·{" "}
                  {source.cache_status}
                </p>
              </div>
            ))}
            {!sources.data?.length ? (
              <p className="text-muted-foreground">当前还没有网页缓存记录。</p>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function WebSourcesSection({
  sources,
  onInspect,
  onRequestDelete,
}: {
  sources: SourceRecord[];
  onInspect: (source: SourceRecord) => void;
  onRequestDelete: (source: SourceRecord) => void;
}) {
  useUiLocale();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(12);
  const { confirm, dialog } = useActionConfirmation();

  const filtered = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    if (!q) return sources;
    return sources.filter((source) =>
      `${source.title || ""} ${source.final_url || ""} ${source.authorized_domain || ""}`
        .toLocaleLowerCase()
        .includes(q),
    );
  }, [search, sources]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paged = useMemo(
    () => filtered.slice((safePage - 1) * pageSize, safePage * pageSize),
    [filtered, pageSize, safePage],
  );
  const visibleIds = useMemo(() => paged.map((source) => source.id), [paged]);
  const selection = useListSelection(visibleIds);

  const selectedSources = useMemo(
    () => sources.filter((source) => selection.selectedIds.has(source.id)),
    [selection.selectedIds, sources],
  );

  const batchDelete = useMutation({
    mutationFn: async (targets: SourceRecord[]) => {
      const deleted: string[] = [];
      for (const source of targets) {
        try {
          const impact = await getSourceDeleteImpact(source.id);
          await deleteSourceConfirmed(source.id, impact.confirmation_text);
          deleted.push(source.id);
        } catch {
          // continue deleting remaining selected web sources
        }
      }
      return { deleted, failed: targets.length - deleted.length };
    },
    onSuccess: async ({ deleted, failed }) => {
      selection.removeIds(deleted);
      await queryClient.invalidateQueries({ queryKey: ["source-records"] });
      if (failed === 0) toast.success(`已删除 ${deleted.length} 条网页资料`);
      else if (deleted.length > 0) toast.warning(`已删除 ${deleted.length} 条网页资料，${failed} 条失败`);
      else toast.error("批量删除网页资料失败");
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "批量删除网页资料失败"),
  });

  const allFilteredIds = useMemo(() => filtered.map((item) => item.id), [filtered]);
  const allFilteredSelected =
    allFilteredIds.length > 0 && allFilteredIds.every((id) => selection.selectedIds.has(id));

  return (
    <Surface className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionHeading
          description="正文按规范化 URL 或内容哈希复用，关联关系单独保存。"
          title="网页资料"
        />
        <Button
          aria-pressed={selection.multiSelect}
          onClick={selection.toggleMultiSelect}
          size="sm"
          type="button"
          variant={selection.multiSelect ? "secondary" : "outline"}
        >
          <SquareCheck className="size-4" />
          {selection.multiSelect ? translateUi("退出多选", "Exit selection") : translateUi("多选", "Select multiple")}
        </Button>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <ClearableSearchInput
          aria-label="搜索网页资料"
          containerClassName="min-w-48 flex-1 sm:max-w-sm"
          inputClassName="h-9"
          onChange={(value) => {
            setSearch(value);
            setPage(1);
          }}
          placeholder="搜索标题、网址或域名…"
          value={search}
        />
        {selection.multiSelect && paged.length > 0 ? (
          <>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                aria-label="全选当前页网页资料"
                checked={selection.visibleCheckboxState}
                disabled={batchDelete.isPending}
                onCheckedChange={(checked) => selection.toggleVisible(checked === true)}
              />
              全选当前页
            </label>
            {filtered.length > paged.length ? (
              <Button
                disabled={batchDelete.isPending}
                onClick={() =>
                  allFilteredSelected ? selection.clear() : selection.selectAll(allFilteredIds)
                }
                size="xs"
                type="button"
                variant="link"
              >
                {allFilteredSelected ? translateUi("取消全选", "Deselect all") : `全选筛选结果 (${filtered.length})`}
              </Button>
            ) : null}
          </>
        ) : null}
      </div>

      {selection.multiSelect && selection.selectedCount > 0 ? (
        <div
          aria-label="网页资料批量操作"
          className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border bg-muted/35 px-3 py-2 text-xs"
          role="region"
        >
          <span className="font-medium tabular-nums">
            {translateUi("已选", "Selected ")} {selection.selectedCount} {translateUi("条", " items")}
            {selection.otherSelectedCount > 0
              ? `（本页 ${selection.selectedVisibleCount} 条，其他页 ${selection.otherSelectedCount} 条）`
              : ""}
          </span>
          <div className="ml-auto flex items-center gap-1.5">
            <Button
              disabled={batchDelete.isPending}
              onClick={() =>
                confirm({
                  title: `删除选中的 ${selectedSources.length} 条网页资料？`,
                  description: "删除后将解除对应来源引用并永久移除网页缓存，此操作不可撤销。",
                  label: `删除 ${selectedSources.length} 条`,
                  destructive: true,
                  run: () => batchDelete.mutate(selectedSources),
                })
              }
              size="xs"
              type="button"
              variant="destructive"
            >
              <Trash2 className="size-3.5" />
              {batchDelete.isPending ? "删除中…" : translateUi("批量删除", "Delete selected")}
            </Button>
            <Button disabled={batchDelete.isPending} onClick={selection.clear} size="xs" type="button" variant="ghost">
              {translateUi("取消选择", "Deselect")}
            </Button>
          </div>
        </div>
      ) : null}

      {!filtered.length ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {translateUi("没有匹配「", "No files matching “")}{search.trim()}」的网页资料。
        </p>
      ) : (
        <div className="mt-4 divide-y">
          {paged.map((source) => {
            const selected = selection.selectedIds.has(source.id);
            return (
              <div
                className={`flex items-center gap-3 py-3 ${selected ? "rounded-lg bg-primary/5 px-2" : ""}`}
                key={source.id}
              >
                {selection.multiSelect ? (
                  <Checkbox
                    aria-label={`选择网页资料 ${source.title}`}
                    disabled={batchDelete.isPending}
                    {...selection.checkboxProps(source.id)}
                  />
                ) : null}
                <Globe2 className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{source.title}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {source.final_url}
                  </p>
                </div>
                <StatePill
                  label={source.cache_status}
                  status={source.cache_status}
                />
                <Button
                  aria-label={`查看 ${source.title} 的详情与关联`}
                  onClick={() => onInspect(source)}
                  size="xs"
                  variant="outline"
                >
                  详情与关联
                </Button>
                <Button
                  aria-label={`删除网页资料 ${source.title}`}
                  disabled={batchDelete.isPending}
                  onClick={() => onRequestDelete(source)}
                  size="icon-xs"
                  title="删除网页资料"
                  variant="ghost"
                >
                  <Trash2 className="size-3.5 text-destructive" />
                </Button>
              </div>
            );
          })}
        </div>
      )}
      {filtered.length > pageSize || pageSize !== 12 ? (
        <div className="mt-3 border-t pt-3">
          <Pagination
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
            page={safePage}
            pageSize={pageSize}
            sizes={[12, 24, 48]}
            total={filtered.length}
          />
        </div>
      ) : null}
      {dialog}
    </Surface>
  );
}

export function SearchPage() {
  useUiLocale();
  const { workspaceId = "" } = useParams();
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [saved, setSaved] = useState<SourceRecord | null>(null);
  const [domainInput, setDomainInput] = useState("");
  const queryClient = useQueryClient();
  const settingsQueryKey = workspaceQueryKey(workspaceId, "settings");
  const settings = useQuery({ queryKey: settingsQueryKey, queryFn: listSettings });
  const fetchPolicy = useMemo<WebFetchPolicy>(() => {
    const raw = settings.data?.find((item) => item.key === "web_fetch.policy")?.value;
    if (!raw || typeof raw !== "object") return { allow_without_confirmation: false, allowed_domains: [] };
    const value = raw as Partial<WebFetchPolicy>;
    return {
      allow_without_confirmation: value.allow_without_confirmation === true,
      allowed_domains: Array.isArray(value.allowed_domains) ? value.allowed_domains.filter((item): item is string => typeof item === "string") : [],
    };
  }, [settings.data]);
  const updateFetchPolicy = useMutation({
    mutationFn: (policy: WebFetchPolicy) => updateSetting("web_fetch.policy", policy),
    onSuccess: (updated) => {
      queryClient.setQueryData(settingsQueryKey, (current: unknown) =>
        Array.isArray(current)
          ? [...current.filter((item) => item?.key !== updated.key), updated]
          : [updated],
      );
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "网页抓取权限更新失败"),
  });
  const search = useMutation({
    mutationFn: () => searchWeb({ query, max_results: 6 }),
    onSuccess: setResult,
  });
  const save = useMutation({
    mutationFn: (item: SearchResult) => fetchSource(item.url),
    onSuccess: (source) => {
      setSaved(source);
      toast.success("已保存到资料库，请选择关联目标");
    },
    onError: (error) => toast.error(error.message),
  });
  const fetchUrl = useMutation({
    mutationFn: () => fetchSource(query.trim()),
    onSuccess: (source) => {
      setSaved(source);
      toast.success("全文已抓取并保存，请选择关联目标");
    },
    onError: (error) => toast.error(error.message),
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    if (query.trim()) search.mutate();
  }
  return (
    <PageFrame>
      <PageIntro
        description="SearchProvider 负责秒级查询，FetchProvider 负责正文获取。"
        eyebrow="Search & fetch"
        title="联网搜索与网页获取"
      />
      <PaperSearchPanel key={workspaceId} workspaceId={workspaceId} />
      <Surface className="p-5">
        <form className="flex flex-col gap-3 sm:flex-row" onSubmit={submit}>
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="pl-10"
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索关键词，或输入完整 URL 后抓全文"
              value={query}
            />
          </div>
          <Button disabled={search.isPending} type="submit">
            {search.isPending ? (
              <LoaderCircle className="size-4 animate-spin" />
            ) : (
              <Search className="size-4" />
            )}
            {translateUi("搜索", "Search")}
          </Button>
          <Button
            disabled={fetchUrl.isPending || !query.trim().startsWith("http")}
            onClick={() => fetchUrl.mutate()}
            type="button"
            variant="outline"
          >
            <Globe2 className="size-4" />
            {fetchUrl.isPending ? "抓取中…" : "抓全文"}
          </Button>
        </form>
      </Surface>
      <Surface className="space-y-4 p-5">
        <SectionHeading
          description="管理当前工作区的网页抓取确认规则；即使关闭确认，仍会保留公共 URL 与重定向安全校验。"
          title="网页抓取权限"
        />
        <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
          <div className="min-w-0">
            <Label htmlFor="allow-web-fetch-without-confirmation">允许抓取任意网页，不再询问</Label>
            <p className="mt-1 text-xs text-muted-foreground">默认关闭。开启后，智能体抓取公共网页时不显示授权卡片。</p>
          </div>
          <Switch
            checked={fetchPolicy.allow_without_confirmation}
            disabled={updateFetchPolicy.isPending}
            id="allow-web-fetch-without-confirmation"
            onCheckedChange={(checked) => updateFetchPolicy.mutate({ ...fetchPolicy, allow_without_confirmation: checked })}
          />
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            onChange={(event) => setDomainInput(event.target.value)}
            placeholder="添加域名，例如 github.com"
            value={domainInput}
          />
          <Button
            disabled={updateFetchPolicy.isPending || !domainInput.trim()}
            onClick={() => {
              const domain = domainInput.trim();
              if (!domain) return;
              updateFetchPolicy.mutate({ ...fetchPolicy, allowed_domains: [...fetchPolicy.allowed_domains, domain] }, { onSuccess: () => setDomainInput("") });
            }}
            variant="outline"
          >{translateUi("添加", "Add")}</Button>
        </div>
        {fetchPolicy.allowed_domains.length ? (
          <div className="flex flex-wrap gap-2">
            {fetchPolicy.allowed_domains.map((domain) => (
              <Badge className="gap-1.5 py-1" key={domain} variant="secondary">
                {domain}
                <button
                  aria-label={`移除 ${domain}`}
                  className="text-muted-foreground hover:text-destructive"
                  disabled={updateFetchPolicy.isPending}
                  onClick={() => updateFetchPolicy.mutate({ ...fetchPolicy, allowed_domains: fetchPolicy.allowed_domains.filter((item) => item !== domain) })}
                  type="button"
                >×</button>
              </Badge>
            ))}
          </div>
        ) : <p className="text-sm text-muted-foreground">尚未设置永久允许的域名。需要时可在聊天授权卡片中选择“以后都允许”。</p>}
      </Surface>
      <Surface className="space-y-4 p-5">
        <SectionHeading
          description="工作区级来源限制会同时用于普通联网搜索；请求级域名只能进一步缩小范围。"
          title="搜索来源白名单"
        />
        <ResearchDomainAllowlistEditor />
      </Surface>
      {result ? (
        <div className="rounded-xl border border-blue-200 bg-blue-50/55 px-4 py-3 text-sm text-blue-800 dark:border-blue-900 dark:bg-blue-950/25 dark:text-blue-200">
          <strong>
            {result.remote_capability ? "远程搜索结果" : "本地演示索引"}
          </strong>
          ：{result.notice}
        </div>
      ) : null}
      <Surface className="p-5">
        <SectionHeading
          description="加入来源后只形成证据包候选，不直接发布路线"
          title="搜索结果与引用预览"
        />
        <div className="mt-4 divide-y">
          {(result?.results ?? []).map((item, index) => (
            <article
              className="flex flex-col gap-3 py-5 sm:flex-row sm:items-center"
              key={`${item.url}-${index}`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <p className="truncate text-sm font-semibold">{item.title}</p>
                  <StatePill
                    status={
                      item.source_type === "local_notice"
                        ? "pending"
                        : "approved"
                    }
                    label={item.source_type}
                  />
                </div>
                <p className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">
                  {item.snippet}
                </p>
                <p className="mt-1 truncate font-mono text-[10px] text-muted-foreground">
                  {item.url}
                </p>
              </div>
              <div className="flex shrink-0 gap-2">
                <Button asChild size="sm" variant="outline">
                  <a href={item.url} rel="noreferrer" target="_blank">
                    {translateUi("打开", "Open")}
                  </a>
                </Button>
                <Button
                  disabled={save.isPending || !item.url.startsWith("http")}
                  onClick={() => save.mutate(item)}
                  size="sm"
                >
                  {save.isPending ? translateUi("保存中…", "Saving…") : "保存到资料库"}
                </Button>
              </div>
            </article>
          ))}
          {!result ? (
            <p className="py-10 text-center text-sm text-muted-foreground">
              输入关键词后开始搜索。
            </p>
          ) : null}
          {result && !result.results.length ? (
            <p className="py-10 text-center text-sm text-muted-foreground">
              没有找到可保存的结果。
            </p>
          ) : null}
        </div>
      </Surface>
      {saved ? (
        <SourceAssociationDialog
          onOpenChange={(open) => {
            if (!open) setSaved(null);
          }}
          open
          requireAssociation
          source={saved}
        />
      ) : null}
    </PageFrame>
  );
}
