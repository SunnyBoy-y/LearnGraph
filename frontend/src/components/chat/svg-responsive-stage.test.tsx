import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  computeSvgReadability,
  extractSvgMetricsFromMarkup,
  extractSvgMetricsFromTree,
  SVG_MIN_READABLE_FONT_PX,
} from "./svg-readability";
import { SvgResponsiveStage } from "./svg-responsive-stage";
import { SVGBlock } from "./svg-block";
import { SvgIllustration } from "./svg-illustration";
import { ImageLightbox } from "./image-lightbox";

const TWO_COL_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 300">
  <rect x="0" y="0" width="800" height="300" rx="16" fill="#f8fafc"/>
  <text x="400" y="42" font-size="20" text-anchor="middle">两条值得留意的国内风向</text>
  <text x="64" y="102" font-size="16">1. 高校“无手机自习室”走红</text>
  <text x="120" y="160" font-size="14">主动隔绝手机</text>
  <text x="290" y="160" font-size="14">找回深度专注</text>
  <text x="64" y="232" font-size="13">信息过载下，物理隔离正成为新刚需</text>
  <text x="444" y="102" font-size="16">2. 高交会 AI 转向“场景落地”</text>
  <text x="500" y="160" font-size="14">技术迭代升级</text>
  <text x="670" y="160" font-size="14">真实场景应用</text>
  <text x="444" y="232" font-size="13">从拼参数展示走向产业端实际可用</text>
</svg>`;

const GEOMETRY_ONLY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 300">
  <circle cx="200" cy="150" r="80" fill="#dbeafe"/>
  <rect x="420" y="70" width="240" height="160" rx="12" fill="#dcfce7"/>
</svg>`;

