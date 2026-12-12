import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authStore } from "@/api/auth-store";
import type { PaperSearchRequest } from "@/types/papers";
import { normalizePaperSearch, paperChannelsKey, parsePaperChannels, usePaperChannels } from "./paper-channels";
import { PaperChannelControls } from "./paper-channel-controls";

const request: PaperSearchRequest = { query: "retrieval learning", provider: "arxiv", author: "Test Author", year_from: 2022, year_to: 2025, open_access_only: true, sort: "newest", max_results: 8 };

beforeEach(() => { localStorage.clear(); vi.spyOn(authStore, "getSession").mockReturnValue({ userId: "reader-1", accessToken: "test", workspaceId: "ws" }); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("paper channel persistence", () => {
  it("validates untrusted storage, preserves source choice and bounds requests", () => {
    expect(parsePaperChannels("broken JSON")).toEqual([]);
    expect(parsePaperChannels(JSON.stringify([{ id: "bad", name: "Bad", request: { ...request, provider: "rss" } }]))).toEqual([]);
    expect(normalizePaperSearch({ ...request, year_from: 2026 })).toBeNull();
    expect(normalizePaperSearch({ ...request, year_to: 5000 })).toBeNull();
    expect(normalizePaperSearch({ ...request, open_access_only: "true" })).toBeNull();
    expect(normalizePaperSearch({ ...request, query: "x" })).toBeNull();
    expect(normalizePaperSearch({ ...request, max_results: 1000, authorized_domains: ["bad.example"] })).toEqual({ ...request, max_results: 8 });
  });

  it("persists across remounts and isolates users and workspaces", () => {
    const first = renderHook(() => usePaperChannels("ws"));
    act(() => { expect(first.result.current.saveChannel({ name: "RAG", request })).toBeNull(); });
    first.unmount();
    const same = renderHook(() => usePaperChannels("ws"));
    expect(same.result.current.channels[0]).toMatchObject({ name: "RAG", request });
    same.unmount();
    const otherWorkspace = renderHook(() => usePaperChannels("other-ws"));
    expect(otherWorkspace.result.current.channels).toEqual([]);
    otherWorkspace.unmount();
    vi.mocked(authStore.getSession).mockReturnValue({ userId: "reader-2", accessToken: "test", workspaceId: "ws" });
    const otherUser = renderHook(() => usePaperChannels("ws"));
    expect(otherUser.result.current.channels).toEqual([]);
  });

  it("synchronizes mounted panels and storage events without losing another channel", () => {
    const first = renderHook(() => usePaperChannels("ws"));
    const second = renderHook(() => usePaperChannels("ws"));
    act(() => { first.result.current.saveChannel({ name: "First", request }); });
    expect(second.result.current.channels).toHaveLength(1);
    act(() => { second.result.current.saveChannel({ name: "Second", request: { ...request, provider: "openalex" } }); });
    expect(first.result.current.channels).toHaveLength(2);
    act(() => {
      localStorage.setItem(paperChannelsKey("ws"), JSON.stringify(first.result.current.channels.slice(1)));
      window.dispatchEvent(new StorageEvent("storage", { key: paperChannelsKey("ws") }));
    });
    expect(first.result.current.channels[0].name).toBe("Second");
    expect(second.result.current.channels).toHaveLength(1);
  });

  it("reports blocked storage, duplicate searches and capacity rather than claiming success", () => {
    const { result } = renderHook(() => usePaperChannels("ws"));
    const fail = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    expect(result.current.saveChannel({ name: "RAG", request })).toContain("无法保存");
    expect(result.current.channels).toEqual([]);
    fail.mockRestore();
    act(() => { result.current.saveChannel({ name: "RAG", request }); });
    expect(result.current.saveChannel({ name: "Copy", request })).toContain("已有论文渠道");
    expect(result.current.saveChannel({ name: "rag", request: { ...request, query: "another topic" } })).toContain("同名");
    act(() => {
      for (let i = 1; i < 20; i++) result.current.saveChannel({ name: `Topic ${i}`, request: { ...request, query: `topic ${i}` } });
    });
    expect(result.current.channels).toHaveLength(20);
    expect(result.current.saveChannel({ name: "Overflow", request: { ...request, query: "overflow" } })).toContain("最多保存");
    act(() => { expect(result.current.saveChannel({ ...result.current.channels[0], name: "Renamed" })).toBeNull(); });
    expect(result.current.channels[0].name).toBe("Renamed");
  });
});

describe("paper channel controls", () => {
  it("does not search on save or mount, runs only the selected stored filters, and confirms deletion", () => {
    const run = vi.fn();
    const current = vi.fn(() => request);
    const view = render(<PaperChannelControls workspaceId="ws" getRequest={current} onRun={run} busy={false} />);
    fireEvent.click(screen.getByRole("button", { name: "保存为论文渠道" }));
    fireEvent.change(screen.getByLabelText("渠道名称"), { target: { value: "RAG" } });
    fireEvent.click(screen.getByRole("button", { name: "保存渠道", exact: true }));
    expect(run).not.toHaveBeenCalled();
    view.unmount();
    render(<PaperChannelControls workspaceId="ws" getRequest={current} onRun={run} busy={false} />);
    expect(run).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "打开渠道 RAG" }));
    expect(run).toHaveBeenCalledExactlyOnceWith(request);
    fireEvent.click(screen.getByRole("button", { name: "编辑渠道 RAG" }));
    fireEvent.change(screen.getByLabelText("渠道名称"), { target: { value: "Evidence" } });
    fireEvent.click(screen.getByRole("button", { name: "保存渠道", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "删除渠道 Evidence" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("已收藏的论文不受影响");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("button", { name: "打开渠道 Evidence" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "删除渠道 Evidence" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除渠道" }));
    expect(screen.queryByRole("button", { name: "打开渠道 Evidence" })).not.toBeInTheDocument();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps channel actions safe during IME composition and search execution", () => {
    const run = vi.fn();
    render(<PaperChannelControls workspaceId="ws" getRequest={() => request} onRun={run} busy />);
    fireEvent.click(screen.getByRole("button", { name: "保存为论文渠道" }));
    const input = screen.getByLabelText("渠道名称");
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229, isComposing: true });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存渠道", exact: true }));
    expect(screen.getByRole("button", { name: `打开渠道 ${request.query}` })).toBeDisabled();
    expect(run).not.toHaveBeenCalled();
  });
});
