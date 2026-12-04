import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { InlineContent } from "./inline-content";
import { MagicCardHost } from "./magic-card-host";

const html = '<h2>内容自己的标题</h2><button type="button">交互控件</button>';

describe("Inline HTML presentation", () => {
  it("keeps the reading position when embedded content above it changes height", () => {
    let report = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { report = callback; }
      observe() {}
      disconnect() {}
    });
    try {
      const view = render(<main className="chat-canvas-page"><div data-conversation-scroll style={{ overflowY: "auto" }}><InlineContent title="示意图"><div>内容</div></InlineContent></div></main>);
      const scroll = view.container.querySelector<HTMLElement>("[data-conversation-scroll]")!;
      const stage = view.container.querySelector<HTMLElement>(".inline-content__stage")!;
      scroll.scrollTop = 500;
      Object.defineProperty(stage, "offsetHeight", { value: 120, configurable: true });
      vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -300, 100, 120));
      report();
      expect(scroll.scrollTop).toBe(620);
      Object.defineProperty(stage, "offsetHeight", { value: 180 });
      vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 100, 180));
      report();
      expect(scroll.scrollTop).toBe(620);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("opens Workspace Mode without replacing the iframe or changing its sandbox", () => {
    const view = render(<main className="workspace-main"><MagicCardHost displayMode="inline" data={{ title: "学习面板", preview_html: html }} /></main>);
    const frame = screen.getByTitle("学习面板 动态预览");
    const wrapper = frame.parentElement!;
    Object.defineProperty(wrapper, "showPopover", { value: vi.fn(() => { wrapper.style.display = "flex"; }) });
    Object.defineProperty(wrapper, "hidePopover", { value: vi.fn(() => { wrapper.style.removeProperty("display"); }) });
    Object.defineProperty(wrapper, "offsetHeight", { value: 320 });
    expect(view.container.querySelector("[data-preview-header]")).toBeNull();
    expect(screen.queryByText("暂停运行")).not.toBeInTheDocument();
    expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-pointer-lock");

    fireEvent.click(screen.getByRole("button", { name: "放大预览 学习面板" }));
    expect(screen.getByTitle("学习面板 动态预览")).toBe(frame);
    expect(wrapper).toHaveClass("fullscreen-preview--expanded");
    expect(wrapper.nextElementSibling).toHaveStyle({ height: "320px" });
    expect(view.container.querySelector("[data-preview-header]")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "退出 学习面板 放大预览" }));
    expect(screen.getByTitle("学习面板 动态预览")).toBe(frame);
    expect(view.container.querySelector("[data-preview-header]")).toBeNull();
  });

  it("puts declared runtime controls in More and opens source as inert text without replacing the iframe", async () => {
    render(<MagicCardHost displayMode="artifact" data={{ title: "学习面板", preview_html: html, capabilities: { pause: true } }} />);
    const frame = screen.getByTitle("学习面板 动态预览");
    fireEvent.keyDown(screen.getByRole("button", { name: "更多操作：学习面板" }), { key: "Enter" });
    expect(await screen.findByRole("menuitem", { name: "暂停运行" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "源码" }));
    expect(screen.getByRole("dialog", { name: "学习面板 · 源码" })).toHaveTextContent(html);
    expect(screen.getByTitle("学习面板 动态预览")).toBe(frame);
  });
});
