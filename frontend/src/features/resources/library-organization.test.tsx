import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyLibraryOrganization, createLibraryFolder, deleteLibraryFolder, moveLibraryFiles, previewLibraryOrganization, renameLibraryFolder, type OrganizationEntry } from "@/api/file-library";
import { renderWithProviders } from "@/test/render";
import type { FileRecord } from "@/types/files";
import { LibraryAiDialog } from "./library-ai-dialog";
import { LibraryFolders, LIBRARY_FILE_DRAG_TYPE, MoveLibraryFilesDialog } from "./library-folders";

vi.mock("@/api/file-library", async importOriginal => ({
  ...(await importOriginal<typeof import("@/api/file-library")>()),
  createLibraryFolder: vi.fn(), renameLibraryFolder: vi.fn(), deleteLibraryFolder: vi.fn(),
  moveLibraryFiles: vi.fn(), previewLibraryOrganization: vi.fn(), applyLibraryOrganization: vi.fn(),
}));

const file: FileRecord = {
  id: "file-1", workspace_id: "ws", original_name: "notes.txt", folder_id: null,
  mime_type: "text/plain", size_bytes: 200, sha256: "a", storage_status: "stored",
  parse_status: "not_requested", parse_capability: "built_in", parser_name: null,
  parser_version: null, created_at: "2026-12-11T00:00:00Z",
};
const folders = [{ id: "study", path: "学习" }, { id: "ai", path: "学习/AI" }, { id: "work", path: "工作" }];
const plan: OrganizationEntry = {
  file_id: file.id, original_name: file.original_name, original_folder_id: null, original_folder_path: "",
  name: "机器学习笔记.txt", folder_path: "学习/AI", reason: "根据文件名归类", basis: "filename",
};

