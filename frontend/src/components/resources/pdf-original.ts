import { tx } from "@/lib/i18n";
import { PREVIEW_MAX_READ_BYTES, PREVIEW_RANGE_BYTES, type SeekableFile } from "@/lib/seekable-file";

/** Explicit original-file actions may buffer a bounded copy; ordinary reading stays ranged. */
export async function readPdfOriginal(source: SeekableFile, signal: AbortSignal) {
  if (!Number.isSafeInteger(source.size) || source.size <= 0 || source.size > PREVIEW_MAX_READ_BYTES) {
    throw new Error(tx("此操作最多支持 64 MB，请使用资料库下载原文件", "This action supports up to 64 MB. Download larger originals from the library."));
  }
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let begin = 0; begin < source.size; begin += PREVIEW_RANGE_BYTES) {
    signal.throwIfAborted();
    const end = Math.min(source.size, begin + PREVIEW_RANGE_BYTES);
    const bytes = await source.read(begin, end, signal);
    if (bytes.length !== end - begin) throw new Error(tx("PDF 文件分段不完整，请重试", "The PDF range is incomplete. Please retry."));
    parts.push(new Uint8Array(bytes));
  }
  signal.throwIfAborted();
  return new Blob(parts, { type: "application/pdf" });
}
