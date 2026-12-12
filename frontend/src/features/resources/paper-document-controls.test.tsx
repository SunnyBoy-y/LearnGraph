import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { importPaperDocument, listPaperDocuments } from "@/api/papers";
import { AuthContext, type AuthContextValue } from "@/features/auth/auth-context-value";
import { workspaceQueryKey } from "@/lib/query-keys";
import { renderWithProviders } from "@/test/render";
import type { Paper, PaperImportResponse } from "@/types/papers";
import type { SourceRecord } from "@/types/workflow";
import { PaperDocumentControls } from "./paper-document-controls";

vi.mock("@/api/papers", () => ({ importPaperDocument: vi.fn(), listPaperDocuments: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/resources/file-preview-dialog", () => ({ FilePreviewDialog: (props: { fileId: string; filename: string; pdfInkKey: string }) =>
  <div role="dialog" aria-label="原始 PDF 预览" data-file={props.fileId} data-ink={props.pdfInkKey}>{props.filename}</div> }));
const paper: Paper = { provider: "arxiv", paper_id: "2401.12345v1", title: "Original evidence", authors: [], year: 2024,
  published_at: null, venue: "", doi: null, url: "https://arxiv.org/abs/2401.12345v1", abstract: "Abstract only",
  pdf_url: "https://papers.example/paper.pdf", open_access: true, publication_type: "preprint", cited_by_count: null,
  fetched_at: "2026-12-12T00:00:00Z", evidence_kind: "abstract", page_read: false };
const source: SourceRecord = { id: "source-1", workspace_id: "ws", provider_id: "papers:arxiv", source_url: paper.url, final_url: paper.url,
  title: paper.title, content: paper.abstract, content_hash: "metadata", content_type: "text/plain", authorized_domain: "arxiv.org",
  cache_status: "abstract", metadata_json: { kind: "paper", paper, page_read: false }, created_at: "2026-12-12T00:00:00Z" };
const result: PaperImportResponse = { file: { id: "file-1", workspace_id: "ws", original_name: "Original evidence.pdf", mime_type: "application/pdf",
  size_bytes: 1024, sha256: "a".repeat(64), storage_status: "stored", parse_status: "not_requested", parse_capability: "built_in_document",
  parser_name: null, parser_version: null, created_at: "2026-12-12T00:00:00Z" }, source_id: source.id, source, provider: paper.provider,
  paper_id: paper.paper_id, original_url: "https://papers.example/paper.pdf", document_sha256: "a".repeat(64), reused: false };
function auth(workspaceId = "ws", write = true) {
  return { userId: "reader", workspaceId, effectivePermissions: write ? ["workspace.read", "workspace.write"] : ["workspace.read"] } as AuthContextValue;
}
function ui(props: Partial<Parameters<typeof PaperDocumentControls>[0]> = {}, workspaceId = "ws", write = true) {
  return <AuthContext.Provider value={auth(workspaceId, write)}><PaperDocumentControls workspaceId={workspaceId} paper={paper} {...props} /></AuthContext.Provider>;
}
async function openConfirm() { fireEvent.click(screen.getByRole("button", { name: "保存 PDF 到资料库" })); await screen.findByRole("dialog", { name: "保存论文 PDF" }); }
beforeEach(() => { vi.clearAllMocks(); vi.mocked(importPaperDocument).mockResolvedValue(result); vi.mocked(listPaperDocuments).mockResolvedValue([]); });