beforeEach(() => {
  vi.mocked(previewLibraryOrganization).mockResolvedValue({ items: [plan] });
  vi.mocked(applyLibraryOrganization).mockResolvedValue([{ ...file, original_name: plan.name, folder_id: "ai" }]);
  vi.mocked(moveLibraryFiles).mockResolvedValue([file]);
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe("virtual library folders", () => {
  it("navigates only direct children and offers parent navigation", async () => {
    const navigate = vi.fn();
    const { rerender } = renderWithProviders(<LibraryFolders folders={folders} files={[file]} current="" onNavigate={navigate} onChanged={vi.fn()} />);
    expect(screen.getByRole("button", { name: "进入目录 学习", exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "进入目录 学习/AI" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "进入目录 学习", exact: true }));
    expect(navigate).toHaveBeenCalledWith("study");
    rerender(<LibraryFolders folders={folders} files={[file]} current="study" onNavigate={navigate} onChanged={vi.fn()} />);
    expect(screen.getByRole("button", { name: "进入目录 学习/AI" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "上级目录" }));
    expect(navigate).toHaveBeenLastCalledWith("");
  });

  it("creates nested folders and enters the created folder after refreshing", async () => {
    const changed = vi.fn(async () => {});
    const navigate = vi.fn();
    vi.mocked(createLibraryFolder).mockResolvedValue({ id: "new", path: "学习/笔记" });
    renderWithProviders(<LibraryFolders folders={folders} files={[file]} current="study" onNavigate={navigate} onChanged={changed} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "新建目录" }));
    expect(screen.getByRole("textbox", { name: "目录路径" })).toHaveValue("学习/");
    await user.type(screen.getByRole("textbox", { name: "目录路径" }), "笔记");
    await user.click(screen.getByRole("button", { name: "保存目录" }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("new"));
    expect(createLibraryFolder).toHaveBeenCalledWith("学习/笔记");
    expect(changed).toHaveBeenCalledOnce();
  });

  it("drops selected library files into a directory", async () => {
    const changed = vi.fn(async () => {});
    renderWithProviders(<LibraryFolders folders={folders} files={[file]} current="" onNavigate={vi.fn()} onChanged={changed} />);
    fireEvent.drop(screen.getByRole("button", { name: "进入目录 学习", exact: true }), { dataTransfer: { types: [LIBRARY_FILE_DRAG_TYPE], getData: () => '["file-1","file-2"]' } });
    await waitFor(() => expect(moveLibraryFiles).toHaveBeenCalledWith(["file-1", "file-2"], "study"));
    expect(changed).toHaveBeenCalledOnce();
  });

  it("renames a folder from its content card without changing the current directory", async () => {
    const navigate = vi.fn();
    const changed = vi.fn(async () => {});
    vi.mocked(renameLibraryFolder).mockResolvedValue({ id: "study", path: "学习资料" });
    renderWithProviders(<LibraryFolders folders={folders} files={[file]} current="" onNavigate={navigate} onChanged={changed} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "打开 学习 的目录操作", exact: true }));
    await user.click(screen.getByRole("menuitem", { name: "重命名或移动目录" }));
    fireEvent.change(screen.getByRole("textbox", { name: "目录路径" }), { target: { value: "学习资料" } });
    await user.click(screen.getByRole("button", { name: "保存目录" }));
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect(renameLibraryFolder).toHaveBeenCalledWith("study", "学习资料");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("keeps deletion behind confirmation and preserves files", async () => {
    vi.mocked(deleteLibraryFolder).mockResolvedValue(undefined);
    const changed = vi.fn(async () => {});
    renderWithProviders(<LibraryFolders folders={folders} files={[file]} current="study" onNavigate={vi.fn()} onChanged={changed} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "目录操作" }));
    await user.click(screen.getByRole("menuitem", { name: "移除目录" }));
    expect(deleteLibraryFolder).not.toHaveBeenCalled();
    expect(screen.getByText("所有文件将保留在未归类中，不会删除文件内容。")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "移除目录" }));
    await waitFor(() => expect(deleteLibraryFolder).toHaveBeenCalledWith("study", expect.anything()));
  });

  it("moves files to the selected virtual folder and reports API failures", async () => {
    const onClose = vi.fn();
    vi.mocked(moveLibraryFiles).mockRejectedValueOnce(new Error("无权修改部分文件"));
    renderWithProviders(<MoveLibraryFilesDialog folders={folders} files={[file]} onClose={onClose} onChanged={vi.fn()} />);
    const user = userEvent.setup();
    await user.selectOptions(screen.getByRole("combobox", { name: "目标目录" }), "ai");
    await user.click(screen.getByRole("button", { name: "确认移动" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无权修改部分文件");
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "确认移动" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(moveLibraryFiles).toHaveBeenLastCalledWith(["file-1"], "ai");
  });
});

describe("AI library organization", () => {
  it("previews, edits and applies a plan only after confirmation", async () => {
    const onClose = vi.fn();
    const onChanged = vi.fn(async () => {});
    renderWithProviders(<LibraryAiDialog files={[file]} folders={folders} onClose={onClose} onChanged={onChanged} />);
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: "整理要求" }), "按学科分类");
    await user.click(screen.getByRole("button", { name: "生成整理方案" }));
    expect(await screen.findByText(/仅依据文件名，未读取正文/)).toBeInTheDocument();
    expect(applyLibraryOrganization).not.toHaveBeenCalled();
    expect(previewLibraryOrganization).toHaveBeenCalledWith({ file_ids: [file.id], rename: true, categorize: true, instruction: "按学科分类" });
    fireEvent.change(screen.getByRole("textbox", { name: "新名称 notes.txt" }), { target: { value: "我的学习笔记.txt" } });
    fireEvent.change(screen.getByRole("combobox", { name: "新目录 notes.txt" }), { target: { value: "我的资料" } });
    await user.click(screen.getByRole("button", { name: "应用 1 项更改" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(applyLibraryOrganization).toHaveBeenCalledWith([{ ...plan, name: "我的学习笔记.txt", folder_path: "我的资料" }]);
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("can deselect proposals, refuses an empty apply, and does not apply automatically", async () => {
    renderWithProviders(<LibraryAiDialog files={[file]} folders={folders} onClose={vi.fn()} onChanged={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "生成整理方案" }));
    await screen.findByLabelText("整理 notes.txt");
    await user.click(screen.getByRole("checkbox", { name: "整理 notes.txt" }));
    expect(screen.getByRole("button", { name: "应用 0 项更改" })).toBeDisabled();
    expect(applyLibraryOrganization).not.toHaveBeenCalled();
  });

  it("supports rename-only defaults and invalidates proposals when options change", async () => {
    renderWithProviders(<LibraryAiDialog files={[file]} folders={folders} renameOnly onClose={vi.fn()} onChanged={vi.fn()} />);
    const user = userEvent.setup();
    expect(screen.getByRole("switch", { name: "自动归类目录" })).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "生成整理方案" }));
    await screen.findByLabelText("整理方案");
    expect(previewLibraryOrganization).toHaveBeenCalledWith(expect.objectContaining({ categorize: false }));
    await user.click(screen.getByRole("switch", { name: "自动归类目录" }));
    expect(screen.queryByLabelText("整理方案")).not.toBeInTheDocument();
    await user.click(screen.getByRole("switch", { name: "自动归类目录" }));
    await user.click(screen.getByRole("switch", { name: "自动重命名" }));
    expect(screen.getByRole("button", { name: "生成整理方案" })).toBeDisabled();
  });

  it("surfaces stale-plan errors and keeps edits for correction", async () => {
    vi.mocked(applyLibraryOrganization).mockRejectedValue(new Error("文件或目录已发生变化，请重新生成整理方案"));
    renderWithProviders(<LibraryAiDialog files={[file]} folders={folders} onClose={vi.fn()} onChanged={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "生成整理方案" }));
    await user.click(await screen.findByRole("button", { name: "应用 1 项更改" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("文件或目录已发生变化");
    expect(screen.getByRole("textbox", { name: "新名称 notes.txt" })).toHaveValue(plan.name);
  });

  it("prevents over-limit requests", () => {
    renderWithProviders(<LibraryAiDialog files={Array.from({ length: 51 }, (_, i) => ({ ...file, id: String(i) }))} folders={folders} onClose={vi.fn()} onChanged={vi.fn()} />);
    expect(screen.getByRole("button", { name: "生成整理方案" })).toBeDisabled();
    expect(within(screen.getByRole("alert")).getByText(/最多整理 50/)).toBeInTheDocument();
  });
});
