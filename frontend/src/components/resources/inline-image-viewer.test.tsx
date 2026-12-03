import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BlobImage } from "./document-previewers";
import { FilePreviewCanvas } from "./file-preview";
import { InlineImageViewer } from "./inline-image-viewer";

function setSurfaceSize(surface: HTMLElement, width: number, height: number) {
  Object.defineProperty(surface, "clientWidth", { configurable: true, value: width });
  Object.defineProperty(surface, "clientHeight", { configurable: true, value: height });
}

function setStageRect(stage: HTMLElement, width: number, height: number) {
  Object.defineProperty(stage, "offsetWidth", { configurable: true, value: width });
  Object.defineProperty(stage, "offsetHeight", { configurable: true, value: height });
  stage.getBoundingClientRect = () =>
    ({
      left: 100,
      top: 100,
      width,
      height,
      right: 100 + width,
      bottom: 100 + height,
      x: 100,
      y: 100,
      toJSON: () => ({}),
    }) as DOMRect;
}

describe("InlineImageViewer · 资料库框内滚轮缩放与多格式支持", () => {
  beforeEach(() => {
    if (typeof URL.createObjectURL !== "function") {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: vi.fn(() => "blob:mock-inline-image"),
      });
    }
    if (typeof URL.revokeObjectURL !== "function") {
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
    }
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("supports direct mouse wheel zooming, toolbar zoom, and reset for PNG images", async () => {
    const { container } = render(
      <InlineImageViewer alt="screenshot.png" src="blob:png-1" />,
    );
    const surface = container.querySelector(".inline-image-viewer__surface") as HTMLElement;
    const stage = container.querySelector(".inline-image-viewer__stage") as HTMLElement;
    const img = screen.getByRole("img", { name: "screenshot.png" }) as HTMLImageElement;

    setSurfaceSize(surface, 832, 632);
    setStageRect(stage, 800, 400);
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 1600 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 800 });
    fireEvent.load(img);

    await waitFor(() => {
      expect(img).toHaveStyle({ width: "800px", height: "400px" });
    });

    const wheelEvent = new WheelEvent("wheel", {
      deltaY: -120,
      clientX: 500,
      clientY: 300,
      bubbles: true,
      cancelable: true,
    });
    surface.dispatchEvent(wheelEvent);

    expect(wheelEvent.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(screen.getByLabelText(/当前缩放/)).not.toHaveTextContent("100%");
    });

    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    fireEvent.click(screen.getByRole("button", { name: "重置缩放" }));
    expect(screen.getByLabelText("当前缩放 100%")).toBeInTheDocument();
  });

  it("uses canvas tone and exposes 1:1 native scale for SVG files", async () => {
    const svgBlob = new Blob(
      ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 800"></svg>'],
      { type: "image/svg+xml" },
    );
    const { container } = render(
      <FilePreviewCanvas blob={svgBlob} filename="architecture.svg" imageInteractive mimeType="image/svg+xml" />,
    );

    const canvas = container.querySelector(".file-preview-canvas") as HTMLElement;
    expect(canvas).toHaveAttribute("data-preview-kind", "image");
    expect(canvas).toHaveAttribute("data-image-interactive", "true");

    const surface = container.querySelector(".inline-image-viewer__surface") as HTMLElement;
    const stage = container.querySelector(".inline-image-viewer__stage") as HTMLElement;
    const img = await screen.findByRole("img", { name: "architecture.svg" }) as HTMLImageElement;

    expect(stage).toHaveAttribute("data-surface-tone", "canvas");
    setSurfaceSize(surface, 832, 632);
    setStageRect(stage, 800, 400);
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 1600 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 800 });
    fireEvent.load(img);

    const nativeButton = await screen.findByRole("button", { name: "原始比例" });
    fireEvent.click(nativeButton);
    expect(screen.getByLabelText("当前缩放 200%")).toBeInTheDocument();
  });

  it("supports drag panning when zoomed and opening fullscreen lightbox", async () => {
    const webpBlob = new Blob([new Uint8Array([82, 73, 70, 70])], { type: "image/webp" });
    const { container } = render(
      <BlobImage alt="diagram.webp" blob={webpBlob} interactive />,
    );

    const surface = container.querySelector(".inline-image-viewer__surface") as HTMLElement;
    const stage = container.querySelector(".inline-image-viewer__stage") as HTMLElement;
    setSurfaceSize(surface, 600, 500);
    setStageRect(stage, 500, 400);

    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));

    fireEvent.pointerDown(surface, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 200, clientY: 200 });
    fireEvent.pointerMove(surface, { pointerId: 1, pointerType: "mouse", clientX: 240, clientY: 220 });
    fireEvent.pointerUp(surface, { pointerId: 1, pointerType: "mouse", clientX: 240, clientY: 220 });

    expect(stage.style.transform).toContain("translate(40px, 20px)");

    fireEvent.click(screen.getByRole("button", { name: "全屏查看" }));
    expect(await screen.findByRole("dialog")).toHaveClass("chat-image-lightbox");
  });
});
