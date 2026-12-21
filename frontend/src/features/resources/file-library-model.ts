import { BookOpen, Box, Paperclip } from "lucide-react";
import { getLocale as uiLocale, tx as translateUi } from "@/lib/i18n";
import { toast } from "@/lib/notifications";
import { nativeDownloadSupported, saveBlobViaNative } from "@/lib/native-download";
import { resolveFilePreviewKind } from "@/lib/file-preview";
import type { FileParserCapability, FileRecord } from "@/types/files";

export function bytes(value: number) {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

export type IndexStatus = "indexed" | "pending" | "attachment" | "processing" | "failed" | "unavailable";
export type FileFilter = "all" | IndexStatus;

export const indexStatuses: Record<IndexStatus, { label: string; description: string; color: string }> = {
  indexed: { get label() { return translateUi("可问答", "Ready for questions") }, get description() { return translateUi("已建立知识索引，可以被 Agent 检索。", "Indexed and available for agent retrieval.") }, color: "text-emerald-700 dark:text-emerald-400" },
  attachment: { get label() { return translateUi("仅附件", "Attachment only") }, get description() { return translateUi("文件已保存，但不进入知识检索范围。", "Saved, but not included in knowledge retrieval.") }, color: "text-muted-foreground" },
  pending: { get label() { return translateUi("未建索引", "Not indexed") }, get description() { return translateUi("尚未建立知识索引，可按需建立。", "Not indexed yet. Build an index when needed.") }, color: "text-amber-700 dark:text-amber-400" },
  processing: { get label() { return translateUi("解析中", "Parsing") }, get description() { return translateUi("已排队或正在提取内容、建立索引。", "Queued or extracting content and building an index.") }, color: "text-blue-700 dark:text-blue-400" },
  failed: { label: "解析失败", description: "请查看失败原因，或重新解析文件。", color: "text-destructive" },
  unavailable: { label: "缺少解析器", description: "当前环境缺少此格式所需的解析器。", color: "text-amber-700 dark:text-amber-400" },
};

export const primaryFilters: FileFilter[] = ["all", "indexed", "attachment"];
export const secondaryFilters: IndexStatus[] = ["pending", "processing", "failed", "unavailable"];
/** 筛选菜单里的状态顺序：先看"能不能用"，再看处理链路的状态。 */
export const statusFilterMenu: FileFilter[] = [...primaryFilters, ...secondaryFilters];
export const originFilters = [
  { value: "all", label: "全部文件", icon: null },
  { value: "learning", get label() { return translateUi("学习资料", "Learning sources") }, icon: BookOpen },
  { value: "conversation", label: "会话附件", icon: Paperclip },
  { value: "generated", label: "生成文件", icon: Box },
] as const;
export type OriginFilter = typeof originFilters[number]["value"];

export function fileOrigin(file: FileRecord) {
  return file.origin ?? (file.source === "chat_attachment" ? "conversation" : !file.source || file.source === "upload" ? "learning" : "other");
}

export const fileSorts = [
  ["recent", "最近上传"], ["oldest", "最早上传"],
  ["name-asc", "名称正序"], ["name-desc", "名称倒序"],
  ["size-desc", "大小从大到小"], ["size-asc", "大小从小到大"],
] as const;
export type FileSort = typeof fileSorts[number][0];
const fileNameCollator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

export function compareFiles(a: FileRecord, b: FileRecord, sort: FileSort) {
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

export function fileType(file: Pick<FileRecord, "original_name" | "mime_type">) {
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

export function isAttachmentOnlyFile(file: FileRecord) {
  if (file.parse_capability === "attachment_only") return true;
  return ATTACHMENT_ONLY_CATEGORIES.has(fileCategory(file));
}

export function fileStatus(file: FileRecord, active = false): IndexStatus {
  if (active || ["queued", "running", "processing"].includes(file.parse_status)) return "processing";
  if (file.parse_status === "indexed") return "indexed";
  if (file.parse_status === "failed") return "failed";
  if (file.parse_status === "processor_required") return "unavailable";
  return isAttachmentOnlyFile(file) ? "attachment" : "pending";
}

export function formatUploadTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(uiLocale(), {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function parserModeLabel(mode: FileParserCapability["mode"]) {
  if (mode === "built_in") return "内置";
  if (mode === "optional") return translateUi("可选", "Optional");
  return "隔离处理";
}

export const fileCategories = [
  ["all", "全部类型"], ["image", "图片"], ["document", "文档"],
  ["spreadsheet", "电子表格"], ["powerpoint", "演示文稿"], ["pdf", "PDF"],
  ["audio", "音频"], ["video", "视频"], ["archive", "压缩包"], ["other", "其他"],
] as const;
export type FileCategory = typeof fileCategories[number][0];

export function fileCategory(file: FileRecord): FileCategory {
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

export async function saveLibraryZip(blob: Blob) {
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

export function parserCapabilityForFile(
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
export const BLOCKED_UPLOAD_EXTENSIONS = new Set([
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
export function uploadExtension(name: string) {
  const index = name.lastIndexOf(".");
  if (index <= 0) return "";
  return name.slice(index).toLowerCase();
}
