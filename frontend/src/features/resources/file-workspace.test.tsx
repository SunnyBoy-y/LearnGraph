import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authStore } from "@/api/auth-store";
import type { FilePreviewCanvasProps } from "@/components/resources/file-preview";
import type { FileRecord } from "@/types/files";
import { FileWorkspace } from "./file-workspace";
import { readerMarksKey, type ReaderMark } from "./reader-marks";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";

vi.mock("@/components/resources/file-preview-content", () => ({
  FilePreviewContent: ({ pdfPage, pdfJumpTo, onPdfPageChange, onTextSelection }: FilePreviewCanvasProps) => <div data-testid="quick-pdf" data-page={pdfPage} data-jump-y={pdfJumpTo?.rect?.y}>
    <button type="button" onClick={() => onPdfPageChange?.(2)}>模拟阅读第 2 页</button>
    <button type="button" onClick={() => onTextSelection?.("Original selected passage", { page: 2, bounding_rects: [{ x: 0.1, y: 0.2, width: 0.6, height: 0.03 }] }, new DOMRect(20, 80, 120, 20))}>模拟选择原文</button>
  </div>,
}));
const file: FileRecord = { id: "pdf", workspace_id: "ws", original_name: "paper.pdf", mime_type: "application/pdf", size_bytes: 100, sha256: "demo", created_at: "2026-12-11T00:00:00Z", storage_status: "stored", parse_status: "pending", parse_capability: "indexed_qa", parser_name: null, parser_version: null };
const note: ReaderMark = { id: "note", page: 3, kind: "note", text: "Exact source evidence", note: "A saved note", rects: [{ x: 0.1, y: 0.4, width: 0.5, height: 0.02 }] };
function props() { return { workspaceId: "ws", inspectedFile: file, allFiles: [file], chatFiles: [], chatOpen: false, activeView: "preview" as const, chatSessionId: "", chatWidth: 320, downloadPending: false, dragType: "test", onActiveViewChange: vi.fn(), onBack: vi.fn(), onClosePreview: vi.fn(), onCloseChat: vi.fn(), onOpenChatForFile: vi.fn(), onSessionChange: vi.fn(), onPickSession: vi.fn(), onAddFilesToChat: vi.fn(), onRemoveChatFile: vi.fn(), onDropLibraryFiles: vi.fn(), onIndexFile: vi.fn(), onOpenFullReader: vi.fn(), onShowInfo: vi.fn(), onDownload: vi.fn(), onChatWidthChange: vi.fn() }; }
const openMarks = () => fireEvent.click(screen.getAllByRole("button", { name: "阅读标记", exact: true })[0]);
const nativeComputedStyle = window.getComputedStyle.bind(window);
function mockReaderLayout(direction: "row" | "column") {
  // JSDOM does not resolve the responsive container query used by this reader.
  vi.spyOn(window, "getComputedStyle").mockImplementation(element => element.classList.contains("file-workspace-reader-body")
    ? { flexDirection: direction } as CSSStyleDeclaration : nativeComputedStyle(element));
}
beforeEach(() => { localStorage.clear(); vi.spyOn(authStore, "getSession").mockReturnValue(null); mockReaderLayout("column"); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("PDF reading marks in the file workspace", () => {
  it("opens a scoped vocabulary export using the current file metadata without changing notes", () => {
    const key = readerMarksKey("ws", file.id);
    const original = JSON.stringify([note, readerVocabularyNotes[0]]);
    localStorage.setItem(key, original);
    const callbacks = props();
    const view = render(<FileWorkspace {...callbacks} />);
    const preview = screen.getByTestId("quick-pdf");
    openMarks();
    fireEvent.click(screen.getByRole("button", { name: "导出词句" }));
    expect(within(screen.getByRole("dialog", { name: "导出词句" })).getByText(file.original_name, { exact: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消", exact: true }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("quick-pdf")).toBe(preview);
    fireEvent.click(screen.getByRole("button", { name: "导出词句" }));
    view.rerender(<FileWorkspace {...callbacks} inspectedFile={{ ...file, id: "another-pdf", original_name: "another.pdf" }} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(localStorage.getItem(key)).toBe(original);
    expect(callbacks.onOpenChatForFile).not.toHaveBeenCalled();
    expect(callbacks.onDownload).not.toHaveBeenCalled();
  });

  it("reviews and edits contextual vocabulary through the shared library reader without opening AI", () => {
    const vocabulary = readerVocabularyNotes[0];
    localStorage.setItem(readerMarksKey("ws", "pdf"), JSON.stringify([note, vocabulary]));
    const callbacks = props();
    render(<FileWorkspace {...callbacks} />);
    openMarks();
    fireEvent.click(screen.getByRole("button", { name: "词句自测" }));
    fireEvent.click(screen.getByRole("button", { name: "定位原文", exact: true }));
    expect(screen.getByTestId("quick-pdf")).toHaveAttribute("data-page", "1");
    expect(screen.getByTestId("quick-pdf")).toHaveAttribute("data-jump-y", "0.3");
    openMarks();
    fireEvent.click(screen.getByRole("button", { name: "编辑第 1 页词句" }));
    fireEvent.change(screen.getByLabelText("本句释义"), { target: { value: "Revised in the library reader" } });
    fireEvent.click(screen.getByRole("button", { name: "保存词句" }));
    expect(JSON.parse(localStorage.getItem(readerMarksKey("ws", "pdf"))!)).toEqual([note, { ...vocabulary, note: "Revised in the library reader" }]);
    expect(callbacks.onOpenChatForFile).not.toHaveBeenCalled();
  });

  it("keeps a docked review panel open when following a mark in a wide container", () => {
    localStorage.setItem(readerMarksKey("ws", "pdf"), JSON.stringify([note]));
    mockReaderLayout("row");
    render(<FileWorkspace {...props()} />);
    openMarks();
    fireEvent.click(screen.getByRole("button", { name: "定位第 3 页批注：A saved note" }));
    expect(screen.getByTestId("quick-pdf")).toHaveAttribute("data-page", "3");
    expect(screen.getByLabelText("搜索阅读标记")).toBeInTheDocument();
  });

  it("returns to the saved page and rectangle without remounting the reader or opening AI", () => {
    localStorage.setItem(readerMarksKey("ws", "pdf"), JSON.stringify([note]));
    const callbacks = props();
    render(<FileWorkspace {...callbacks} />);
    const preview = screen.getByTestId("quick-pdf");
    expect(screen.queryByLabelText("搜索阅读标记")).not.toBeInTheDocument();
    openMarks();
    fireEvent.click(screen.getByRole("button", { name: "定位第 3 页批注：A saved note" }));
    expect(screen.getByTestId("quick-pdf")).toBe(preview);
    expect(preview).toHaveAttribute("data-page", "3");
    expect(preview).toHaveAttribute("data-jump-y", "0.4");
    expect(screen.queryByLabelText("搜索阅读标记")).not.toBeInTheDocument();
    expect(callbacks.onOpenChatForFile).not.toHaveBeenCalled();
    expect(callbacks.onOpenFullReader).not.toHaveBeenCalled();
  });

  it("edits and creates notes locally without duplicating the original saved note", () => {
    localStorage.setItem(readerMarksKey("ws", "pdf"), JSON.stringify([note]));
    const callbacks = props();
    render(<FileWorkspace {...callbacks} />);
    openMarks();
    fireEvent.click(screen.getByRole("button", { name: "编辑第 3 页批注" }));
    fireEvent.change(screen.getByLabelText("批注内容"), { target: { value: "Updated local note" } });
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));
    expect(screen.getByText("Updated local note")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(readerMarksKey("ws", "pdf"))!)).toEqual([{ ...note, note: "Updated local note" }]);
    openMarks();
    fireEvent.click(screen.getByRole("button", { name: "模拟选择原文" }));
    fireEvent.click(screen.getByRole("button", { name: "批注", exact: true }));
    fireEvent.change(screen.getByLabelText("批注内容"), { target: { value: "A new local note" } });
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));
    const saved = JSON.parse(localStorage.getItem(readerMarksKey("ws", "pdf"))!);
    expect(saved).toHaveLength(2);
    expect(saved[1]).toMatchObject({ page: 2, text: "Original selected passage", note: "A new local note" });
    expect(callbacks.onOpenChatForFile).not.toHaveBeenCalled();
  });

  it("resets page and mark review state when switching files and leaves other formats unchanged", () => {
    const callbacks = props();
    const view = render(<FileWorkspace {...callbacks} />);
    fireEvent.click(screen.getByRole("button", { name: "模拟阅读第 2 页" }));
    openMarks();
    view.rerender(<FileWorkspace {...callbacks} inspectedFile={{ ...file, id: "other-pdf" }} />);
    expect(screen.getByTestId("quick-pdf")).toHaveAttribute("data-page", "1");
    expect(screen.queryByLabelText("搜索阅读标记")).not.toBeInTheDocument();
    view.rerender(<FileWorkspace {...callbacks} inspectedFile={{ ...file, id: "image", original_name: "image.png", mime_type: "image/png" }} />);
    expect(screen.queryByRole("button", { name: "阅读标记", exact: true })).not.toBeInTheDocument();
    expect(screen.getByTestId("quick-pdf")).not.toHaveAttribute("data-page");
  });
});
