import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test/render";
import { ApiError } from "@/api/client";
import { importPaperDocument, listPaperDocuments, readPaper, savePaper, searchPapers } from "@/api/papers";
import { AuthContext, type AuthContextValue } from "@/features/auth/auth-context-value";
import { PaperSearchPanel, PaperSavedBody } from "./paper-panels";
import { paperChannelsKey } from "./paper-channels";
import type { Paper, PaperImportResponse, PaperReadResponse } from "@/types/papers";
import type { SourceRecord } from "@/types/workflow";

vi.mock("@/api/papers", () => ({
  searchPapers: vi.fn(), readPaper: vi.fn(), savePaper: vi.fn(), getPaperBibtex: vi.fn(), importPaperDocument: vi.fn(), listPaperDocuments: vi.fn(),
}));
vi.mock("@/components/resources/source-association-dialog", () => ({
  SourceAssociationDialog: ({ source }: { source: SourceRecord }) => <div role="dialog">关联来源 {source.id}</div>,
}));

const paper: Paper = {
  provider: "arxiv", paper_id: "2401.12345v2", title: "A real paper", authors: ["Test Author"], year: 2024,
  published_at: "2024-01-22", venue: "", doi: null, url: "https://arxiv.org/abs/2401.12345v2", abstract: "An abstract, not the body",
  pdf_url: "https://arxiv.org/pdf/2401.12345v2", open_access: true, publication_type: "preprint", cited_by_count: null,
  fetched_at: "2026-11-12T00:00:00Z", evidence_kind: "abstract", page_read: false,
};
const reading: PaperReadResponse = { paper, url: "https://cdn.example/paper.pdf", content_hash: "a".repeat(64),
  excerpts: [{ locator: "page:3", content: "Exact original page three" }], evidence_kind: "full_text", page_read: true,
  truncated: true, notice: "Only returned excerpts have been read" };
const source: SourceRecord = { id: "source-1", workspace_id: "ws", provider_id: "papers:arxiv", source_url: paper.url,
  final_url: paper.url, title: paper.title, content: paper.abstract, content_hash: "h", content_type: "text/plain",
  authorized_domain: "arxiv.org", cache_status: "abstract", metadata_json: { kind: "paper", page_read: false, evidence_kind: "abstract" },
  created_at: "2026-11-12T00:00:00Z" };

