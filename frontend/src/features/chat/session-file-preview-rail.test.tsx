import "@/test/pdfjs-polyfills";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listSessionFiles } from "@/api";
import { listSessionArchive, readSessionArchiveEntry, readWorkspaceFile } from "@/api/files";
import { renderWithProviders } from "@/test/render";
import type { SessionFile } from "@/types/files";
import { SessionFilePreviewRail } from "./right-rail-panels";
import { SessionFilePreviewTab } from "./session-file-preview";
import { sessionFilePath } from "@/lib/session-files";

vi.mock("@/api", () => ({ listSessionFiles: vi.fn() }));
vi.mock('@/api/deployment',()=>({fetchDeploymentProfile:vi.fn(async()=>({deployment_profile:'self_hosted_team'}))}));
vi.mock("@/api/files", () => ({ readWorkspaceFile: vi.fn(), downloadFile: vi.fn(), fileStreamUrl: vi.fn(), listSessionArchive: vi.fn(), readSessionArchiveEntry: vi.fn() }));
vi.mock("@/components/resources/file-preview-content", () => ({
  FilePreviewContent: ({ filename, fileId }: { filename: string; fileId: string }) => <div data-testid="file-preview" data-file-id={fileId}>{filename} 内容</div>,
}));

function file(filename: string, path: string | null = null, fileId: string | null = filename): SessionFile {
  return { file_id: fileId, filename, path, mime_type: "text/plain", size_bytes: 120, origin: "session_workspace", relation: null, source: null, message_id: null, is_image: false, storage_status: "stored", prompt_summary: null, created_at: null };
}
const fixtures = [file("index.html", "dist/index.html"), file("index.html", "src/index.html", "source-index"), file("package.json"), file("shot.mjs", "tools/shot.mjs", null)];

beforeEach(() => { vi.mocked(listSessionFiles).mockResolvedValue(fixtures); });

