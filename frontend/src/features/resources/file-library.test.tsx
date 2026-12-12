import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { listDocumentRevisions, listFiles, parseFile, pollParseJob, uploadFile } from "@/api";
import { downloadFile } from "@/api/files";
import { listLibraryFolders, moveLibraryFiles } from "@/api/file-library";
import { RouteMotion } from "@/components/shared/route-motion";
import { renderWithProviders } from "@/test/render";
import type { FileRecord } from "@/types/files";
import { SourcesPage } from "./resource-pages";
import { searchPapers } from "@/api/papers";

vi.mock("@/api/papers", async importOriginal => ({ ...(await importOriginal<typeof import("@/api/papers")>()), searchPapers: vi.fn() }));

vi.mock("@/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api")>()),
  listFiles: vi.fn(),
  getFileStorageSummary: vi.fn(async () => ({ total_bytes: 10240, file_count: 21 })),
  listFileParserCapabilities: vi.fn(async () => []),
  listSourceRecords: vi.fn(async () => []),
  listFileChunks: vi.fn(async () => []),
  listFileReferences: vi.fn(async () => []),
  listDocumentRevisions: vi.fn(async () => []),
  parseFile: vi.fn(),
  pollParseJob: vi.fn(),
  uploadFile: vi.fn(),
}));
vi.mock("@/api/files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/files")>()),
  downloadFile: vi.fn(),
}));
vi.mock("@/api/file-library", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/file-library")>()),
  listLibraryFolders: vi.fn(async () => []),
  moveLibraryFiles: vi.fn(async () => []),
}));
vi.mock("./document-chat-panel", () => ({
  DocumentChatPanel: ({ file, additionalFiles = [], sessionId }: { file: FileRecord; additionalFiles?: FileRecord[]; sessionId: string }) => (
    <output data-testid="file-chat-context" data-session-id={sessionId}>{[file, ...additionalFiles].map((item) => item.original_name).join(" | ")}</output>
  ),
}));
vi.mock("@/api/session-browser", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/session-browser")>()),
  listSessionPage: vi.fn(async () => ({ items: [{ id: "saved", title: "已有会话", status: "active" }], has_more: false })),
}));
vi.mock("@/components/resources/file-preview-content", () => ({
  FilePreviewContent: ({ filename }: { filename: string }) => <div>内容：{filename}</div>,
}));
vi.mock("@/hooks/use-file-stream-url", () => ({
  useFileStreamUrl: (fileId?: string) => ({ source: fileId ? `/preview/${fileId}` : "", failed: false }),
}));