describe("paper PDF acquisition and native reader bridge", () => {
  it("does not download or query original files while displaying an unsaved search result", () => {
    renderWithProviders(ui());
    expect(importPaperDocument).not.toHaveBeenCalled();
    expect(listPaperDocuments).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
  it("requires a domain confirmation and canceling has no write side effects", async () => {
    renderWithProviders(ui());
    await openConfirm();
    expect(screen.getByText("papers.example")).toBeInTheDocument();
    expect(importPaperDocument).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(importPaperDocument).not.toHaveBeenCalled();
  });
  it("saves the original without opening a reader or invoking an indexing workflow automatically", async () => {
    const onImported = vi.fn();
    const view = renderWithProviders(ui({ onImported }));
    view.queryClient.setQueryDefaults(workspaceQueryKey("ws", "paper-documents"), { gcTime: Infinity });
    await openConfirm();
    fireEvent.click(screen.getByRole("button", { name: "确认保存 PDF" }));
    await screen.findByRole("button", { name: "打开 PDF" });
    expect(importPaperDocument).toHaveBeenCalledExactlyOnceWith({ provider: "arxiv", paper_id: paper.paper_id, authorized_domains: ["papers.example"] }, { signal: expect.any(AbortSignal), headers: { "X-Workspace-ID": "ws" } });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onImported).toHaveBeenCalledExactlyOnceWith(source);
    expect(view.queryClient.getQueryData(workspaceQueryKey("ws", "paper-documents", source.id))).toEqual([result]);
    expect(result.file.parse_status).toBe("not_requested");
    fireEvent.click(screen.getByRole("button", { name: "打开 PDF" }));
    const reader = await screen.findByRole("dialog", { name: "原始 PDF 预览" });
    expect(reader).toHaveAttribute("data-file", "file-1");
    expect(reader.getAttribute("data-ink")).toContain('"ws","file-1"');
  });
  it("retries a redirect only after separate explicit authorization", async () => {
    vi.mocked(importPaperDocument).mockRejectedValueOnce(new ApiError({ status: 403, code: "paper_redirect_authorization_required", message: "New domain", details: { hostname: "cdn.example" }, method: "POST", url: "/papers/import" }));
    renderWithProviders(ui());
    await openConfirm();
    fireEvent.click(screen.getByRole("button", { name: "确认保存 PDF" }));
    await screen.findByText("cdn.example");
    expect(importPaperDocument).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "授权此域名并重试" }));
    await screen.findByRole("button", { name: "打开 PDF" });
    expect(importPaperDocument).toHaveBeenLastCalledWith(expect.objectContaining({ authorized_domains: ["papers.example", "cdn.example"] }), expect.anything());
  });
  it("keeps a failed import visible and does not fabricate an available file", async () => {
    vi.mocked(importPaperDocument).mockRejectedValueOnce(new Error("Storage quota exceeded"));
    const view = renderWithProviders(ui());
    await openConfirm();
    fireEvent.click(screen.getByRole("button", { name: "确认保存 PDF" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Storage quota exceeded");
    expect(screen.queryByRole("button", { name: "打开 PDF" })).not.toBeInTheDocument();
    expect(view.queryClient.getQueryData(workspaceQueryKey("ws", "paper-documents", source.id))).toBeUndefined();
  });
  it("does not dismiss a pending import or allow duplicate submission", async () => {
    let resolve!: (value: PaperImportResponse) => void;
    vi.mocked(importPaperDocument).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    renderWithProviders(ui());
    await openConfirm();
    fireEvent.click(screen.getByRole("button", { name: "确认保存 PDF" }));
    expect(await screen.findByRole("button", { name: "正在保存…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "保存论文 PDF" })).toBeInTheDocument();
    await act(async () => { resolve(result); });
    expect(importPaperDocument).toHaveBeenCalledTimes(1);
  });
  it("lets read-only members open a previously imported PDF without an import request", async () => {
    vi.mocked(listPaperDocuments).mockResolvedValue([result]);
    renderWithProviders(ui({ source }, "ws", false));
    const open = await screen.findByRole("button", { name: "打开 PDF" });
    expect(screen.queryByRole("button", { name: "保存 PDF 到资料库" })).not.toBeInTheDocument();
    fireEvent.click(open);
    await screen.findByRole("dialog", { name: "原始 PDF 预览" });
    expect(importPaperDocument).not.toHaveBeenCalled();
  });
  it("fails closed for missing authentication, a different active workspace, and closed-access metadata", () => {
    const view = renderWithProviders(<PaperDocumentControls workspaceId="ws" paper={paper} source={source} />);
    expect(screen.getByRole("button", { name: "保存 PDF 到资料库" })).toBeDisabled();
    view.rerender(<AuthContext.Provider value={auth("other")}><PaperDocumentControls workspaceId="ws" paper={paper} source={source} /></AuthContext.Provider>);
    expect(screen.getByRole("button", { name: "保存 PDF 到资料库" })).toBeDisabled();
    view.rerender(ui({ paper: { ...paper, open_access: false } }));
    expect(screen.getByRole("button", { name: "保存 PDF 到资料库" })).toBeDisabled();
    expect(importPaperDocument).not.toHaveBeenCalled();
    expect(listPaperDocuments).not.toHaveBeenCalled();
  });
  it("rechecks write permission if it changes while confirmation is open", async () => {
    const view = renderWithProviders(ui());
    await openConfirm();
    view.rerender(ui({}, "ws", false));
    expect(screen.getByRole("button", { name: "确认保存 PDF" })).toBeDisabled();
    expect(importPaperDocument).not.toHaveBeenCalled();
  });
  it.each(["workspace", "hash", "source"])("rejects an invalid %s in a returned document reference", async field => {
    vi.mocked(listPaperDocuments).mockResolvedValue([{ ...result, source_id: field === "source" ? "wrong" : source.id,
      file: { ...result.file, workspace_id: field === "workspace" ? "other" : "ws" }, document_sha256: field === "hash" ? "b".repeat(64) : result.document_sha256 }]);
    renderWithProviders(ui({ source }));
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "打开 PDF" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存 PDF 到资料库" })).toBeDisabled();
  });
  it("can retry an original-file lookup without downloading or saving a file", async () => {
    vi.mocked(listPaperDocuments).mockRejectedValueOnce(new Error("Lookup unavailable")).mockResolvedValueOnce([result]);
    renderWithProviders(ui({ source }));
    fireEvent.click(await screen.findByRole("button", { name: "重试查询" }));
    await screen.findByRole("button", { name: "打开 PDF" });
    expect(importPaperDocument).not.toHaveBeenCalled();
  });
  it("uses persisted paper metadata when opened from the sources library", async () => {
    renderWithProviders(ui({ source, paper: undefined }));
    await waitFor(() => expect(listPaperDocuments).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("button", { name: "保存 PDF 到资料库" })).toBeEnabled());
    await openConfirm();
    fireEvent.click(screen.getByRole("button", { name: "确认保存 PDF" }));
    await screen.findByRole("button", { name: "打开 PDF" });
    expect(importPaperDocument).toHaveBeenCalledWith(expect.objectContaining({ provider: paper.provider, paper_id: paper.paper_id }), expect.anything());
  });
  it("discards late results and aborts the request when switching workspaces", async () => {
    let resolve!: (value: PaperImportResponse) => void;
    vi.mocked(importPaperDocument).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const onImported = vi.fn();
    const view = renderWithProviders(ui({ onImported }));
    await openConfirm();
    fireEvent.click(screen.getByRole("button", { name: "确认保存 PDF" }));
    await waitFor(() => expect(importPaperDocument).toHaveBeenCalled());
    const signal = vi.mocked(importPaperDocument).mock.calls[0][1]!.signal!;
    view.rerender(ui({ onImported }, "other"));
    expect(signal.aborted).toBe(true);
    await act(async () => { resolve(result); });
    expect(onImported).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "打开 PDF" })).not.toBeInTheDocument();
    expect(view.queryClient.getQueryData(workspaceQueryKey("ws", "paper-documents", source.id))).toBeUndefined();
  });
  it("accepts a resolved version for an unversioned arXiv reference without offering another import", async () => {
    renderWithProviders(ui({ paper: { ...paper, paper_id: "2401.12345" } }));
    await openConfirm();
    fireEvent.click(screen.getByRole("button", { name: "确认保存 PDF" }));
    await screen.findByRole("button", { name: "打开 PDF" });
    expect(screen.queryByRole("button", { name: "保存 PDF 到资料库" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
  it.each(["version", "workspace", "source", "provider"])("does not cache or open an import response with a wrong %s", async field => {
    vi.mocked(importPaperDocument).mockResolvedValueOnce({ ...result,
      paper_id: field === "version" ? "2401.12345v2" : result.paper_id,
      provider: field === "provider" ? "openalex" : result.provider,
      source_id: field === "source" ? "wrong-source" : result.source_id,
      file: { ...result.file, workspace_id: field === "workspace" ? "other" : "ws" } });
    const onImported = vi.fn();
    const view = renderWithProviders(ui({ onImported }));
    const cache = vi.spyOn(view.queryClient, "setQueryData");
    await openConfirm();
    fireEvent.click(screen.getByRole("button", { name: "确认保存 PDF" }));
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "打开 PDF" })).not.toBeInTheDocument();
    expect(onImported).not.toHaveBeenCalled();
    expect(cache).not.toHaveBeenCalled();
  });
});
