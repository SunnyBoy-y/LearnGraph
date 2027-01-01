import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPracticeSession, generateExercises, getMastery } from "@/api";
import { getFile, listFilePage } from "@/api/files";
import { renderWithProviders } from "@/test/render";
import { englishReadingFile } from "@/test/fixtures/english-reading";
import { workspaceQueryKey } from "@/lib/query-keys";
import { toast } from "@/lib/notifications";
import { PracticeFreeTab } from "./practice-free-tab";

vi.mock("@/api", () => ({
  createPracticeSession: vi.fn(), generateExercises: vi.fn(),
  getMastery: vi.fn(), listGraphs: vi.fn(async () => []),
}));
vi.mock("@/api/files", () => ({ getFile: vi.fn(), listFilePage: vi.fn() }));
vi.mock("@/features/auth/auth-context-value", () => ({ useAuth: () => ({ workspaceId: "preview" }) }));
vi.mock("@/lib/notifications", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const nodes = Array.from({ length: 6 }, (_, i) => ({
  node_id: `node-${i + 1}`, label: `English ${i + 1}`, mastery_stars: 0,
  retrieval_state: "unverified", evidence_state: "none", attention_state: "normal", accepted_evidence_count: 0,
}));

beforeEach(() => {
  vi.mocked(getMastery).mockResolvedValue(nodes);
  vi.mocked(getFile).mockResolvedValue(englishReadingFile);
  vi.mocked(generateExercises).mockImplementation(async request => Array.from({ length: request.count ?? 1 }, (_, index) => ({
    id: `${request.node_id}-${index}`, generation_batch_id: `batch-${request.node_id}`,
  })) as Awaited<ReturnType<typeof generateExercises>>);
  vi.mocked(createPracticeSession).mockResolvedValue({ session: { id: "saved-session" } } as Awaited<ReturnType<typeof createPracticeSession>>);
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

function open(query = "node=node-1&material=1&file=english-reading") {
  return renderWithProviders(<PracticeFreeTab />, { initialEntries: [`/w/preview/practice?tab=free&${query}`] });
}

describe("explicit source-material practice", () => {
  it("presets an indexed authorized source once without generation or session writes", async () => {
    const { queryClient } = open();
    const remove = await screen.findByRole("button", { name: `移除资料：${englishReadingFile.original_name}` });
    expect(listFilePage).not.toHaveBeenCalled();
    expect(createPracticeSession).not.toHaveBeenCalled();
    expect(generateExercises).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "开始练习", exact: true })).toBeDisabled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(remove);
    await act(async () => { await queryClient.invalidateQueries({ queryKey: workspaceQueryKey("preview", "files") }); });
    expect(screen.queryByRole("button", { name: `移除资料：${englishReadingFile.original_name}` })).not.toBeInTheDocument();
  });

  it("does not silently replace an unavailable source with ordinary questions", async () => {
    vi.mocked(getFile).mockResolvedValue({ ...englishReadingFile, parse_status: "pending" });
    open();
    await screen.findByRole("alert");
    expect(screen.getByRole("button", { name: "开始练习", exact: true })).toBeDisabled();
    expect(screen.getByRole("button", { name: "只生成题目", exact: true })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "忽略原文预设" }));
    expect(screen.getByRole("button", { name: "开始练习", exact: true })).toBeEnabled();
    expect(createPracticeSession).not.toHaveBeenCalled();
  });

  it("keeps selected sources across indexed pages and searches", async () => {
    const other = { ...englishReadingFile, id: "file2", original_name: "second.pdf" };
    vi.mocked(listFilePage).mockImplementation(async options => ({
      page: options?.page ?? 1, page_size: 50, total_count: options?.q ? 1 : 51,
      items: options?.page === 2 || options?.q ? [other] : [englishReadingFile],
    }));
    open("node=node-1&material=1");
    fireEvent.click(await screen.findByRole("checkbox", { name: englishReadingFile.original_name }));
    expect(listFilePage).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "加载更多文件" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: other.original_name }));
    fireEvent.change(screen.getByLabelText("搜索参考资料"), { target: { value: "second" } });
    await waitFor(() => expect(listFilePage).toHaveBeenCalledWith(expect.objectContaining({
      status: "indexed", page: 1, q: "second", include_stats: false,
    }), expect.anything()));
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    for (const file of [englishReadingFile, other]) {
      expect(await screen.findByRole("button", { name: `移除资料：${file.original_name}` })).toBeInTheDocument();
    }
  });

  it("retains every generated node batch and reuses them only after an explicit start", async () => {
    open();
    await screen.findByRole("button", { name: `移除资料：${englishReadingFile.original_name}` });
    fireEvent.click(screen.getByRole("checkbox", { name: /选择知识点：English 2/ }));
    fireEvent.click(screen.getByRole("button", { name: "只生成题目", exact: true }));
    await screen.findByText("已生成 5 道题目，可开始练习。");
    expect(generateExercises).toHaveBeenCalledTimes(2);
    expect(generateExercises).toHaveBeenNthCalledWith(1, expect.objectContaining({ node_id: "node-1", count: 3, file_ids: [englishReadingFile.id] }));
    expect(generateExercises).toHaveBeenNthCalledWith(2, expect.objectContaining({ node_id: "node-2", count: 2 }));
    expect(createPracticeSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "开始练习", exact: true }));
    await waitFor(() => expect(createPracticeSession).toHaveBeenCalledTimes(1));
    expect(createPracticeSession).toHaveBeenCalledWith(expect.objectContaining({
      mode: "material", generation_batch_ids: ["batch-node-1", "batch-node-2"], count: 5,
      file_ids: [englishReadingFile.id], node_ids: ["node-1", "node-2"],
    }));
    expect(generateExercises).toHaveBeenCalledTimes(2);
  });

  it("invalidates the material batch when configuration changes", async () => {
    open();
    await screen.findByRole("button", { name: `移除资料：${englishReadingFile.original_name}` });
    fireEvent.click(screen.getByRole("button", { name: "只生成题目", exact: true }));
    await screen.findByText("已生成 5 道题目，可开始练习。");
    fireEvent.click(screen.getByRole("button", { name: "10 题" }));
    expect(screen.getByRole("button", { name: "开始练习", exact: true })).toBeDisabled();
    expect(screen.queryByText("已生成 5 道题目，可开始练习。")).not.toBeInTheDocument();
    expect(createPracticeSession).not.toHaveBeenCalled();
  });

  it("preserves ordinary unscoped practice", async () => {
    open("node=node-1");
    fireEvent.click(await screen.findByRole("button", { name: "开始练习", exact: true }));
    await waitFor(() => expect(createPracticeSession).toHaveBeenCalledWith(expect.objectContaining({ mode: "custom", file_ids: [] })));
    expect(generateExercises).not.toHaveBeenCalled();
  });

  it("does not silently truncate a large generation request", async () => {
    open("node=node-1");
    fireEvent.click(await screen.findByRole("button", { name: "15 题" }));
    fireEvent.click(screen.getByRole("button", { name: "只生成题目", exact: true }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(generateExercises).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "10 题" }));
    fireEvent.click(screen.getByRole("button", { name: "全选当前列表" }));
    fireEvent.click(screen.getByRole("button", { name: "只生成题目", exact: true }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    expect(generateExercises).not.toHaveBeenCalled();
  });

  it("does not start after a partial generation failure", async () => {
    vi.mocked(generateExercises).mockRejectedValueOnce(new Error("Fixture generation failed"));
    open();
    await screen.findByRole("button", { name: `移除资料：${englishReadingFile.original_name}` });
    fireEvent.click(screen.getByRole("button", { name: "只生成题目", exact: true }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Fixture generation failed"));
    expect(screen.getByRole("button", { name: "开始练习", exact: true })).toBeDisabled();
    expect(createPracticeSession).not.toHaveBeenCalled();
  });
});