describe("session file directory and preview", () => {
  it("restores the last preview scroll position after its tab unmounts", () => {
    const item = file("long.txt");
    const view = renderWithProviders(<SessionFilePreviewTab workspaceId="ws" sessionId="one" file={item} />);
    const body = document.querySelector(".session-file-preview-panel > .right-rail-files__preview-body") as HTMLElement;
    body.scrollTop = 640;
    fireEvent.scroll(body);
    expect(localStorage.getItem(`learngraph:session-file-preview-scroll:v1:${JSON.stringify(["ws", "one", "long.txt"])}`)).toBe("640");

    view.unmount();
    renderWithProviders(<SessionFilePreviewTab workspaceId="ws" sessionId="one" file={item} />);
    const restored = document.querySelector(".session-file-preview-panel > .right-rail-files__preview-body") as HTMLElement;
    expect(restored.scrollTop).toBe(640);
  });

  it("starts with a directory, opens a full-rail preview and returns to the same expanded folder", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SessionFilePreviewRail workspaceId="ws" sessionId="one" />);
    await screen.findByRole("navigation", { name: "文件目录" });
    expect(screen.queryByTestId("file-preview")).not.toBeInTheDocument();
    const folder = screen.getByText("dist").closest("details")!;
    expect(folder).not.toHaveAttribute("open");
    await user.click(within(folder).getByText("dist"));
    expect(folder).toHaveAttribute("open");
    const entry = screen.getByRole("button", { name: "预览 dist/index.html" });
    await user.click(entry);
    expect(await screen.findByTestId("file-preview")).toHaveAttribute("data-file-id", "index.html");
    expect(screen.getByLabelText("文件列表")).not.toBeVisible();
    expect(screen.queryByRole("button", { name: "刷新会话文件" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "关闭预览，返回文件列表" }));
    expect(screen.queryByTestId("file-preview")).not.toBeInTheDocument();
    expect(folder).toHaveAttribute("open");
    await waitFor(() => expect(entry).toHaveFocus());
    await user.click(screen.getByText("src"));
    await user.click(screen.getByRole("button", { name: "预览 src/index.html" }));
    expect(screen.getByTestId("file-preview")).toHaveAttribute("data-file-id", "source-index");
    fireEvent.keyDown(screen.getByRole("button", { name: "关闭预览，返回文件列表" }), { key: "Escape" });
    expect(screen.queryByTestId("file-preview")).not.toBeInTheDocument();
  });

  it("keeps a closed preview closed when files refresh", async () => {
    const user = userEvent.setup();
    const { queryClient } = renderWithProviders(<SessionFilePreviewRail workspaceId="ws" sessionId="one" />);
    await user.click(await screen.findByRole("button", { name: "预览 package.json" }));
    await user.click(screen.getByRole("button", { name: "关闭预览，返回文件列表" }));
    await user.click(screen.getByRole("button", { name: "刷新会话文件" }));
    await waitFor(() => expect(listSessionFiles).toHaveBeenCalledTimes(2));
    await act(async () => { queryClient.setQueryData(["workspaces", "ws", "sessions", "one", "files"], [...fixtures, file("new.txt")]); });
    expect(screen.queryByTestId("file-preview")).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "预览 new.txt" })).toBeVisible();
  });

  it("does not carry a selected file into another session", async () => {
    const user = userEvent.setup();
    const view = renderWithProviders(<SessionFilePreviewRail workspaceId="ws" sessionId="one" />);
    await user.click(await screen.findByRole("button", { name: "预览 package.json" }));
    view.rerender(<SessionFilePreviewRail workspaceId="ws" sessionId="two" />);
    await screen.findByRole("navigation", { name: "文件目录" });
    expect(screen.queryByTestId("file-preview")).not.toBeInTheDocument();
  });

  it("returns to the list if a selected file disappears", async () => {
    const user = userEvent.setup();
    const { queryClient } = renderWithProviders(<SessionFilePreviewRail workspaceId="ws" sessionId="one" />);
    await user.click(await screen.findByRole("button", { name: "预览 package.json" }));
    await act(async () => { queryClient.setQueryData(["workspaces", "ws", "sessions", "one", "files"], [file("new.txt")]); });
    await waitFor(() => expect(screen.queryByTestId("file-preview")).not.toBeInTheDocument());
    expect(await screen.findByRole("button", { name: "预览 new.txt" })).toBeVisible();
  });

  it("loads workspace-only content and enables download", async () => {
    vi.mocked(readWorkspaceFile).mockResolvedValue(new Blob(["console.log('preview')"], { type: "text/plain" }));
    const user = userEvent.setup();
    renderWithProviders(<SessionFilePreviewRail workspaceId="ws" sessionId="one" />);
    await user.click(await screen.findByText("tools"));
    await user.click(screen.getByRole("button", { name: "预览 tools/shot.mjs" }));
    expect(await screen.findByTestId("file-preview")).toHaveTextContent("shot.mjs 内容");
    expect(readWorkspaceFile).toHaveBeenCalledWith("one", "tools/shot.mjs", { signal: expect.any(AbortSignal) });
    expect(screen.getByRole("button", { name: "下载文件" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "关闭预览，返回文件列表" }));
    expect(screen.getByRole("navigation", { name: "文件目录" })).toBeVisible();
  });

  it("loads the ZIP directory first and treats member HTML as source", async () => {
    const archive = file("docs.zip", "work/docs.zip", null);
    vi.mocked(listSessionFiles).mockResolvedValue([archive]);
    vi.mocked(listSessionArchive).mockResolvedValue({ revision: "rev", entries: [{ index: 0, path: "docs/page.html", size: 32, directory: false }] });
    vi.mocked(readSessionArchiveEntry).mockResolvedValue(new Blob(["<h1>Source only</h1>"]));
    const user = userEvent.setup();
    renderWithProviders(<SessionFilePreviewRail workspaceId="ws" sessionId="one" />);
    await user.click(await screen.findByText("work"));
    await user.click(screen.getByRole("button", { name: "预览 work/docs.zip" }));
    const directory = await screen.findByRole("navigation", { name: "压缩包目录" });
    expect(readSessionArchiveEntry).not.toHaveBeenCalled();
    await user.click(within(directory).getByRole("button", { name: "docs" }));
    await user.click(within(directory).getByRole("button", { name: /page.html/ }));
    expect(await screen.findByTestId("file-preview")).toHaveTextContent("page.html.txt 内容");
    expect(readSessionArchiveEntry).toHaveBeenCalledWith("one", { path: "work/docs.zip" }, "rev", 0, { signal: expect.any(AbortSignal) });
  });

  it("keeps a cached preview closable after a background refresh fails", async () => {
    const user = userEvent.setup();
    const { queryClient } = renderWithProviders(<SessionFilePreviewRail workspaceId="ws" sessionId="one" />);
    await user.click(await screen.findByRole("button", { name: "预览 package.json" }));
    vi.mocked(listSessionFiles).mockRejectedValueOnce(new Error("offline"));
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ["workspaces", "ws", "sessions", "one", "files"] }); });
    expect(screen.getByTestId("file-preview")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "关闭预览，返回文件列表" }));
    expect(screen.getByRole("navigation", { name: "文件目录" })).toBeVisible();
  });

  it("does not fetch files for a new session", () => {
    renderWithProviders(<SessionFilePreviewRail workspaceId="ws" sessionId="new" />);
    expect(screen.getByText("新会话还没有文件")).toBeVisible();
    expect(listSessionFiles).not.toHaveBeenCalled();
  });

  it("inherits project files immediately for a new draft session in a project", async () => {
    renderWithProviders(<SessionFilePreviewRail workspaceId="ws" sessionId="new" draftProjectId="proj-1" />);
    await waitFor(() => expect(listSessionFiles).toHaveBeenCalledWith("project:proj-1"));
    expect(await screen.findByRole("button", { name: "预览 package.json" })).toBeVisible();
  });

  it("normalizes directory separators without inventing folders for attachments", () => {
    expect(sessionFilePath(file("a.txt", "src\\nested\\a.txt"))).toBe("src/nested/a.txt");
    expect(sessionFilePath(file("a.txt", "./src//a.txt"))).toBe("src/a.txt");
    expect(sessionFilePath(file("a.txt"))).toBe("a.txt");
  });

  it("sorts session files by name, time, size, and type and persists the selection", async () => {
    localStorage.removeItem("learngraph:session-files-sort:v1");
    vi.mocked(listSessionFiles).mockResolvedValue([
      { ...file("alpha.txt"), size_bytes: 500, created_at: "2026-12-10T00:00:00Z" },
      { ...file("beta.md"), size_bytes: 100, created_at: "2026-12-12T00:00:00Z" },
      { ...file("gamma.csv"), size_bytes: 300, created_at: "2026-12-11T00:00:00Z" },
    ]);
    const user = userEvent.setup();
    const view = renderWithProviders(<SessionFilePreviewRail workspaceId="ws" sessionId="one" />);
    const names = () =>
      screen
        .getAllByRole("button", { name: /^预览 / })
        .map((button) => button.getAttribute("aria-label")?.replace("预览 ", ""));

    await waitFor(() => expect(names()).toEqual(["alpha.txt", "beta.md", "gamma.csv"]));

    await user.click(screen.getByRole("button", { name: "排序会话文件" }));
    await user.click(screen.getByRole("menuitemradio", { name: "文件大小" }));
    await waitFor(() => expect(names()).toEqual(["beta.md", "gamma.csv", "alpha.txt"]));

    await user.click(screen.getByRole("button", { name: "排序会话文件" }));
    await user.click(screen.getByRole("menuitemradio", { name: "降序" }));
    await waitFor(() => expect(names()).toEqual(["alpha.txt", "gamma.csv", "beta.md"]));

    await user.click(screen.getByRole("button", { name: "排序会话文件" }));
    await user.click(screen.getByRole("menuitemradio", { name: "修改时间" }));
    await waitFor(() => expect(names()).toEqual(["beta.md", "gamma.csv", "alpha.txt"]));

    await user.click(screen.getByRole("button", { name: "排序会话文件" }));
    await user.click(screen.getByRole("menuitemradio", { name: "文件类型" }));
    await waitFor(() => expect(names()).toEqual(["alpha.txt", "beta.md", "gamma.csv"]));

    view.unmount();
    renderWithProviders(<SessionFilePreviewRail workspaceId="ws" sessionId="one" />);
    await waitFor(() => expect(names()).toEqual(["alpha.txt", "beta.md", "gamma.csv"]));
    localStorage.removeItem("learngraph:session-files-sort:v1");
  });
});
