import { readFileRange, readPdfPrefix } from "@/api/files";
import { readDocumentBytes } from "./document-text";
import { PDF_PREFIX_LIMIT, readByteRange } from "./byte-range";

export const PREVIEW_BUFFER_LIMIT = 16 * 1024 * 1024;
export const PREVIEW_RANGE_BYTES = 256 * 1024;
export const PREVIEW_MAX_READ_BYTES = 64 * 1024 * 1024;
const PREVIEW_RANGE_CONCURRENCY = 4;
const PREVIEW_CACHE_MAX_CHUNKS = 32; // Up to 8 MiB per opened remote file source.

export interface SeekableFile {
  size: number;
  buffered?: boolean;
  read: (begin: number, end: number, signal?: AbortSignal) => Promise<Uint8Array>;
}

export function blobFileSource(blob: Blob): SeekableFile {
  return {
    size: blob.size,
    async read(begin, end, signal) {
      validateRead(begin, end, blob.size);
      const result = new Uint8Array(end - begin);
      for (let offset = begin; offset < end; offset += PREVIEW_RANGE_BYTES) {
        if (signal?.aborted) throw new DOMException("已取消文件读取", "AbortError");
        const part = new Uint8Array(await readDocumentBytes(blob.slice(offset, Math.min(end, offset + PREVIEW_RANGE_BYTES))));
        result.set(part, offset - begin);
      }
      return result;
    },
  };
}

function validateRead(begin: number, end: number, size: number) {
  if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end > size || end < begin) {
    throw new Error("文件分段范围无效");
  }
  if (end - begin > PREVIEW_MAX_READ_BYTES) {
    throw new Error(`单次读取分段超过 ${Math.round(PREVIEW_MAX_READ_BYTES / (1024 * 1024))} MB 限制，请下载后查看。`);
  }
}

export async function remoteFileSource(fileId: string, signal: AbortSignal, officePreview = false): Promise<SeekableFile> {
  return rangedSource((begin, end, rangeSignal) => readFileRange(fileId, begin, end, { signal: rangeSignal }, officePreview), signal);
}

type RangeResult = { data: Uint8Array; size: number; etag?: string };
type ChunkCache = Map<number, Uint8Array>;
const recentPdfs = new Map<string, { etag: string; size: number; chunks: ChunkCache; full?: Uint8Array }>();

export async function remotePdfSource(fileId: string, signal: AbortSignal, sizeHint?: number): Promise<SeekableFile> {
  const load = (begin: number, end: number, rangeSignal: AbortSignal) =>
    readFileRange(fileId, begin, end, { signal: rangeSignal });
  const previous = recentPdfs.get(fileId);
  // Always reauthorize against /content before reusing bytes, even on a tab
  // switch. Only a strong validator from the server can identify this version.
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  const small = sizeHint && sizeHint > 0 && sizeHint <= PDF_PREFIX_LIMIT && !connection?.saveData;
  const initial = !previous && small ? await readPdfPrefix(fileId, signal)
    : await load(0, previous ? 1 : PREVIEW_RANGE_BYTES, signal);
  signal.throwIfAborted();
  const { etag, size } = initial;
  const match = previous && previous.etag === etag && previous.size === size ? previous : undefined;
  const chunks = match?.chunks ?? new Map<number, Uint8Array>();
  const full = match?.full ?? (initial.data.length === size ? initial.data : undefined);
  // A stale size hint may have yielded a prefix of a much larger file.
  if (!full && initial.data.length >= PREVIEW_RANGE_BYTES) {
    for (let start = 0; start < initial.data.length; start += PREVIEW_RANGE_BYTES) {
      chunks.set(start / PREVIEW_RANGE_BYTES, initial.data.slice(start, start + PREVIEW_RANGE_BYTES));
    }
  }
  recentPdfs.delete(fileId);
  if (etag && /^"[^"]+"$/.test(etag)) {
    recentPdfs.set(fileId, { etag, size, chunks, full });
    // Keep at most two remote PDFs (16 MiB total) in this tab, never on disk.
    if (recentPdfs.size > 2) recentPdfs.delete(recentPdfs.keys().next().value!);
  }
  return rangedSource(load, signal, full ? { ...initial, data: full } : initial, chunks);
}