function file(n: number, overrides: Partial<FileRecord> = {}): FileRecord {
  return {
    id: `${n}`, workspace_id: "ws", original_name: `notes-${n}.md`,
    created_at: new Date(Date.UTC(2026, 10, n)).toISOString(),
    mime_type: "text/markdown", size_bytes: n * 100, sha256: "x",
    storage_status: "stored", parse_status: "pending", parse_capability: "built_in",
    parser_name: null, parser_version: null, error_message: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.mocked(listFiles).mockResolvedValue([
    file(1, { original_name: "large.zip", size_bytes: 8192, parse_capability: "attachment_only" }),
    file(2, { original_name: "diagram.svg", mime_type: "image/svg+xml", parse_capability: "attachment_only" }),
    file(3, { parse_status: "failed", error_message: "解析器未能读取此文档" }),
    file(4, { parse_status: "processing" }),
    file(5, { parse_status: "indexed" }),
    ...Array.from({ length: 16 }, (_, i) => file(i + 6)),
  ]);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const mount = () => renderWithProviders(<SourcesPage />);

/** 索引状态现在收在统一筛选菜单里。 */
async function applyStatusFilter(
  user: ReturnType<typeof userEvent.setup>,
  label: RegExp,
) {
  await user.click(screen.getByRole("button", { name: "筛选资料" }));
  const menu = within(await screen.findByRole("menu"));
  await user.click(menu.getByRole("menuitem", { name: label }));
}

describe("file library", () => {
  it("opens paper search from the active library route without changing library filters", async () => {
    function Location() { return <output data-testid="library-paper-location">{useLocation().search}</output>; }
    renderWithProviders(<Routes><Route path="/w/:workspaceId/sources" element={<><SourcesPage /><Location /></>} /></Routes>,
      { initialEntries: ["/w/ws/sources?folder=unfiled&view=list&q=notes&page=2"] });
    fireEvent.click(await screen.findByRole("button", { name: "论文检索与渠道", exact: true }));
    const dialog = await screen.findByRole("dialog", { name: "论文检索与渠道", exact: true });
    expect(within(dialog).getByRole("textbox", { name: "论文关键词" })).toBeInTheDocument();
    expect(within(dialog).getByRole("region", { name: "论文渠道" })).toBeInTheDocument();
    expect(searchPapers).not.toHaveBeenCalled();
    expect(screen.getByTestId("library-paper-location")).toHaveTextContent("papers=search");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "论文检索与渠道" })).not.toBeInTheDocument());
    const params = new URLSearchParams(screen.getByTestId("library-paper-location").textContent!);
    expect(Object.fromEntries(params)).toEqual({ folder: "unfiled", view: "list", q: "notes", page: "2" });
    expect(searchPapers).not.toHaveBeenCalled();
  });
  it("renders folder rows before files inside the same list table", async () => {
    vi.mocked(listLibraryFolders).mockResolvedValueOnce([{ id: "study", path: "学习" }, { id: "ai", path: "学习/AI" }, { id: "work", path: "工作" }]);
    vi.mocked(listFiles).mockResolvedValueOnce([file(1), file(2, { folder_id: "ai" })]);
    renderWithProviders(<SourcesPage />, { initialEntries: ["/w/ws/sources?view=list"] });
    const folder = await screen.findByRole("button", { name: "进入目录 学习", exact: true });
    const table = folder.closest("table")!;
    expect(within(table).getByText("notes-1.md", { exact: true })).toBeInTheDocument();
    expect(table.querySelectorAll(".file-library-folder-row")).toHaveLength(2);
    expect(table.querySelector("tbody > tr")).toHaveClass("file-library-folder-row");
    expect(screen.getByLabelText("虚拟目录").querySelector("[data-folder-id]")).toBeNull();
    await userEvent.click(folder);
    expect(await screen.findByRole("button", { name: "进入目录 学习/AI", exact: true })).toBeInTheDocument();
    expect(screen.queryByText("此目录暂无文件")).not.toBeInTheDocument();
  });

  it("places folder cards and file cards in the same grid", async () => {
    vi.mocked(listLibraryFolders).mockResolvedValueOnce([{ id: "study", path: "学习" }]);
    vi.mocked(listFiles).mockResolvedValueOnce([file(1)]);
    renderWithProviders(<SourcesPage />, { initialEntries: ["/w/ws/sources?view=grid"] });
    const folderCard = (await screen.findByRole("button", { name: "进入目录 学习", exact: true })).closest("article")!;
    const fileCard = screen.getByRole("button", { name: "查看 notes-1.md" }).closest("article")!;
    expect(folderCard).toHaveClass("file-library-card");
    expect(folderCard.parentElement).toBe(fileCard.parentElement);
    expect(folderCard.parentElement?.firstElementChild).toBe(folderCard);
    const dataTransfer = { effectAllowed: "none", setData: vi.fn() };
    fireEvent.dragStart(fileCard, { dataTransfer });
    expect(dataTransfer.effectAllowed).toBe("copyMove");
    expect(dataTransfer.setData).toHaveBeenCalledWith("application/x-learngraph-library-files", '["1"]');
  });

  it("paginates folders together with files without selecting folders as files", async () => {
    vi.mocked(listLibraryFolders).mockResolvedValueOnce(Array.from({ length: 23 }, (_, i) => ({ id: `folder-${i}`, path: `目录-${String(i).padStart(2, "0")}` })));
    vi.mocked(listFiles).mockResolvedValueOnce([file(1), file(2), file(3), file(4)]);
    renderWithProviders(<SourcesPage />, { initialEntries: ["/w/ws/sources?view=list&page=2"] });
    expect(await screen.findByText("第 21–27 项 · 共 27 项")).toBeInTheDocument();
    expect(document.querySelectorAll(".file-library-folder-row")).toHaveLength(3);
    expect(screen.getByText("notes-4.md", { exact: true })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "多选", exact: true }));
    for (const row of document.querySelectorAll(".file-library-folder-row")) expect(within(row as HTMLElement).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getAllByRole("checkbox", { name: /^选择 notes-/ })).toHaveLength(4);
  });

  it("shows folders in an otherwise empty library and searches folder names", async () => {
    vi.mocked(listLibraryFolders).mockResolvedValueOnce([{ id: "study", path: "学习" }, { id: "work", path: "工作" }]);
    vi.mocked(listFiles).mockResolvedValueOnce([]);
    renderWithProviders(<SourcesPage />, { initialEntries: ["/w/ws/sources?view=list"] });
    expect(await screen.findByRole("button", { name: "进入目录 学习", exact: true })).toBeInTheDocument();
    expect(screen.queryByText("还没有资料")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "搜索资料" }), { target: { value: "工作" } });
    expect(screen.getByRole("button", { name: "进入目录 工作", exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "进入目录 学习", exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText("没有符合条件的资料")).not.toBeInTheDocument();
  });

  it("shows only unfiled files in the unfiled directory", async () => {
    vi.mocked(listFiles).mockResolvedValueOnce([file(1, { folder_id: "ai" }), file(2)]);
    renderWithProviders(<SourcesPage />, { initialEntries: ["/w/ws/sources?folder=unfiled&view=list"] });
    expect(await screen.findByText("notes-2.md", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText("notes-1.md", { exact: true })).not.toBeInTheDocument();
  });

  it("places uploaded files in the active virtual directory", async () => {
    vi.mocked(listLibraryFolders).mockResolvedValueOnce([{ id: "ai", path: "学习/AI" }]);
    vi.mocked(uploadFile).mockResolvedValueOnce(file(30));
    const { container } = renderWithProviders(<SourcesPage />, { initialEntries: ["/w/ws/sources?folder=ai&view=list"] });
    await waitFor(() => expect(screen.getByRole("button", { name: "选择虚拟目录" })).toHaveTextContent("学习/AI"));
    expect(screen.getByRole("button", { name: "AI 整理", exact: true })).toBeDisabled();
    await userEvent.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, new File(["notes"], "notes.md"));
    await waitFor(() => expect(moveLibraryFiles).toHaveBeenCalledWith(["30"], "ai"));
    await waitFor(() => expect(screen.getByRole("button", { name: "上传资料" })).toBeEnabled());
  });

  it("filters files by virtual directory without losing the current preview", async () => {
    vi.mocked(listLibraryFolders).mockResolvedValueOnce([{ id: "ai", path: "学习/AI" }]);
    vi.mocked(listFiles).mockResolvedValueOnce([file(1, { folder_id: "ai" }), file(2)]);
    renderWithProviders(<SourcesPage />, { initialEntries: ["/w/ws/sources?folder=ai&view=list&preview=2"] });
    expect(await screen.findByText("notes-1.md", { exact: true })).toBeInTheDocument();
    expect(within(document.querySelector(".file-library-results") as HTMLElement).queryByText("notes-2.md", { exact: true })).not.toBeInTheDocument();
    expect(screen.getByText("内容：notes-2.md")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "选择虚拟目录" })).toHaveTextContent("学习/AI");
  });

  it("restores the URL page and size, validates jumps, and resets on search", async () => {
    vi.mocked(listFiles).mockResolvedValueOnce(Array.from({ length: 85 }, (_, i) => file(i + 1)));
    const user = userEvent.setup();
    renderWithProviders(<SourcesPage />, { initialEntries: ["/w/ws/sources?page=2&pageSize=40"] });
    expect(await screen.findByText("第 41–80 项 · 共 85 项")).toBeInTheDocument();
    const pagination = within(screen.getByRole("navigation", { name: "分页" }));
    expect(pagination.getByRole("button", { name: "第 2 页" })).toHaveAttribute("aria-current", "page");
    const jump = pagination.getByRole("textbox", { name: "跳转页码" });
    await user.type(jump, "4{Enter}");
    expect(pagination.getByRole("alert")).toHaveTextContent("请输入 1–3 的整数页码");
    await user.clear(jump);
    await user.type(jump, "3{Enter}");
    expect(screen.getByText("第 81–85 项 · 共 85 项")).toBeInTheDocument();
    await user.selectOptions(pagination.getByRole("combobox"), "60");
    expect(screen.getByText("第 1–60 项 · 共 85 项")).toBeInTheDocument();
    await user.click(pagination.getByRole("button", { name: "第 2 页" }));
    expect(screen.getByText("第 61–85 项 · 共 85 项")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "搜索资料" }), { target: { value: "notes" } });
    expect(screen.getByText("第 1–60 项 · 共 85 项")).toBeInTheDocument();
    expect(listFiles).toHaveBeenCalledTimes(1);
  });

  it("keeps the open file visible when search filters it out", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SourcesPage />, { initialEntries: ["/w/ws/sources?preview=21"] });
    expect(await screen.findByText("内容：notes-21.md")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "搜索资料" }), { target: { value: "nothing-matches" } });
    expect(screen.getByText("没有符合条件的资料")).toBeInTheDocument();
    expect(screen.getByText("内容：notes-21.md")).toBeInTheDocument();
    await user.click(within(screen.getByRole("complementary", { name: "快速预览" })).getByRole("button", { name: "关闭快速预览" }));
    expect(screen.queryByText("内容：notes-21.md")).not.toBeInTheDocument();
  });

  it("keeps the search input focused while URL filters and results update", async () => {
    const user = userEvent.setup();
    function SearchParams() { return <output>{useLocation().search}</output>; }
    renderWithProviders(
      <RouteMotion><SourcesPage /><SearchParams /></RouteMotion>,
      { initialEntries: ["/w/ws/sources?view=list&page=2"] },
    );
    const search = await screen.findByRole("textbox", { name: "搜索资料" });
    await user.type(search, "notes-21");
    expect(search).toHaveValue("notes-21");
    expect(search).toHaveFocus();
    expect(screen.getByText("?view=list&page=1&q=notes-21")).toBeInTheDocument();
    expect(screen.getByText("notes-21.md", { exact: true })).toBeInTheDocument();

    await user.keyboard("z");
    expect(search).toHaveFocus();
    expect(screen.getByText("没有符合条件的资料")).toBeInTheDocument();
    await user.keyboard("{Backspace}");
    expect(screen.getByText("notes-21.md", { exact: true })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "清空搜索" }));
    expect(search).toHaveFocus();
    expect(search).toHaveValue("");
    expect(screen.getByText("?view=list&page=1")).toBeInTheDocument();
    expect(listFiles).toHaveBeenCalledTimes(1);
  });

  it("applies a composed search only after the input method commits it", async () => {
    vi.mocked(listFiles).mockResolvedValueOnce([file(1, { original_name: "研究笔记.md" })]);
    mount();
    const search = await screen.findByRole("textbox", { name: "搜索资料" });
    fireEvent.compositionStart(search);
    fireEvent.change(search, { target: { value: "yanjiu" } });
    expect(search).toHaveValue("yanjiu");
    expect(screen.getByText("研究笔记.md", { exact: true })).toBeInTheDocument();
    expect(screen.queryByLabelText("已应用的筛选")).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: "研究" } });
    fireEvent.compositionEnd(search, { data: "研究" });
    expect(search).toHaveValue("研究");
    expect(screen.getByText("搜索：研究")).toBeInTheDocument();
  });

  it("keeps a batch uploading after the last-started file finishes, then refreshes once", async () => {
    let finishFirst!: (record: FileRecord) => void;
    vi.mocked(uploadFile)
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockResolvedValueOnce(file(23));
    const user = userEvent.setup();
    const { container } = mount();
    await screen.findByRole("button", { name: "上传资料" });
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await user.upload(input, [new File(["slow"], "slow.md"), new File(["fast"], "fast.md")]);
    expect(await screen.findByText("上传 · 已处理 1/2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "上传中…" })).toBeDisabled();
    expect(listFiles).toHaveBeenCalledTimes(1);
    finishFirst(file(22));
    expect(await screen.findByText("上传 · 已处理 2/2")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "上传资料" })).toBeEnabled());
    expect(listFiles).toHaveBeenCalledTimes(2);
  });

  it("shows the exact file and reason when indexing fails", async () => {
    vi.mocked(pollParseJob).mockRejectedValueOnce(new Error("解析器不可用"));
    const user = userEvent.setup();
    mount();
    await screen.findByRole("button", { name: "查看 notes-21.md" });
    await user.click(screen.getByRole("button", { name: "多选", exact: true }));
    await user.click(screen.getByRole("checkbox", { name: "选择 notes-21.md" }));
    await user.click(screen.getByRole("button", { name: /批量建索引/ }));
    expect(await screen.findByText("批量索引 · 已处理 1/1 · 1 项失败")).toBeInTheDocument();
    expect(screen.getByText("解析器不可用").closest("li")).toHaveTextContent("notes-21.md");
  });

  it("offers individual download for a file too large to package", async () => {
    vi.mocked(listFiles).mockResolvedValueOnce([file(21, { size_bytes: 21 * 1024 * 1024 })]);
    const user = userEvent.setup();
    mount();
    await screen.findByRole("button", { name: "查看 notes-21.md" });
    await user.click(screen.getByRole("button", { name: "多选", exact: true }));
    await user.click(screen.getByRole("checkbox", { name: "选择 notes-21.md" }));
    await user.click(screen.getByRole("button", { name: "批量下载" }));
    const dialog = within(await screen.findByRole("dialog", { name: "批量下载" }));
    await user.click(dialog.getByRole("button", { name: "打包 ZIP" }));
    expect(await dialog.findByText("超过剩余打包容量，请单独下载此文件。")).toBeInTheDocument();
    expect(await dialog.findByRole("button", { name: "单独下载" })).toBeEnabled();
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it("starts in a paginated grid and sorts across the entire collection", async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByRole("button", { name: "查看 notes-21.md" });
    expect(screen.getByRole("button", { name: "网格视图" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getAllByRole("article")).toHaveLength(20);
    expect(screen.getByText("第 1–20 项 · 共 21 项")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "large.zip" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "下一页" }));
    expect(screen.getByText("第 21–21 项 · 共 21 项")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "排序：最近上传" }));
    await user.click(screen.getByRole("menuitem", { name: "大小从大到小" }));
    expect(screen.getAllByRole("article")[0]).toHaveTextContent("large.zip");
  });

  it("keeps index counts inside the filter menu and combines them with filename search", async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByRole("button", { name: "查看 notes-21.md" });
    // 一级导航只留文件来源；索引状态不再常驻成第二层导航。
    expect(screen.getByRole("navigation", { name: "文件来源" })).toBeInTheDocument();
    const toolbar = within(document.querySelector(".file-library-toolbar") as HTMLElement);
    expect(toolbar.getByRole("button", { name: "筛选资料" })).toBeInTheDocument();
    expect(toolbar.queryByRole("button", { name: /可问答/ })).not.toBeInTheDocument();
    expect(toolbar.queryByRole("button", { name: /未建索引/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "其他状态" })).not.toBeInTheDocument();
    await applyStatusFilter(user, /仅附件\s*2/);
    // 统计口径仍然互斥：可问答 1、仅附件 2、未建索引 16。
    await user.click(screen.getByRole("button", { name: "筛选资料" }));
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getByRole("menuitem", { name: /可问答\s*1/ })).toBeInTheDocument();
    expect(menu.getByRole("menuitem", { name: /仅附件\s*2/ })).toBeInTheDocument();
    expect(menu.getByRole("menuitem", { name: /未建索引\s*16/ })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    // 用过的筛选条件才显示成可移除的标签。
    expect(screen.getByRole("button", { name: "移除筛选 状态：仅附件" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "搜索资料" }), { target: { value: "DIAGRAM" } });
    expect(screen.getByText("第 1–1 项 · 共 1 项")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "diagram.svg" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "large.zip" })).not.toBeInTheDocument();
    // 清除筛选后回到全部资料，标签随之消失。
    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.queryByRole("button", { name: /移除筛选/ })).not.toBeInTheDocument();
    expect(screen.getByText("第 1–20 项 · 共 21 项")).toBeInTheDocument();
  });

  it("shows previews only in grid mode and keeps the selection across views", async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByRole("button", { name: "查看 notes-21.md" });
    await applyStatusFilter(user, /仅附件\s*2/);
    expect(document.querySelector("img[src='/preview/2']")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "选择 diagram.svg" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "多选" }));
    await user.click(screen.getByRole("checkbox", { name: "选择 diagram.svg" }));
    expect(screen.getByRole("button", { name: "批量下载" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "批量建索引" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "列表视图" }));
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(document.querySelector("img[src='/preview/2']")).toBeNull();
    expect(screen.getByRole("checkbox", { name: "选择 diagram.svg" })).toBeChecked();
    await user.click(screen.getByRole("checkbox", { name: "全选当前页" }));
    expect(screen.getByText("已选 2 项")).toBeInTheDocument();
  });

  it("switches content in place and moves metadata behind its own action", async () => {
    vi.mocked(listFiles).mockResolvedValueOnce([
      file(1, { original_name: "archive.zip", parse_capability: "attachment_only", origin: "conversation", source_session_id: "chat", source_session_title: "来源对话" }),
      file(2, { origin: "conversation", parse_status: "indexed" }),
    ]);
    const user = userEvent.setup();
    mount();
    const trigger = await screen.findByRole("button", { name: "查看 archive.zip" });
    await user.click(trigger);
    const preview = await screen.findByRole("complementary", { name: "快速预览" });
    expect(within(preview).getByText("内容：archive.zip")).toBeInTheDocument();
    expect(screen.queryByText("仅附件")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(within(preview).getByRole("button", { name: "文件信息" }));
    const info = within(await screen.findByRole("dialog", { name: "文件信息" }));
    expect(info.getByRole("button", { name: /来源对话/ })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(preview).toBeInTheDocument();
    const next = screen.getByRole("button", { name: "查看 notes-2.md" });
    await user.click(next);
    expect(within(preview).getByText("内容：notes-2.md")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "搜索资料" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(preview).not.toBeInTheDocument();
    expect(next).toHaveFocus();
  });

  it("opens the reader on double click and retains the library filters", async () => {
    const user = userEvent.setup();
    function Reader() { return <output>{decodeURIComponent(useLocation().search)}</output>; }
    renderWithProviders(<Routes>
      <Route path="/w/:workspaceId/sources" element={<SourcesPage />} />
      <Route path="/w/:workspaceId/documents/:fileId" element={<Reader />} />
    </Routes>, { initialEntries: ["/w/ws/sources?q=notes-21"] });
    await user.dblClick(await screen.findByRole("button", { name: "查看 notes-21.md" }));
    expect(await screen.findByText("?fromLibrary=?q=notes-21&preview=21")).toBeInTheDocument();
  });

  it("asks about selected files without previewing and can reference them in an existing session", async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByRole("button", { name: "查看 notes-21.md" });
    await user.click(screen.getByRole("button", { name: "多选" }));
    await user.click(screen.getByRole("checkbox", { name: "选择 notes-21.md" }));
    await user.click(screen.getByRole("checkbox", { name: "选择 notes-20.md" }));
    await user.click(screen.getByRole("button", { name: "联合提问" }));
    const context = await screen.findByTestId("file-chat-context");
    expect(context).toHaveTextContent(/notes-20\.md.*notes-21\.md/);
    expect(screen.queryByRole("complementary", { name: "快速预览" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "添加到会话" }));
    await user.click(await screen.findByRole("button", { name: "已有会话" }));
    expect(context).toHaveAttribute("data-session-id", "saved");
  });

  it("opens details on demand and allows retrying a failed file", async () => {
    vi.mocked(parseFile).mockRejectedValueOnce(new Error("重试未完成"));
    const user = userEvent.setup();
    mount();
    expect(listDocumentRevisions).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "打开 notes-3.md 的更多操作" }));
    await user.click(await screen.findByRole("menuitem", { name: "解析与引用诊断" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/解析器未能读取此文档/)).toBeInTheDocument();
    expect(await dialog.findByText("0 段")).toBeInTheDocument();
    expect(listDocumentRevisions).toHaveBeenCalledWith("3");
    fireEvent.click(dialog.getByRole("button", { name: "重新解析" }));
    await waitFor(() => expect(parseFile).toHaveBeenCalledWith("3"));
    expect(await dialog.findByRole("button", { name: "重新解析" })).toBeEnabled();
  });

  it("merges file type filtering into the unified filter menu and preserves workspace state across preview/chat switching", async () => {
    vi.mocked(listFiles).mockResolvedValueOnce([
      file(1, { original_name: "exploration-note.html", mime_type: "text/html" }),
      file(2, { original_name: "photo.png", mime_type: "image/png", parse_capability: "attachment_only" }),
    ]);
    const user = userEvent.setup();
    mount();
    await screen.findByRole("button", { name: "查看 exploration-note.html" });

    // File type filter is merged inside the unified filter menu.
    await user.click(screen.getByRole("button", { name: "筛选资料" }));
    const menu = within(await screen.findByRole("menu"));
    await user.click(menu.getByRole("menuitem", { name: /图片/ }));
    expect(screen.getByRole("button", { name: "移除筛选 类型：图片" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "photo.png" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "exploration-note.html" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "清除筛选" }));

    // Open HTML file in unified FileWorkspace and switch between Preview and AI Chat without unmounting.
    await user.click(screen.getByRole("button", { name: "查看 exploration-note.html" }));
    const preview = await screen.findByRole("complementary", { name: "快速预览" });
    expect(within(preview).getByText("内容：exploration-note.html")).toBeInTheDocument();

    // Check HTML sandbox notice is tucked inside File Info dialog.
    await user.click(within(preview).getByRole("button", { name: "文件信息" }));
    const infoDialog = within(await screen.findByRole("dialog", { name: "文件信息" }));
    expect(infoDialog.getByText(/HTML 内联脚本在隔离沙箱中运行/)).toBeInTheDocument();
    await user.keyboard("{Escape}");

    // Switch to AI Chat via unified tablist; preview stays mounted and chat receives the current file.
    const tablist = within(screen.getByRole("tablist", { name: "工作台视图" }));
    await user.click(tablist.getByRole("tab", { name: "AI 对话" }));
    expect(await screen.findByTestId("file-chat-context")).toHaveTextContent("exploration-note.html");
    expect(screen.getByRole("complementary", { name: "快速预览" })).toHaveAttribute("data-pane-active", "false");

    // Switch back to Preview; chat stays mounted.
    await user.click(tablist.getByRole("tab", { name: "文件预览" }));
    expect(screen.getByRole("complementary", { name: "快速预览" })).toHaveAttribute("data-pane-active", "true");
    expect(screen.getByTestId("file-chat-context")).toBeInTheDocument();

    // Return to library closes workspace.
    await user.click(screen.getByRole("button", { name: "返回资料库" }));
    expect(screen.queryByRole("complementary", { name: "快速预览" })).not.toBeInTheDocument();
  });

  it("defaults to compact list view on mobile viewports", async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn((query: string) => ({
      matches: query.includes("767px"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as typeof window.matchMedia;
    try {
      mount();
      await screen.findByRole("table");
      expect(screen.getByRole("button", { name: "列表视图" })).toHaveAttribute("aria-pressed", "true");
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("resizes the left file list pane by dragging, keyboard, and double-click reset", async () => {
    window.localStorage.removeItem("lg-library-list-width");
    mount();
    await screen.findByRole("button", { name: "查看 notes-21.md" });
    fireEvent.click(screen.getByRole("button", { name: "查看 notes-21.md" }));
    const resizer = await screen.findByRole("separator", { name: "调整文件列表栏宽度" });
    const pageRoot = document.querySelector(".file-library-page") as HTMLElement;
    expect(pageRoot.style.getPropertyValue("--library-list-width")).toBe("300px");

    fireEvent.pointerDown(resizer, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 300 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 410 });
    expect(pageRoot.style.getPropertyValue("--library-list-width")).toBe("410px");
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 410 });
    expect(window.localStorage.getItem("lg-library-list-width")).toBe("410");
    expect(resizer).toHaveAttribute("aria-valuenow", "410");

    fireEvent.keyDown(resizer, { key: "ArrowLeft" });
    expect(pageRoot.style.getPropertyValue("--library-list-width")).toBe("394px");
    expect(window.localStorage.getItem("lg-library-list-width")).toBe("394");

    fireEvent.doubleClick(resizer);
    expect(pageRoot.style.getPropertyValue("--library-list-width")).toBe("300px");
    expect(window.localStorage.getItem("lg-library-list-width")).toBe("300");

    fireEvent.pointerDown(resizer, { pointerId: 2, pointerType: "mouse", button: 0, clientX: 300 });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 120 });
    expect(pageRoot).toHaveAttribute("data-list-collapse-pending", "true");
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 120 });
    expect(pageRoot).toHaveAttribute("data-list-collapsed", "true");
    expect(pageRoot.style.getPropertyValue("--library-list-width")).toBe("300px");
    expect(screen.getByRole("button", { name: "展开文件列表" })).toBeInTheDocument();
  });
});
