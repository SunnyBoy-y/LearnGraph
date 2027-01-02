import { describe, expect, it, vi } from "vitest";
import { readFileRange } from "@/api/files";
import { blobFileSource, remoteFileSource, remotePdfSource, PREVIEW_MAX_READ_BYTES, PREVIEW_RANGE_BYTES } from "./seekable-file";

vi.mock("@/api/files", () => ({ readFileRange: vi.fn() }));

describe("seekable preview sources", () => {
  it("reads PDF chunks once and reauthorizes before reusing them on reopen", async () => {
    const read = vi.mocked(readFileRange).mockReset();
    const size = PREVIEW_RANGE_BYTES + 10;
    read.mockImplementation(async (_id, begin, end) => ({
      data: new Uint8Array(end - begin).fill(42), size, etag: '"version-a"',
    }));
    const controller = new AbortController();
    const file = await remotePdfSource("book", controller.signal);
    const delivered = await file.read(0, size);
    delivered.fill(0);
    controller.abort();
    const reopened = await remotePdfSource("book", new AbortController().signal);
    expect(await reopened.read(0, size)).toEqual(new Uint8Array(size).fill(42));
    expect(read.mock.calls.map(([, a, b]) => [a, b])).toEqual([[0, PREVIEW_RANGE_BYTES], [PREVIEW_RANGE_BYTES, size], [0, 1]]);
    read.mockRejectedValueOnce(new Error("forbidden"));
    await expect(remotePdfSource("book", new AbortController().signal)).rejects.toThrow("forbidden");
    read.mockClear();
  });

  it("rejects mixed versions and drops old PDF bytes even when the length is unchanged", async () => {
    const read = vi.mocked(readFileRange).mockReset();
    const size = PREVIEW_RANGE_BYTES * 2;
    let version = 1;
    read.mockImplementation(async (_id, begin, end) => ({
      data: new Uint8Array(end - begin).fill(version), size, etag: `"v${version}"`,
    }));
    const signal = new AbortController().signal;
    const file = await remotePdfSource("changing", signal);
    version++;
    await expect(file.read(size - 1, size)).rejects.toThrow("文件内容已变化");
    const reopened = await remotePdfSource("changing", signal);
    expect([...await reopened.read(0, 3)]).toEqual([2, 2, 2]);
    read.mockClear();
  });

  it.each([undefined, 'W/"weak"'])("does not share PDF bytes without a strong validator: %s", async (etag) => {
    const read = vi.mocked(readFileRange).mockReset();
    const signal = new AbortController().signal;
    read.mockResolvedValue({ size: 2, data: new Uint8Array([1, 2]), etag });
    await remotePdfSource("unversioned", signal);
    await remotePdfSource("unversioned", signal);
    expect(read.mock.calls.map(([, , end]) => end)).toEqual([PREVIEW_RANGE_BYTES, PREVIEW_RANGE_BYTES]);
    read.mockClear();
  });
  it("only reads the requested slice of a local file", async () => {
    const slice = vi.fn(() => ({ arrayBuffer: async () => new Uint8Array([1, 2]).buffer }));
    const source = blobFileSource({ size: 512 * 1024 * 1024, slice } as unknown as Blob);
    expect([...await source.read(1024, 1026)]).toEqual([1, 2]);
    expect(slice).toHaveBeenCalledExactlyOnceWith(1024, 1026);
  });
  it("uses small ranges, reuses the prefix and aborts with the reader", async () => {
    vi.mocked(readFileRange).mockImplementation(async (_id, begin, end) => ({ data: new Uint8Array(end - begin), size: 512 * 1024 * 1024 }));
    const controller = new AbortController();
    const source = await remoteFileSource("big", controller.signal);
    await source.read(0, 64);
    expect(readFileRange).toHaveBeenCalledTimes(1);
    await source.read(1024 * 1024, 2 * 1024 * 1024);
    expect(vi.mocked(readFileRange).mock.calls.every(([, begin, end]) => end - begin <= PREVIEW_RANGE_BYTES)).toBe(true);
    controller.abort();
    await expect(source.read(0, 64)).rejects.toThrow("已取消");
  });

  it("reads segments larger than 8 MB with bounded range concurrency", async () => {
    const size = 128 * 1024 * 1024;
    let inFlight = 0;
    let maxInFlight = 0;
    vi.mocked(readFileRange).mockReset();
    vi.mocked(readFileRange).mockImplementation(async (_id, begin, end) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      const data = new Uint8Array(end - begin);
      data[0] = (begin / PREVIEW_RANGE_BYTES) & 0xff;
      inFlight -= 1;
      return { data, size };
    });
    const source = await remoteFileSource("large-pdf", new AbortController().signal);
    const tenMb = 10 * 1024 * 1024;
    const bytes = await source.read(PREVIEW_RANGE_BYTES, PREVIEW_RANGE_BYTES + tenMb);
    expect(bytes.length).toBe(tenMb);
    expect(bytes[0]).toBe(1);
    expect(bytes[PREVIEW_RANGE_BYTES]).toBe(2);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(vi.mocked(readFileRange).mock.calls.every(([, begin, end]) => end - begin <= PREVIEW_RANGE_BYTES)).toBe(true);
  });

  it("separates invalid ranges from reads above PREVIEW_MAX_READ_BYTES", async () => {
    const slice = vi.fn(() => ({ arrayBuffer: async () => new Uint8Array(0).buffer }));
    const source = blobFileSource({ size: PREVIEW_MAX_READ_BYTES + 1024, slice } as unknown as Blob);
    await expect(source.read(0, PREVIEW_MAX_READ_BYTES + 1)).rejects.toThrow("64 MB");
    await expect(source.read(0, source.size + 1)).rejects.toThrow("文件分段范围无效");
    await expect(source.read(10, 5)).rejects.toThrow("文件分段范围无效");
  });
});
