import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getFile, listDocumentRevisions, listFilePage, listFileStatistics, listFiles, parseFile, pollParseJob, uploadFile } from "@/api";
import { downloadFile } from "@/api/files";
import { RouteMotion } from "@/components/shared/route-motion";
import { renderWithProviders } from "@/test/render";
import type { FileRecord } from "@/types/files";
import { SourcesPage } from "./resource-pages";
import { compareFiles, fileCategory, fileOrigin, fileStatus } from "./file-library-model";

vi.mock("@/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api")>()),
  listFiles: vi.fn(),
  listFilePage: vi.fn(),
  listFileStatistics: vi.fn(),
  getFile: vi.fn(),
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
vi.mock("./document-chat-panel", () => ({
  DocumentChatPanel: ({ file, additionalFiles = [], sessionId, onAddFiles }: { file: FileRecord; additionalFiles?: FileRecord[]; sessionId: string; onAddFiles?: () => void }) => (
    <><output data-testid="file-chat-context" data-session-id={sessionId}>{[file, ...additionalFiles].map((item) => item.original_name).join(" | ")}</output>
    {onAddFiles ? <button onClick={onAddFiles}>添加资料</button> : null}</>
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

let libraryFiles: FileRecord[] = [];
function setFiles(files: FileRecord[]) { libraryFiles = files; }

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


function libraryPage(options: import("@/api/files").FilePageOptions = {}) {
    const scoped = libraryFiles.filter(file => !options.directory || file.directories?.some(dir => options.directory === 'default' ? dir.kind === 'session' : dir.id === options.directory));
    const origin_counts: Record<string, number> = { all: scoped.length };
    for (const file of scoped) { const origin = fileOrigin(file); origin_counts[origin] = (origin_counts[origin] ?? 0) + 1; }
    const originFiles = scoped.filter(file => !options.origin || options.origin === 'all' || fileOrigin(file) === options.origin);
    const counts: Record<string, number> = { all: originFiles.length };
    for (const file of originFiles) { const status = fileStatus(file); counts[status] = (counts[status] ?? 0) + 1; }
    const matches = originFiles.filter(file => (!options.q || file.original_name.toLowerCase().includes(options.q.trim().toLowerCase()))
      && (!options.status || options.status === 'all' || fileStatus(file) === options.status)
      && (!options.category || options.category === 'all' || fileCategory(file) === options.category))
      .sort((a,b) => compareFiles(a,b,(options.sort ?? 'recent') as Parameters<typeof compareFiles>[2]));
    const page_size = options.page_size ?? 20;
    const page = Math.max(1, Math.min(options.page ?? 1, Math.ceil(matches.length / page_size) || 1));
    const directories = new Map<string, NonNullable<import('@/api/files').FilePage['directories']>[number]>();
    for (const file of libraryFiles) for (const dir of file.directories ?? []) {
      directories.set(dir.id, { ...dir, count: (directories.get(dir.id)?.count ?? 0) + 1 });
    }
    return { items: matches.slice((page - 1) * page_size, page * page_size), total_count: matches.length, page, page_size,
      counts, origin_counts, total_bytes: scoped.reduce((sum,file) => sum + file.size_bytes,0), directories: [...directories.values()] };
}

beforeEach(() => {
  vi.mocked(getFile).mockImplementation(async id => {
    const record = libraryFiles.find(file => file.id === id);
    if (!record) throw new Error('File not found');
    return record;
  });
  vi.mocked(listFilePage).mockImplementation(async options => libraryPage(options));
  vi.mocked(listFileStatistics).mockImplementation(async options => libraryPage(options));
  setFiles([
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
  it("does not restore a late select-all result after leaving selection mode", async () => {
    setFiles(Array.from({ length: 65 }, (_, index) => file(index + 1)));
    const implementation = vi.mocked(listFilePage).getMockImplementation()!;
    let release!: (page: Awaited<ReturnType<typeof listFilePage>>) => void;
    const pending = new Promise<Awaited<ReturnType<typeof listFilePage>>>(resolve => { release = resolve; });
    vi.mocked(listFilePage).mockImplementation(options => options?.page_size === 200 ? pending : implementation(options));
    const user = userEvent.setup();
    mount();
    await screen.findByRole('button', { name: '查看 notes-65.md' });
    await user.click(screen.getByRole('button', { name: '多选' }));
    await user.click(screen.getByRole('button', { name: '选择全部 65 个筛选结果' }));
    await user.click(screen.getByRole('button', { name: '完成' }));
    await act(async () => { release(await implementation({ page_size: 200 })); });
    expect(screen.queryByLabelText('批量操作')).not.toBeInTheDocument();
  });

  it("loads later picker pages on demand and reuses selected file metadata", async () => {
    setFiles(Array.from({ length: 65 }, (_, index) => file(index + 1)));
    const user = userEvent.setup();
    mount();
    const ask = await screen.findByLabelText('提问 notes-65.md');
    expect(ask).toHaveRole('button');
    await user.click(ask);
    await user.click(await screen.findByRole('button', { name: '添加资料' }));
    const dialog = within(await screen.findByRole('dialog', { name: '添加资料到当前对话' }));
    const firstPage = await dialog.findByLabelText('引用 notes-16.md');
    expect(firstPage).toHaveRole('checkbox');
    expect(firstPage).toBeVisible();
    expect(dialog.queryByLabelText('引用 notes-1.md')).not.toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: '加载更多资料' }));
    const nextPage = await dialog.findByLabelText('引用 notes-1.md');
    expect(nextPage).toHaveRole('checkbox');
    expect(nextPage).toBeVisible();
    await user.click(nextPage);
    expect(screen.getByTestId('file-chat-context')).toHaveTextContent('notes-65.md | notes-1.md');
    expect(listFilePage).toHaveBeenCalledWith(expect.objectContaining({ page: 2, page_size: 50 }), expect.anything());
    expect(vi.mocked(getFile).mock.calls.some(([id]) => id === '1')).toBe(false);
  }, 15_000);

  it("downloads the full filtered selection only after an explicit select-all action", async () => {
    setFiles(Array.from({ length: 65 }, (_, index) => file(index + 1)));
    const user = userEvent.setup();
    mount();
    await screen.findByRole('button', { name: '查看 notes-65.md' });
    expect(vi.mocked(listFilePage).mock.calls.some(([options]) => options?.page_size === 200)).toBe(false);
    await user.click(screen.getByRole('button', { name: '多选' }));
    await user.click(screen.getByRole('button', { name: '选择全部 65 个筛选结果' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '取消全选筛选结果' })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: '下一页' }));
    expect(await screen.findByRole('checkbox', { name: '选择 notes-45.md' })).toBeChecked();
    expect(listFiles).not.toHaveBeenCalled();
  });

  it("fetches bounded pages and retains explicitly selected files across pages", async () => {
    setFiles(Array.from({ length: 65 }, (_, index) => file(index + 1)));
    const user = userEvent.setup();
    mount();
    await screen.findByRole('button', { name: '查看 notes-65.md' });
    expect(listFilePage).toHaveBeenCalledWith(expect.objectContaining({ page: 1, page_size: 20 }), expect.anything());
    expect(listFiles).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '多选' }));
    await user.click(screen.getByRole('checkbox', { name: '选择 notes-65.md' }));
    await user.click(screen.getByRole('button', { name: '下一页' }));
    await screen.findByRole('checkbox', { name: '选择 notes-45.md' });
    await user.click(screen.getByRole('checkbox', { name: '选择 notes-45.md' }));
    await user.click(screen.getByRole('button', { name: '联合提问' }));
    expect(await screen.findByTestId('file-chat-context')).toHaveTextContent('notes-65.md | notes-45.md');
    expect(listFilePage).toHaveBeenCalledWith(expect.objectContaining({ page: 2, page_size: 20 }), expect.anything());
    expect(listFileStatistics).toHaveBeenCalledTimes(1);
    expect(vi.mocked(listFilePage).mock.calls.every(([options]) => options?.include_stats === false)).toBe(true);
    expect(listFiles).not.toHaveBeenCalled();
  });

  it("debounces remote filename search without downloading the entire library", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(await screen.findByRole('textbox', { name: '搜索资料' }), 'notes-21');
    await waitFor(() => expect(listFilePage).toHaveBeenCalledWith(expect.objectContaining({ q: 'notes-21' }), expect.anything()));
    expect(vi.mocked(listFilePage).mock.calls.filter(([options]) => options?.q)).toHaveLength(1);
    expect(listFiles).not.toHaveBeenCalled();
  });

  it("omits AI organize, virtual folder bar, paper search, and vocabulary buttons from the library page", async () => {
    setFiles([file(1)]);
    renderWithProviders(<SourcesPage />, { initialEntries: ["/w/ws/sources?view=grid"] });
    expect(await screen.findByText("notes-1.md", { exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "AI 整理" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("虚拟目录")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "论文检索与渠道" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "生词本" })).not.toBeInTheDocument();
  });

  it("uses the file grid for directories and keeps keyboard navigation and list view", async () => {
    setFiles(Array.from({ length: 6 }, (_, i) =>
      file(i + 1, { directories: [{ id: `p${i}`, title: `课程${i}`, kind: "project" }] })));
    const user = userEvent.setup();
    renderWithProviders(<SourcesPage />, { initialEntries: ["/w/ws/sources?view=grid"] });
    const folders = within(await screen.findByRole("region", { name: "文件夹" }));
    const tile = folders.getByRole("button", { name: /课程0/ });
    expect(tile).toHaveClass("file-library-card");
    expect(tile.parentElement).toHaveClass("file-library-grid");
    expect(screen.getByText("notes-1.md").closest("article")?.parentElement).toHaveClass("file-library-grid");
    await user.click(folders.getByRole("button", { name: /展开全部/ }));
    expect(folders.getByRole("button", { name: /课程5/ })).toBeVisible();
    tile.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByText("notes-1.md")).toBeVisible();
    expect(screen.queryByText("notes-2.md")).not.toBeInTheDocument();
    await user.click(folders.getByRole("button", { name: "全部目录" }));
    await user.click(screen.getByRole("button", { name: "列表视图" }));
    expect(folders.getByRole("button", { name: /课程0/ })).not.toHaveClass("file-library-card");
  });

  it("restores the URL page and size, validates jumps, and resets on search", async () => {
    setFiles(Array.from({ length: 85 }, (_, i) => file(i + 1)));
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
    expect(await screen.findByText("第 1–60 项 · 共 85 项")).toBeInTheDocument();
    await user.click(pagination.getByRole("button", { name: "第 2 页" }));
    expect(screen.getByText("第 61–85 项 · 共 85 项")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "搜索资料" }), { target: { value: "notes" } });
    expect(await screen.findByText("第 1–60 项 · 共 85 项")).toBeInTheDocument();
    expect(listFiles).not.toHaveBeenCalled();
  });

  it("keeps the open file visible when search filters it out", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SourcesPage />, { initialEntries: ["/w/ws/sources?preview=21"] });
    expect(await screen.findByText("内容：notes-21.md")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "搜索资料" }), { target: { value: "nothing-matches" } });
    expect(await screen.findByText("没有符合条件的资料")).toBeInTheDocument();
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
    expect(await screen.findByText("notes-21.md", { exact: true })).toBeInTheDocument();

    await user.keyboard("z");
    expect(search).toHaveFocus();
    expect(await screen.findByText("没有符合条件的资料")).toBeInTheDocument();
    await user.keyboard("{Backspace}");
    expect(await screen.findByText("notes-21.md", { exact: true })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "清空搜索" }));
    expect(search).toHaveFocus();
    expect(search).toHaveValue("");
    expect(screen.getByText("?view=list&page=1")).toBeInTheDocument();
    expect(listFiles).not.toHaveBeenCalled();
  });

  it("applies a composed search only after the input method commits it", async () => {
    setFiles([file(1, { original_name: "研究笔记.md" })]);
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
    expect(listFiles).not.toHaveBeenCalled();
    finishFirst(file(22));
    expect(await screen.findByText("上传 · 已处理 2/2")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "上传资料" })).toBeEnabled());
    expect(listFilePage).toHaveBeenCalledTimes(2);
    expect(listFileStatistics).toHaveBeenCalledTimes(2);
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
    setFiles([file(21, { size_bytes: 21 * 1024 * 1024 })]);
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
    expect(await screen.findByText("第 1–20 项 · 共 21 项")).toBeInTheDocument();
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
    expect(await screen.findByText("第 1–1 项 · 共 1 项")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "diagram.svg" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "large.zip" })).not.toBeInTheDocument();
    // 清除筛选后回到全部资料，标签随之消失。
    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.queryByRole("button", { name: /移除筛选/ })).not.toBeInTheDocument();
    expect(await screen.findByText("第 1–20 项 · 共 21 项")).toBeInTheDocument();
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
    setFiles([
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
    expect(context).toHaveTextContent("notes-21.md | notes-20.md");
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
    setFiles([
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
