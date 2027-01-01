/**
 * Chat attachment mode policy (D-082 / D-083).
 * Keep extension lists aligned with backend `document_parsers.py`.
 */
import type { Provider, ProviderModel } from "@/types/providers";

export const LOCAL_TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".html",
  ".htm",
  ".csv",
  ".log",
  ".ini",
  ".cfg",
  ".conf",
  ".toml",
  ".yaml",
  ".yml",
  ".json",
  ".xml",
  ".css",
  ".scss",
  ".less",
  ".py",
  ".pyi",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".java",
  ".go",
  ".rs",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".swift",
  ".kt",
  ".kts",
  ".scala",
  ".sql",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".r",
  ".vue",
  ".svelte",
  ".dart",
  ".lua",
  ".pl",
  ".pm",
]);

export const WHITELIST_DOCUMENT_EXTENSIONS = new Set([
  ".pdf",
  ".doc",
  ".docx",
  ".pptx",
  ".xls",
  ".xlsx",
]);

export const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".apng",
  ".jpg",
  ".jpeg",
  ".jpe",
  ".jfif",
  ".webp",
  ".gif",
  ".tif",
  ".tiff",
  ".heic",
  ".heif",
  ".avif",
  ".bmp",
  ".ico",
]);
export const AUDIO_EXTENSIONS = new Set([
  ".mp3",
  ".m4a",
  ".wav",
  ".ogg",
  ".opus",
  ".silk",
  ".amr",
  ".flac",
  ".aac",
]);
export const VIDEO_EXTENSIONS = new Set([
  ".mp4",
  ".mov",
  ".avi",
  ".webm",
  ".mkv",
  ".flv",
  ".wmv",
]);
export const SPECIAL_BINARY_EXTENSIONS = new Set([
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

export function fileExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const index = base.lastIndexOf(".");
  if (index <= 0) return "";
  return base.slice(index).toLowerCase();
}

export function isImageNameOrMime(name: string, mime?: string | null): boolean {
  const type = (mime ?? "").toLowerCase().split(";", 1)[0].trim();
  return type.startsWith("image/") || IMAGE_EXTENSIONS.has(fileExtension(name));
}

export function isAudioNameOrMime(name: string, mime?: string | null): boolean {
  const type = (mime ?? "").toLowerCase().split(";", 1)[0].trim();
  return type.startsWith("audio/") || AUDIO_EXTENSIONS.has(fileExtension(name));
}

export function isVideoNameOrMime(name: string, mime?: string | null): boolean {
  const type = (mime ?? "").toLowerCase().split(";", 1)[0].trim();
  if (type.startsWith("audio/")) return false;
  return type.startsWith("video/") || VIDEO_EXTENSIONS.has(fileExtension(name));
}

const AUDIO_FORMATS = new Map([
  ["audio/mpeg", ".mp3"], ["audio/wav", ".wav"], ["audio/mp4", ".m4a"],
  ["audio/ogg", ".ogg"], ["audio/webm", ".webm"],
]);

/** Mirrors providers/remote/media_input.py for the non-Agent upload preflight. */
export function canSendNativeAudio(
  provider: Pick<Provider, "provider_type" | "base_url"> | undefined,
  model: Pick<ProviderModel, "capabilities"> | undefined,
  name: string,
  mime?: string | null,
): boolean {
  if (!provider || model?.capabilities?.supports_audio_input !== true || !isAudioNameOrMime(name, mime)) return false;
  const type = (mime ?? "").toLowerCase().split(";", 1)[0].trim();
  const format = AUDIO_FORMATS.get(type) ?? fileExtension(name);
  if (provider.provider_type === "gemini_native") {
    return [".mp3", ".wav", ".m4a", ".ogg", ".webm"].includes(format);
  }
  if (["qwen", "dashscope_native", "openai_compatible_chat"].includes(provider.provider_type)) {
    return format === ".mp3" || format === ".wav";
  }
  if (provider.provider_type !== "openai_responses" || !provider.base_url) return false;
  try {
    const url = new URL(provider.base_url);
    return url.protocol === "https:" && url.hostname === "api.openai.com" &&
      [".mp3", ".wav", ".m4a", ".ogg", ".webm"].includes(format);
  } catch {
    return false;
  }
}

export function isSpecialBinaryName(name: string): boolean {
  return SPECIAL_BINARY_EXTENSIONS.has(fileExtension(name));
}

export function canPrepareChatAudio(
  provider: Pick<Provider, 'provider_type' | 'base_url'> | undefined,
  model: Pick<ProviderModel, 'capabilities'> | undefined,
  name: string,
  mime?: string | null,
) {
  if (!isAudioNameOrMime(name, mime) || isSpecialBinaryName(name) || fileExtension(name) === '.silk') return false;
  return canSendNativeAudio(provider, model, name, mime) || canSendNativeAudio(provider, model, 'transfer.mp3', 'audio/mpeg');
}

export function isFastThinkingWhitelistDocument(name: string): boolean {
  if (isSpecialBinaryName(name)) return false;
  const extension = fileExtension(name);
  return (
    LOCAL_TEXT_EXTENSIONS.has(extension) ||
    WHITELIST_DOCUMENT_EXTENSIONS.has(extension)
  );
}

export type AttachmentBlockReason =
  | "unsupported"
  | "audio_needs_asr"
  | "document_not_ready"
  | null;

export function classifyNonAgentAttachment(options: {
  name: string;
  mime?: string | null;
  parseStatus?: string | null;
  asrAvailable: boolean;
  nativeAudio?: boolean;
  requireReady?: boolean;
}): { ok: boolean; reason: AttachmentBlockReason } {
  const {
    name,
    mime,
    parseStatus,
    asrAvailable,
    requireReady = false,
  } = options;
  if (isSpecialBinaryName(name)) return { ok: false, reason: "unsupported" };
  if (isImageNameOrMime(name, mime)) {
    return { ok: true, reason: null };
  }
  if (isAudioNameOrMime(name, mime)) {
    return options.nativeAudio || asrAvailable
      ? { ok: true, reason: null }
      : { ok: false, reason: "audio_needs_asr" };
  }
  // Only the server knows which video companion is available for this turn.
  if (isVideoNameOrMime(name, mime)) return { ok: true, reason: null };
  if (!isFastThinkingWhitelistDocument(name)) {
    return { ok: false, reason: "unsupported" };
  }
  if (requireReady && parseStatus !== "indexed") {
    return { ok: false, reason: "document_not_ready" };
  }
  return { ok: true, reason: null };
}

export function nonAgentAttachmentBlockedMessage(names: string[]): string {
  const uniqueNames = [...new Set(names.filter(Boolean))];
  const preview = uniqueNames.slice(0, 5).map((name) => `「${name}」`).join("、");
  const remainder = uniqueNames.length > 5 ? ` 等 ${uniqueNames.length} 个文件` : "";
  if (uniqueNames.length && uniqueNames.every((name) => AUDIO_EXTENSIONS.has(fileExtension(name)))) {
    return `当前模型无法直接读取${preview}${remainder}。请选择支持该音频格式的模型，或配置文件转写服务。`;
  }
  return `当前模式不支持以下附件：${preview}${remainder}。请切换到智能体模式，或者删除不受支持的文件后再发送。`;
}
