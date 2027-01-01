import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StreamUI } from "./stream-ui";

const graph = { protocol: "suip/0.1", component: "graph", block_id: "canvas-regression", revision: 0, state: "streaming", props: { title: "架构图", description: "参考说明", background: "warm" }, nodes: [], edges: [] };
const updated = { ...graph, revision: 1, state: "completed", nodes: [{ id: "root", label: "数据分析" }, { id: "branch", label: "分支" }], edges: [{ id: "edge", source: "root", target: "branch" }] };
const open = () => userEvent.setup().click(screen.getByRole("button", { name: "放大预览 架构图" }));

describe("inline graph and expanded workspace", () => {
  afterEach(() => {
    Reflect.deleteProperty(document, "fullscreenElement");
    Reflect.deleteProperty(document, "exitFullscreen");
  });

  it("opens only the graph and retains node, camera and workspace state on exit and streaming updates", async () => {
    let current: Element | null = null;
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => current });
    const exit = vi.fn(async () => { current = null; document.dispatchEvent(new Event("fullscreenchange")); });
    Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit });
    const { container, rerender } = render(<StreamUI data={graph} partId="graph-native-fullscreen" />);
    const workspace = container.querySelector(".visualization-frame__workspace");
    const request = vi.fn(async () => { current = workspace; document.dispatchEvent(new Event("fullscreenchange")); });
    Object.defineProperty(workspace, "requestFullscreen", { value: request });
    expect(screen.queryByLabelText("查找节点")).toBeNull();
    expect(screen.queryByText("参考说明")).toBeNull();
    await open();
    expect(request).toHaveBeenCalledOnce();
    expect(current).toBe(workspace);
    fireEvent.change(screen.getByLabelText("图谱缩放"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("画布底色"), { target: { value: "dark" } });
    rerender(<StreamUI data={updated} partId="graph-native-fullscreen" />);
    expect(screen.getByRole("button", { name: "数据分析" })).toBeInTheDocument();
    expect(container.querySelector("[data-background]")).toHaveAttribute("data-background", "dark");
    expect(screen.getByLabelText("图谱缩放")).toHaveValue("2");
    await userEvent.setup().click(screen.getByRole("button", { name: "退出 架构图 放大预览" }));
    expect(exit).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("查找节点")).toBeNull();
    expect(container.querySelector("[data-graph-camera]")?.getAttribute("transform")).toContain("scale(2)");
    await open();
    current = null;
    fireEvent(document, new Event("fullscreenchange"));
    expect(screen.queryByLabelText("图谱缩放")).toBeNull();
  });

  it("preserves an expanded user's canvas settings when leaving a compact chain", async () => {
    const {container} = render(<StreamUI data={{...updated, props:{title:"架构图", background:"auto"}}} partId="compact-customized" />);
    expect(container.querySelector(".stream-ui__linear")).toBeInTheDocument();
    await open();
    fireEvent.change(screen.getByLabelText("图谱缩放"), {target:{value:"2"}});
    fireEvent.keyDown(window, {key:"Escape"});
    expect(screen.queryByLabelText("图谱缩放")).toBeNull();
    expect(container.querySelector("[data-graph-camera]")?.getAttribute("transform")).toContain("scale(2)");
    expect(container.querySelector(".stream-ui__linear")).toBeNull();
  });

  it("falls back to the in-page workspace if native fullscreen is refused", async () => {
    const { container } = render(<StreamUI data={updated} partId="graph-fullscreen-denied" />);
    const workspace = container.querySelector(".visualization-frame__workspace");
    const request = vi.fn().mockRejectedValue(new Error("Permission denied"));
    Object.defineProperty(workspace, "requestFullscreen", { value: request });
    await open();
    expect(request).toHaveBeenCalledOnce();
    expect(workspace).toHaveClass("fullscreen-preview--expanded");
    expect(await screen.findByLabelText("图谱缩放")).toBeEnabled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByLabelText("图谱缩放")).toBeNull();
  });

  it("keeps the generated background and autosizes the inline graph before and after generation", async () => {
    const { container, rerender } = render(<StreamUI data={graph} partId="graph-geometry" />);
    expect(container.querySelector("[data-background]")).toHaveAttribute("data-background", "warm");
    expect(screen.getByText("正在生成节点…")).toBeInTheDocument();
    rerender(<StreamUI data={updated} partId="graph-geometry" />);
    expect(container.querySelector(".stream-ui__graph")?.getAttribute("style")).toContain("--graph-height: 76px");
    await open();
    fireEvent.change(screen.getByLabelText("画布布局"), { target: { value: "mindmap" } });
    expect(container.querySelector("[data-layout]")).toHaveAttribute("data-layout", "mindmap");
    expect(container.querySelector('[data-graph-node="root"]')).toHaveAttribute("data-root", "true");
    fireEvent.click(screen.getByRole("button", { name: /自动布局/ }));
    expect(screen.getByLabelText("图谱缩放")).toHaveValue("1");
  });
});