describe("svg-readability calculations across container widths", () => {
  const metrics = extractSvgMetricsFromMarkup(TWO_COL_SVG);

  it("detects constrained readability on narrow containers and relaxes on wide containers", () => {
    expect(metrics).not.toBeNull();
    expect(metrics?.hasText).toBe(true);
    expect(metrics?.viewBox).toEqual({ x: 0, y: 0, width: 800, height: 300 });

    // 20th-percentile font size of [13, 13, 14, 14, 14, 14, 16, 16, 20] is 13px.
    // minReadableWidth = ceil(800 * (11 / 13)) = 677px.
    const widths = [280, 360, 450, 600, 800, 1200];
    const results = widths.map((w) => ({
      width: w,
      readability: computeSvgReadability(metrics, w)!,
    }));

    for (const { width, readability } of results) {
      if (width <= 600) {
        expect(readability.isConstrained).toBe(true);
        expect(readability.minReadableWidth).toBeGreaterThan(width);
        expect(
          (readability.effectiveFontSize! * readability.minReadableWidth) /
            readability.viewBoxWidth,
        ).toBeGreaterThanOrEqual(SVG_MIN_READABLE_FONT_PX);
      } else {
        expect(readability.isConstrained).toBe(false);
      }
    }
  });

  it("does not force horizontal scrolling for text-free vector graphics", () => {
    const shapeMetrics = extractSvgMetricsFromMarkup(GEOMETRY_ONLY_SVG);
    expect(shapeMetrics?.hasText).toBe(false);
    for (const width of [280, 360, 450, 600, 800, 1200]) {
      const res = computeSvgReadability(shapeMetrics, width);
      expect(res?.isConstrained).toBe(false);
    }
  });

  it("inherits font-size from parent groups in sanitized trees", () => {
    const treeMetrics = extractSvgMetricsFromTree("0 0 800 300", [
      {
        tag: "g",
        attrs: { fontSize: "12" },
        children: [{ tag: "text", attrs: {}, text: ["继承字号标签"] }],
      },
    ]);
    expect(treeMetrics?.fontSizes).toEqual([12]);
    expect(computeSvgReadability(treeMetrics, 360)?.isConstrained).toBe(true);
  });

  it("parses inherited group font-size and inline style font-size from raw SVG markup", () => {
    const markup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 300">
      <g font-size="12">
        <text x="20" y="40">继承字号</text>
        <text x="20" y="80" style="fill: #111; font-size: 13px;">样式字号</text>
      </g>
    </svg>`;
    const parsed = extractSvgMetricsFromMarkup(markup);
    expect(parsed?.fontSizes).toEqual([12, 13]);
    expect(computeSvgReadability(parsed, 360)?.isConstrained).toBe(true);
  });
});

describe("SvgResponsiveStage container responsiveness and viewer interactions", () => {
  let mockWidth = 360;
  const resizeCallbacks: ResizeObserverCallback[] = [];
  const OriginalRO = globalThis.ResizeObserver;

  beforeEach(() => {
    mockWidth = 360;
    resizeCallbacks.length = 0;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => mockWidth);
    globalThis.ResizeObserver = class {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.ResizeObserver = OriginalRO;
  });

  const setContainerWidth = (width: number) => {
    mockWidth = width;
    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
    });
  };

  it("adapts across 280px, 360px, 450px, 600px, 800px, and 1200px containers", () => {
    const metrics = extractSvgMetricsFromMarkup(TWO_COL_SVG);
    const { container } = render(
      <SvgResponsiveStage label="趋势对比" metrics={metrics} onOpenViewer={() => {}}>
        <svg viewBox="0 0 800 300" />
      </SvgResponsiveStage>,
    );
    const root = container.querySelector(".svg-responsive") as HTMLElement;
    const canvas = container.querySelector(".svg-responsive__canvas") as HTMLElement;

    for (const width of [280, 360, 450, 600]) {
      setContainerWidth(width);
      expect(root).toHaveAttribute("data-constrained", "true");
      expect(root).toHaveAttribute("data-mode", "readable");
      expect(root).toHaveAttribute("data-scrollable", "true");
      expect(parseInt(canvas.style.width, 10)).toBeGreaterThan(width);
    }

    for (const width of [800, 1200]) {
      setContainerWidth(width);
      expect(root).not.toHaveAttribute("data-constrained");
      expect(root).toHaveAttribute("data-mode", "fit");
      expect(root).not.toHaveAttribute("data-scrollable");
      expect(canvas.style.width).toBe("");
    }
  });

  it("stays in fit mode during streaming to avoid layout jitter, then adapts on settle", () => {
    mockWidth = 360;
    const metrics = extractSvgMetricsFromMarkup(TWO_COL_SVG);
    const { container, rerender } = render(
      <SvgResponsiveStage label="流式图" metrics={metrics} streaming>
        <svg viewBox="0 0 800 300" />
      </SvgResponsiveStage>,
    );
    const root = container.querySelector(".svg-responsive") as HTMLElement;
    expect(root).toHaveAttribute("data-mode", "fit");
    expect(root).not.toHaveAttribute("data-scrollable");
    expect(screen.queryByRole("group", { name: "流式图 视图控制" })).toBeNull();

    rerender(
      <SvgResponsiveStage label="流式图" metrics={metrics} streaming={false}>
        <svg viewBox="0 0 800 300" />
      </SvgResponsiveStage>,
    );
    expect(root).toHaveAttribute("data-mode", "readable");
    expect(root).toHaveAttribute("data-scrollable", "true");
    expect(screen.getByRole("group", { name: "流式图 视图控制" })).toBeInTheDocument();
  });

  it("supports toggling fit/readable, zooming, resetting, and opening the viewer", () => {
    mockWidth = 360;
    const onOpenViewer = vi.fn();
    const metrics = extractSvgMetricsFromMarkup(TWO_COL_SVG);
    const { container } = render(
      <SvgResponsiveStage label="系统架构图" metrics={metrics} onOpenViewer={onOpenViewer}>
        <svg viewBox="0 0 800 300" />
      </SvgResponsiveStage>,
    );
    const root = container.querySelector(".svg-responsive") as HTMLElement;
    const canvas = container.querySelector(".svg-responsive__canvas") as HTMLElement;
    const initialWidth = parseInt(canvas.style.width, 10);

    // Zoom in
    fireEvent.click(screen.getByRole("button", { name: "放大图形" }));
    expect(parseInt(canvas.style.width, 10)).toBeGreaterThan(initialWidth);
    expect(screen.getByText("125%")).toBeInTheDocument();

    // Reset to default readable ratio
    fireEvent.click(screen.getByRole("button", { name: "恢复默认比例" }));
    expect(parseInt(canvas.style.width, 10)).toBe(initialWidth);
    expect(screen.getByText("可读")).toBeInTheDocument();

    // Toggle to fit container width
    fireEvent.click(screen.getByRole("button", { name: "适应容器宽度" }));
    expect(root).toHaveAttribute("data-mode", "fit");
    expect(canvas.style.width).toBe("");

    // Open full viewer
    fireEvent.click(screen.getByRole("button", { name: "放大查看 系统架构图" }));
    expect(onOpenViewer).toHaveBeenCalledTimes(1);
  });

  it("wires SVGBlock and SvgIllustration into responsive readability mode", () => {
    mockWidth = 320;
    const nodes = [
      { id: "bg", tag: "rect", attrs: { width: "800", height: "300" }, text: "" },
      { id: "t1", tag: "text", attrs: { x: "40", y: "60", "font-size": "13" }, text: "示例标签" },
    ];
    const { container: blockContainer } = render(
      <SVGBlock label="原生图" nodes={nodes} viewBox="0 0 800 300" />,
    );
    expect(blockContainer.querySelector(".svg-responsive")).toHaveAttribute("data-mode", "readable");

    const { container: illusContainer } = render(
      <SvgIllustration alt="插图" label="趋势图" svg={TWO_COL_SVG} variant="node" />,
    );
    expect(illusContainer.querySelector(".svg-responsive")).toHaveAttribute("data-mode", "readable");
  });

  it("exposes fit-to-container and 1:1 controls in SVG canvas lightbox mode", () => {
    Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", {
      configurable: true,
      get: () => 1600,
    });
    Object.defineProperty(HTMLImageElement.prototype, "naturalHeight", {
      configurable: true,
      get: () => 600,
    });
    try {
      render(
        <ImageLightbox
          alt="架构图"
          dialogTitle="架构图"
          onOpenChange={() => {}}
          open
          src="data:image/svg+xml;charset=utf-8,%3Csvg%20viewBox%3D%220%200%201600%20600%22%3E%3C/svg%3E"
          surfaceTone="canvas"
        />,
      );
      const img = screen.getByAltText("架构图");
      fireEvent.load(img);
      expect(screen.getByRole("button", { name: "重置缩放" })).toHaveTextContent("适应容器");
      const nativeBtn = screen.getByRole("button", { name: "原始比例" });
      expect(nativeBtn).toBeEnabled();
      fireEvent.click(nativeBtn);
      expect(screen.getByRole("button", { name: "重置缩放" })).toBeEnabled();
    } finally {
      delete (HTMLImageElement.prototype as unknown as Record<string, unknown>).naturalWidth;
      delete (HTMLImageElement.prototype as unknown as Record<string, unknown>).naturalHeight;
    }
  });
});