beforeEach(() => {
  localStorage.clear();
  vi.mocked(searchPapers).mockResolvedValue({ query: "attention", provider: "arxiv", results: [paper], notice: "Metadata is not body evidence" });
  vi.mocked(readPaper).mockResolvedValue(reading);
  vi.mocked(savePaper).mockResolvedValue(source);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

async function search() {
  fireEvent.change(screen.getByLabelText("论文关键词"), { target: { value: "attention" } });
  fireEvent.click(screen.getByRole("button", { name: "搜索论文" }));
  await screen.findByText("A real paper");
}

describe("paper discovery, reading and collection", () => {
  it("restores form, results and read excerpts after remounting without another search or read", async () => {
    const view = renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    await search();
    fireEvent.change(screen.getByLabelText("作者"), { target: { value: "Test Author" } });
    fireEvent.change(screen.getByLabelText("起始年份"), { target: { value: "2022" } });
    fireEvent.click(screen.getByText("作者、年份与开放获取筛选"));
    fireEvent.click(screen.getByRole("button", { name: "读取公开正文" }));
    await screen.findByText("Exact original page three");
    view.unmount();
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />, { queryClient: view.queryClient });
    expect(screen.getByLabelText("论文关键词")).toHaveValue("attention");
    expect(screen.getByLabelText("作者")).toHaveValue("Test Author");
    expect(screen.getByLabelText("起始年份")).toHaveValue(2022);
    expect(screen.getByText("作者、年份与开放获取筛选").closest("details")).toHaveAttribute("open");
    expect(screen.getByText("A real paper")).toBeInTheDocument();
    expect(screen.getByText("Exact original page three")).toBeInTheDocument();
    expect(searchPapers).toHaveBeenCalledTimes(1);
    expect(readPaper).toHaveBeenCalledTimes(1);
  });

  it("restores a saved source while keeping a new lookup explicit", async () => {
    const view = renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    await search();
    fireEvent.click(screen.getByRole("button", { name: "收藏论文" }));
    await screen.findByRole("button", { name: "关联知识节点" });
    view.unmount();
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />, { queryClient: view.queryClient });
    expect(screen.getByRole("button", { name: "关联知识节点" })).toBeInTheDocument();
    expect(savePaper).toHaveBeenCalledTimes(1);
    expect(searchPapers).toHaveBeenCalledTimes(1);
  });

  it("does not restore another account's search state in the same workspace", async () => {
    const first = { userId: "first", workspaceId: "ws", effectivePermissions: [] } as unknown as AuthContextValue;
    const second = { ...first, userId: "second" };
    const view = renderWithProviders(<AuthContext.Provider value={first}><PaperSearchPanel workspaceId="ws" /></AuthContext.Provider>);
    await search();
    view.rerender(<AuthContext.Provider value={second}><PaperSearchPanel workspaceId="ws" /></AuthContext.Provider>);
    expect(screen.getByLabelText("论文关键词")).toHaveValue("");
    expect(screen.queryByText("A real paper")).not.toBeInTheDocument();
    expect(searchPapers).toHaveBeenCalledTimes(1);
  });

  it("does not revive search state after the authentication cache is cleared", async () => {
    const view = renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    await search();
    view.unmount();
    view.queryClient.clear();
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />, { queryClient: view.queryClient });
    expect(screen.getByLabelText("论文关键词")).toHaveValue("");
    expect(screen.queryByText("A real paper")).not.toBeInTheDocument();
  });

  it("clears a mounted search and rejects its late response when the auth cache is removed", async () => {
    let resolve!: (value: Awaited<ReturnType<typeof searchPapers>>) => void;
    vi.mocked(searchPapers).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const view = renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    fireEvent.change(screen.getByLabelText("论文关键词"), { target: { value: "private old request" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索论文" }));
    await waitFor(() => expect(searchPapers).toHaveBeenCalled());
    act(() => { view.queryClient.clear(); });
    await waitFor(() => expect(screen.getByLabelText("论文关键词")).toHaveValue(""));
    await act(async () => { resolve({ query: "private old request", provider: "arxiv", results: [paper], notice: "old" }); });
    expect(screen.queryByText("A real paper")).not.toBeInTheDocument();
    expect(screen.getByLabelText("论文关键词")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("论文关键词"), { target: { value: "fresh draft" } });
    expect(screen.getByLabelText("论文关键词")).toHaveValue("fresh draft");
    view.unmount();
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />, { queryClient: view.queryClient });
    expect(screen.getByLabelText("论文关键词")).toHaveValue("fresh draft");
    expect(screen.queryByText("A real paper")).not.toBeInTheDocument();
  });

  it("does not let a search completed after unmount overwrite the next visit", async () => {
    let resolve!: (value: Awaited<ReturnType<typeof searchPapers>>) => void;
    vi.mocked(searchPapers).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const view = renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    fireEvent.change(screen.getByLabelText("论文关键词"), { target: { value: "old request" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索论文" }));
    await waitFor(() => expect(searchPapers).toHaveBeenCalled());
    view.unmount();
    const next = renderWithProviders(<PaperSearchPanel workspaceId="ws" />, { queryClient: view.queryClient });
    fireEvent.change(screen.getByLabelText("论文关键词"), { target: { value: "new draft" } });
    resolve({ query: "old request", provider: "arxiv", results: [paper], notice: "old" });
    await waitFor(() => expect(searchPapers).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText("论文关键词")).toHaveValue("new draft");
    expect(screen.queryByText("A real paper")).not.toBeInTheDocument();
    next.unmount();
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />, { queryClient: view.queryClient });
    expect(screen.getByLabelText("论文关键词")).toHaveValue("new draft");
    expect(screen.queryByText("A real paper")).not.toBeInTheDocument();
  });

  it("allows a fresh request after cache clearing and never displays an old private error", async () => {
    let reject!: (reason: Error) => void;
    vi.mocked(searchPapers).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }))
      .mockResolvedValueOnce({ query: "fresh request", provider: "arxiv", results: [{ ...paper, title: "Fresh result" }], notice: "fresh" });
    const view = renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    fireEvent.change(screen.getByLabelText("论文关键词"), { target: { value: "private old request" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索论文" }));
    await waitFor(() => expect(searchPapers).toHaveBeenCalled());
    act(() => { view.queryClient.clear(); });
    expect(screen.getByRole("button", { name: "搜索论文" })).toBeEnabled();
    fireEvent.change(screen.getByLabelText("论文关键词"), { target: { value: "fresh request" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索论文" }));
    await screen.findByText("Fresh result");
    await act(async () => { reject(new Error("private old request failed")); });
    expect(screen.getByText("Fresh result")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText("论文关键词")).toHaveValue("fresh request");
    expect(searchPapers).toHaveBeenCalledTimes(2);
  });
  it("clears a rejected short query after the user corrects it and searches", async () => {
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    fireEvent.click(screen.getByRole("button", { name: "搜索论文" }));
    expect(screen.getByRole("alert")).toHaveTextContent("2 至 500");
    expect(searchPapers).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("论文关键词"), { target: { value: "attention" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索论文" }));
    await screen.findByText("A real paper");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(searchPapers).toHaveBeenCalledTimes(1);
  });

  it("searches successfully after reversed years are corrected", async () => {
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    fireEvent.change(screen.getByLabelText("论文关键词"), { target: { value: "attention" } });
    fireEvent.change(screen.getByLabelText("起始年份"), { target: { value: "2025" } });
    fireEvent.change(screen.getByLabelText("结束年份"), { target: { value: "2024" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索论文" }));
    expect(screen.getByRole("alert")).toHaveTextContent("起始年份不能晚于结束年份");
    fireEvent.change(screen.getByLabelText("结束年份"), { target: { value: "2026" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索论文" }));
    await screen.findByText("A real paper");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(searchPapers).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ query: "attention", year_from: 2025, year_to: 2026 }));
  });

  it("restores a saved channel only on demand, including every search filter", async () => {
    const request = { query: "retrieval learning", provider: "arxiv", author: "Test Author", year_from: 2022, year_to: 2025, open_access_only: true, sort: "newest", max_results: 8 };
    localStorage.setItem(paperChannelsKey("ws"), JSON.stringify([{ id: "channel-1", name: "RAG", request }]));
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    expect(searchPapers).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "打开渠道 RAG" }));
    await waitFor(() => expect(searchPapers).toHaveBeenCalledExactlyOnceWith(request));
    expect(screen.getByLabelText("论文关键词")).toHaveValue(request.query);
    expect(screen.getByLabelText("作者")).toHaveValue(request.author);
    expect(screen.getByLabelText("起始年份")).toHaveValue(2022);
    expect(screen.getByLabelText("结束年份")).toHaveValue(2025);
    fireEvent.click(screen.getByText("作者、年份与开放获取筛选"));
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(screen.getByLabelText("论文来源")).toHaveTextContent("arXiv");
    expect(screen.getByLabelText("论文排序")).toHaveTextContent("最新优先");
    expect(readPaper).not.toHaveBeenCalled();
    expect(savePaper).not.toHaveBeenCalled();
  });

  it("does not leak the previous workspace's draft or results when workspace changes", async () => {
    const view = renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    await search();
    view.rerender(<PaperSearchPanel workspaceId="other-ws" />);
    expect(screen.getByLabelText("论文关键词")).toHaveValue("");
    expect(screen.queryByText("A real paper")).not.toBeInTheDocument();
    expect(searchPapers).toHaveBeenCalledTimes(1);
  });

  it("does not save a channel with invalid years or trigger an upstream request", () => {
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    fireEvent.change(screen.getByLabelText("论文关键词"), { target: { value: "attention" } });
    fireEvent.change(screen.getByLabelText("起始年份"), { target: { value: "2025" } });
    fireEvent.change(screen.getByLabelText("结束年份"), { target: { value: "2024" } });
    fireEvent.click(screen.getByRole("button", { name: "保存为论文渠道" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("起始年份不能晚于结束年份");
    expect(localStorage.getItem(paperChannelsKey("ws"))).toBeNull();
    expect(searchPapers).not.toHaveBeenCalled();
  });

  it("keeps discovery, reading and saving as separate explicit actions", async () => {
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    await search();
    expect(screen.getByText("仅摘要")).toBeInTheDocument();
    expect(readPaper).not.toHaveBeenCalled();
    expect(savePaper).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "读取公开正文" }));
    expect(await screen.findByText("Exact original page three")).toBeInTheDocument();
    expect(screen.getByText("已读正文片段")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "第 3 页" })).toHaveAttribute("href", "https://cdn.example/paper.pdf#page=3");
    expect(savePaper).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "读取并收藏正文片段" }));
    await waitFor(() => expect(savePaper).toHaveBeenCalledWith({ provider: "arxiv", paper_id: paper.paper_id, include_full_text: true, authorized_domains: ["arxiv.org"] }));
    fireEvent.click(await screen.findByRole("button", { name: "关联知识节点" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("关联来源 source-1");
  });

  it("can save only metadata without downloading a PDF", async () => {
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    await search();
    fireEvent.click(screen.getByRole("button", { name: "收藏论文" }));
    await waitFor(() => expect(savePaper).toHaveBeenCalledWith(expect.objectContaining({ include_full_text: false })));
    expect(readPaper).not.toHaveBeenCalled();
  });

  it("connects an imported original to the existing collection actions without marking the body read", async () => {
    const imported: PaperImportResponse = { file: { id: "native-pdf", workspace_id: "ws", original_name: "Original.pdf", mime_type: "application/pdf",
      size_bytes: 123, sha256: "a".repeat(64), storage_status: "stored", parse_status: "not_requested", parse_capability: "built_in_document",
      parser_name: null, parser_version: null, created_at: source.created_at }, source, source_id: source.id, provider: paper.provider,
      paper_id: paper.paper_id, original_url: paper.pdf_url!, document_sha256: "a".repeat(64), reused: false };
    vi.mocked(importPaperDocument).mockResolvedValueOnce(imported);
    vi.mocked(listPaperDocuments).mockResolvedValue([imported]);
    const auth = { userId: "reader", workspaceId: "ws", effectivePermissions: ["workspace.read", "workspace.write"] } as AuthContextValue;
    renderWithProviders(<AuthContext.Provider value={auth}><PaperSearchPanel workspaceId="ws" /></AuthContext.Provider>);
    await search();
    fireEvent.click(screen.getByRole("button", { name: "保存 PDF 到资料库" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认保存 PDF" }));
    await screen.findByRole("button", { name: "打开 PDF" });
    expect(screen.getByText("仅摘要")).toBeInTheDocument();
    expect(screen.queryByText("已读正文片段")).not.toBeInTheDocument();
    expect(readPaper).not.toHaveBeenCalled();
    expect(savePaper).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关联知识节点" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("关联来源 source-1");
  });

  it("authorizes a redirect for the current read, not an earlier failed save", async () => {
    vi.mocked(savePaper).mockRejectedValueOnce(new Error("Previous save failed"));
    vi.mocked(readPaper).mockRejectedValueOnce(new ApiError({ status: 403, code: "paper_redirect_authorization_required",
      message: "Redirect needs permission", details: { hostname: "cdn.example" }, method: "POST", url: "/papers/read" }));
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    await search();
    fireEvent.click(screen.getByRole("button", { name: "收藏论文" }));
    await screen.findByText("Previous save failed");
    fireEvent.click(screen.getByRole("button", { name: "读取公开正文" }));
    fireEvent.click(await screen.findByRole("button", { name: "授权此域名并重试" }));
    await screen.findByText("Exact original page three");
    expect(readPaper).toHaveBeenLastCalledWith({ provider: "arxiv", paper_id: paper.paper_id, authorized_domains: ["arxiv.org", "cdn.example"] });
    expect(savePaper).toHaveBeenCalledTimes(1);
  });

  it("rejects reversed years without sending a search", () => {
    renderWithProviders(<PaperSearchPanel workspaceId="ws" />);
    fireEvent.change(screen.getByLabelText("论文关键词"), { target: { value: "attention" } });
    fireEvent.change(screen.getByLabelText("起始年份"), { target: { value: "2025" } });
    fireEvent.change(screen.getByLabelText("结束年份"), { target: { value: "2024" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索论文" }));
    expect(screen.getByRole("alert")).toHaveTextContent("起始年份不能晚于结束年份");
    expect(searchPapers).not.toHaveBeenCalled();
  });

  it("preserves persisted locators for saved body citations", () => {
    const saved = { ...source, final_url: reading.url, content: "body", metadata_json: {
      kind: "paper", page_read: true, excerpts: reading.excerpts, document_sha256: reading.content_hash,
    } };
    renderWithProviders(<PaperSavedBody source={saved} />);
    expect(screen.getByText("Exact original page three")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "第 3 页" })).toHaveAttribute("href", "https://cdn.example/paper.pdf#page=3");
  });
});
