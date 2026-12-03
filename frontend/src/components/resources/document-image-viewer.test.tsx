import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useFileStreamUrl } from "@/hooks/use-file-stream-url";

import { DocumentImageViewer } from "./document-image-viewer";

vi.mock("@/hooks/use-file-stream-url", () => ({
  useFileStreamUrl: vi.fn(),
}));

const STAGE_RECT = {
  width: 1032,
  height: 632,
  top: 0,
  left: 0,
  right: 1032,
  bottom: 632,
  x: 0,
  y: 0,
  toJSON: () => ({}),
};

describe("DocumentImageViewer", () => {
  let originalGetBoundingClientRect: typeof HTMLElement.prototype.getBoundingClientRect;

  beforeEach(() => {
    originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList?.contains("file-image-stage")) {
        return STAGE_RECT as DOMRect;
      }
      return originalGetBoundingClientRect.call(this);
    };
  });

  afterEach(() => {
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    cleanup();
    vi.clearAllMocks();
  });

  it("measures stage and zooms image after async stream URL resolves", async () => {
    vi.mocked(useFileStreamUrl).mockReturnValue({
      source: "",
      failed: false,
      loading: true,
    });

    const { rerender } = render(<DocumentImageViewer alt="screenshot.png" fileId="file-1" />);
    expect(screen.getByRole("status")).toHaveTextContent("正在读取图片…");

    vi.mocked(useFileStreamUrl).mockReturnValue({
      source: "blob:preview-1",
      failed: false,
      loading: false,
    });
    rerender(<DocumentImageViewer alt="screenshot.png" fileId="file-1" />);

    const img = screen.getByRole("img", { name: "screenshot.png" }) as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 2000 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 1000 });
    fireEvent.load(img);

    // Stage 1032x632 minus 32px padding => 1000x600; 2:1 image fits to 1000x500.
    await waitFor(() => {
      expect(img.parentElement).toHaveAttribute("data-fitted", "true");
      expect(img).toHaveStyle({ width: "1000px", height: "500px" });
    });

    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(screen.getByText("125%")).toBeInTheDocument();
    expect(img).toHaveStyle({ width: "1250px", height: "625px" });

    fireEvent.click(screen.getByRole("button", { name: "缩小" }));
    fireEvent.click(screen.getByRole("button", { name: "缩小" }));
    expect(screen.getByText("75%")).toBeInTheDocument();
    expect(img).toHaveStyle({ width: "750px", height: "375px" });

    fireEvent.click(screen.getByRole("button", { name: "适应窗口" }));
    expect(screen.getByText("100%")).toBeInTheDocument();
    expect(img).toHaveStyle({ width: "1000px", height: "500px" });
  });

  it("supports Ctrl+wheel zooming without hijacking normal wheel scrolling", async () => {
    vi.mocked(useFileStreamUrl).mockReturnValue({
      source: "",
      failed: false,
      loading: false,
    });

    render(<DocumentImageViewer alt="diagram.png" url="blob:diagram" />);
    const img = screen.getByRole("img", { name: "diagram.png" }) as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 800 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 800 });
    fireEvent.load(img);

    // 1:1 image in 1000x600 stage fits to 600x600.
    await waitFor(() => {
      expect(img).toHaveStyle({ width: "600px", height: "600px" });
    });

    const stage = img.parentElement!;
    fireEvent.wheel(stage, { deltaY: -120 });
    expect(screen.getByText("100%")).toBeInTheDocument();

    fireEvent.wheel(stage, { ctrlKey: true, deltaY: -120, clientX: 500, clientY: 300 });
    expect(screen.getByText("125%")).toBeInTheDocument();
    expect(img).toHaveStyle({ width: "750px", height: "750px" });
  });

  it("enforces min and max zoom bounds", async () => {
    vi.mocked(useFileStreamUrl).mockReturnValue({
      source: "",
      failed: false,
      loading: false,
    });

    render(<DocumentImageViewer alt="bounds.png" url="blob:bounds" />);
    const zoomOut = screen.getByRole("button", { name: "缩小" });
    const zoomIn = screen.getByRole("button", { name: "放大" });

    for (let i = 0; i < 4; i++) fireEvent.click(zoomOut);
    expect(screen.getByText("25%")).toBeInTheDocument();
    expect(zoomOut).toBeDisabled();

    for (let i = 0; i < 20; i++) fireEvent.click(zoomIn);
    expect(screen.getByText("500%")).toBeInTheDocument();
    expect(zoomIn).toBeDisabled();
  });
});
