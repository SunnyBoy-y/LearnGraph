import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PdfDocumentViewer } from "./document-previewers";

const pdf = vi.hoisted(() => ({
  defer: false,
  finish: [] as Array<() => void>,
  getDocument: vi.fn(),
  renderPage: vi.fn(),
  cleanup: vi.fn(),
}));

vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  GlobalWorkerOptions: {},
  getDocument: pdf.getDocument,
  TextLayer: class {
    render() { return Promise.resolve(); }
    cancel() {}
  },
}));

vi.mock("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.mjs" }));

describe("continuous PDF zoom", () => {
  beforeEach(() => {
    pdf.defer = false;
    pdf.finish = [];
    pdf.renderPage.mockClear();
    pdf.getDocument.mockReturnValue({
      destroy: async () => undefined,
      promise: Promise.resolve({
        loadingTask: { docId: 'zoom-fixture' },
        numPages: 30,
        getPage: async (number: number) => ({
          getViewport: ({ scale }: { scale: number }) => ({
            width: 600 * scale, height: 820 * scale, scale,
            convertToViewportPoint: (x: number, y: number) => [x, y],
          }),
          getAnnotations: async () => [{ id: "next-section", subtype: "Link", rect: [10, 10, 50, 30], dest: [24] }],
          streamTextContent: () => new ReadableStream({ start(controller) { controller.close(); } }),
          cleanup: pdf.cleanup,
          render: () => {
            pdf.renderPage(number);
            return {
              promise: pdf.defer ? new Promise<void>(resolve => pdf.finish.push(resolve)) : Promise.resolve(),
              cancel() {},
            };
          },
        }),
      }),
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
  });

  const blob = { arrayBuffer: async () => new ArrayBuffer(16) } as Blob;
  const viewer = (scale: number, pageNumber = 11) => (
    <PdfDocumentViewer blob={blob} continuous pageNumber={pageNumber} scale={scale} theme="paper" />
  );

  it("restores completed canvas, selectable text and links without rerendering after a long scroll", async () => {
    const { rerender } = render(viewer(1));
    const page = await screen.findByLabelText("PDF 第 11 页");
    await within(page).findByRole("button", { name: "跳转到文内引用" });
    // Let the sequential prefetch finish before asserting a completely warm return.
    await within(await screen.findByLabelText("PDF 第 10 页")).findByRole("button");
    const canvas = page.querySelector("canvas");
    const text = page.querySelector(".document-pdf-text-layer");
    rerender(viewer(1, 25));
    expect(page).not.toBeInTheDocument();
    pdf.defer = true;
    rerender(viewer(1));
    const restored = screen.getByLabelText("PDF 第 11 页");
    expect(restored.querySelector("canvas")).toBe(canvas);
    expect(restored.querySelector(".document-pdf-text-layer")).toBe(text);
    expect(within(restored).queryByRole("status")).toBeNull();
    expect(within(restored).getByRole("button", { name: "跳转到文内引用" })).toBeInTheDocument();
    await act(async () => {});
    expect(pdf.finish).toHaveLength(0);
    expect(pdf.renderPage.mock.calls.filter(([n]) => n === 11)).toHaveLength(1);
  });

  it("finishes the visible page before painting neighbors one at a time in scroll order", async () => {
    pdf.defer = true;
    render(viewer(1));
    await waitFor(() => expect(pdf.finish).toHaveLength(1));
    expect(pdf.renderPage.mock.calls).toEqual([[11]]);
    for (const n of [12, 13, 14, 10]) {
      await act(async () => pdf.finish.shift()!());
      await waitFor(() => expect(pdf.finish).toHaveLength(1));
      expect(pdf.renderPage).toHaveBeenLastCalledWith(n);
    }
    await act(async () => pdf.finish.shift()!());
    fireEvent.scroll(screen.getByLabelText("PDF 阅读区"), { target: { scrollTop: 840 * 5 } });
    await waitFor(() => expect(pdf.renderPage).toHaveBeenLastCalledWith(6));
    await act(async () => pdf.finish.shift()!());
    await waitFor(() => expect(pdf.renderPage).toHaveBeenLastCalledWith(5));
  });

  it("does not rewind a browser scroll that precedes the next scroll event", async () => {
    const { rerender } = render(viewer(1));
    const reader = await screen.findByLabelText("PDF 阅读区");
    reader.scrollTop = 19 * 840;
    rerender(<PdfDocumentViewer blob={blob} continuous pageNumber={11} scale={1} theme="paper" onVisiblePageChange={vi.fn()} />);
    expect(reader.scrollTop).toBe(19 * 840);
    fireEvent.scroll(reader);
    expect(await screen.findByLabelText("PDF 第 20 页")).toBeInTheDocument();
  });

  it("resizes a cached page after zoom and does not reuse it in another document", async () => {
    const { rerender } = render(viewer(1));
    const page = await screen.findByLabelText("PDF 第 11 页");
    await within(page).findByRole("button");
    const canvas = page.querySelector("canvas")!;
    rerender(viewer(1, 25));
    rerender(viewer(0.5));
    await waitFor(() => expect(canvas.width).toBe(300));
    rerender(viewer(0.5, 25));
    rerender(<PdfDocumentViewer blob={new Blob(["other"])} continuous pageNumber={11} scale={0.5} theme="paper" />);
    const other = await screen.findByLabelText("PDF 第 11 页");
    expect(other.querySelector("canvas")).not.toBe(canvas);
  });

  it("keeps the visible page mounted and readable during repeated deep-page zooms", async () => {
    const { rerender } = render(viewer(1));
    const reader = await screen.findByLabelText("PDF 阅读区");
    const page = await screen.findByLabelText("PDF 第 11 页");
    await waitFor(() => expect(within(page).queryByRole("status")).toBeNull());
    const canvas = page.querySelector("canvas");
    // Stay part-way through a page, not just at its start.
    fireEvent.scroll(reader, { target: { scrollTop: 8400 + 210 } });
    await act(() => new Promise(resolve => requestAnimationFrame(resolve)));
    pdf.defer = true;

    for (const scale of [0.85, 1.3, 0.35, 0.5, 1, 1.15]) {
      rerender(viewer(scale));
      expect(screen.getByLabelText("PDF 第 11 页")).toBe(page);
      expect(page.querySelector("canvas")).toBe(canvas);
      expect(within(page).queryByRole("status")).toBeNull();
      expect(reader.scrollTop).toBeCloseTo(10 * (820 * scale + 20) + 0.25 * (820 * scale + 20));
    }
    await act(async () => { pdf.finish.forEach(finish => finish()); });
    expect(pdf.getDocument).toHaveBeenCalledTimes(1);
  });

  it("still navigates to a different requested page after zooming", async () => {
    const { rerender } = render(viewer(1));
    await screen.findByLabelText("PDF 第 11 页");
    rerender(viewer(0.5));
    rerender(viewer(0.5, 25));
    const page = await screen.findByLabelText("PDF 第 25 页");
    await waitFor(() => expect(within(page).queryByRole("status")).toBeNull());
    expect(screen.getByLabelText("PDF 阅读区").scrollTop).toBe(24 * 430);
    expect(screen.queryByLabelText("PDF 第 11 页")).toBeNull();
  });

  it("anchors the latest scroll position when zoom arrives before the scroll frame", async () => {
    const { rerender } = render(viewer(1));
    const reader = await screen.findByLabelText("PDF 阅读区");
    const page = await screen.findByLabelText("PDF 第 11 页");
    await waitFor(() => expect(within(page).queryByRole("status")).toBeNull());
    fireEvent.scroll(reader, { target: { scrollTop: 8610 } });
    rerender(viewer(0.85));
    const anchoredTop = 10.25 * (820 * 0.85 + 20);
    expect(reader.scrollTop).toBeCloseTo(anchoredTop);
    await act(() => new Promise(resolve => requestAnimationFrame(resolve)));
    expect(reader.scrollTop).toBeCloseTo(anchoredTop);
    expect(screen.getByLabelText("PDF 第 11 页")).toBe(page);
  });

  it("keeps same-page citation jumps working after zooming", async () => {
    const { rerender } = render(viewer(1));
    await screen.findByLabelText("PDF 第 11 页");
    rerender(viewer(0.5));
    rerender(<PdfDocumentViewer blob={blob} continuous pageNumber={11} scale={0.5} theme="paper"
      jumpTo={{ rect: { x: 0, y: 0.5, width: 0.5, height: 0.1 } }} />);
    expect(screen.getByLabelText("PDF 阅读区").scrollTop).toBe(10 * 430 + 205);
    expect(screen.getByLabelText("PDF 第 11 页")).toBeInTheDocument();
  });

  it("preserves an internal link destination when zoom changes", async () => {
    const onVisiblePageChange = vi.fn();
    const linkedViewer = (scale: number) => <PdfDocumentViewer blob={blob} continuous pageNumber={11}
      scale={scale} theme="paper" onVisiblePageChange={onVisiblePageChange} />;
    const { rerender } = render(linkedViewer(1));
    const page = await screen.findByLabelText("PDF 第 11 页");
    fireEvent.click(await within(page).findByRole("button", { name: "跳转到文内引用" }));
    const target = await screen.findByLabelText("PDF 第 25 页");
    await waitFor(() => expect(within(target).queryByRole("status")).toBeNull());
    expect(onVisiblePageChange).toHaveBeenCalledExactlyOnceWith(25);
    rerender(linkedViewer(0.5));
    expect(screen.getByLabelText("PDF 第 25 页")).toBe(target);
    expect(screen.getByLabelText("PDF 阅读区").scrollTop).toBe(24 * 430);
  });
});