/** URL-only pending attachments still use ranges, including disk-backed blob URLs. */
export async function urlFileSource(url: string, signal: AbortSignal): Promise<SeekableFile> {
  if (url.startsWith("data:")) {
    if (url.length > PREVIEW_BUFFER_LIMIT) throw new Error("内嵌附件超过读取限制，请重新选择原文件。");
    return blobFileSource(await (await fetch(url, { signal })).blob());
  }
  return rangedSource(async (begin, end, rangeSignal) => readByteRange(await fetch(url, {
    signal: rangeSignal, headers: { Range: `bytes=${begin}-${end - 1}` },
  }), begin, end), signal);
}

async function rangedSource(
  load: (begin: number, end: number, signal: AbortSignal) => Promise<RangeResult>,
  signal: AbortSignal,
  prefix?: RangeResult,
  chunkCache: ChunkCache = new Map(),
): Promise<SeekableFile> {
  const initial = prefix ?? await load(0, 64 * 1024, signal);
  const touchCache = (index: number, data: Uint8Array) => {
    if (chunkCache.has(index)) chunkCache.delete(index);
    chunkCache.set(index, data);
    if (chunkCache.size > PREVIEW_CACHE_MAX_CHUNKS) {
      const oldest = chunkCache.keys().next().value;
      if (oldest !== undefined) chunkCache.delete(oldest);
    }
  };
  const readCachedChunk = async (chunkIndex: number, controller: AbortController): Promise<Uint8Array> => {
    const chunkStart = chunkIndex * PREVIEW_RANGE_BYTES;
    const chunkEnd = Math.min(initial.size, chunkStart + PREVIEW_RANGE_BYTES);
    if (chunkEnd <= initial.data.length) {
      return initial.data.subarray(chunkStart, chunkEnd);
    }
    const cached = chunkCache.get(chunkIndex);
    if (cached) {
      touchCache(chunkIndex, cached);
      return cached;
    }
    const response = await load(chunkStart, chunkEnd, controller.signal);
    if (prefix?.etag && response.etag !== prefix.etag) throw new Error("文件内容已变化，请刷新预览。");
    if (response.size !== initial.size) throw new Error("文件大小发生变化，请重新打开预览");
    const part = response.data;
    if (part.length !== chunkEnd - chunkStart) throw new Error("文件分段长度发生变化，请重新打开预览");
    touchCache(chunkIndex, part);
    return part;
  };
  return {
    size: initial.size,
    buffered: initial.data.length === initial.size,
    async read(begin, end, requestSignal) {
      if (signal.aborted || requestSignal?.aborted) throw new DOMException("已取消文件读取", "AbortError");
      validateRead(begin, end, initial.size);
      if (end <= initial.data.length) return initial.data.slice(begin, end);
      if (begin === end) return new Uint8Array(0);
      const result = new Uint8Array(end - begin);
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      requestSignal?.addEventListener("abort", abort, { once: true });
      try {
        const firstChunk = Math.floor(begin / PREVIEW_RANGE_BYTES);
        const lastChunk = Math.floor((end - 1) / PREVIEW_RANGE_BYTES);
        const chunkIndices: number[] = [];
        for (let idx = firstChunk; idx <= lastChunk; idx++) {
          chunkIndices.push(idx);
        }
        let cursor = 0;
        const worker = async () => {
          for (;;) {
            if (controller.signal.aborted) throw new DOMException("已取消文件读取", "AbortError");
            const chunkIndex = chunkIndices[cursor++];
            if (chunkIndex === undefined) return;
            const part = await readCachedChunk(chunkIndex, controller);
            const chunkStart = chunkIndex * PREVIEW_RANGE_BYTES;
            const sliceStart = Math.max(0, begin - chunkStart);
            const sliceEnd = Math.min(part.length, end - chunkStart);
            result.set(part.subarray(sliceStart, sliceEnd), chunkStart + sliceStart - begin);
          }
        };
        const workerCount = Math.min(PREVIEW_RANGE_CONCURRENCY, chunkIndices.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker())).catch((error: unknown) => {
          controller.abort();
          throw error;
        });
        return result;
      } finally {
        signal.removeEventListener("abort", abort);
        requestSignal?.removeEventListener("abort", abort);
      }
    },
  };
}
