import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReaderMark } from "./reader-marks";
import { ReaderMarksPanel } from "./reader-marks-panel";
import { ReaderNoteDialog } from "./reader-note-dialog";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";

const rect = { x: 0.1, y: 0.2, width: 0.5, height: 0.02 };
const marks: ReaderMark[] = [
  { id: "late", page: 3, kind: "note", text: "Exact original evidence", note: "Method to verify", rects: [{ ...rect, y: 0.6 }] },
  { id: "bookmark", page: 5, kind: "bookmark", text: "", rects: [] },
  { id: "first", page: 1, kind: "highlight", text: "Introduction", rects: [rect] },
  { id: "early", page: 3, kind: "highlight", text: "Earlier passage", rects: [rect] },
];
function props() { return { marks, currentPage: 3, onNavigate: vi.fn(), onToggleBookmark: vi.fn(), onEditNote: vi.fn(), onRemove: vi.fn(() => true), onLinkNote: vi.fn() }; }
afterEach(cleanup);

describe("reader marks review panel", () => {
  it("offers source-bearing vocabulary self-review without writing or changing ordinary marks", () => {
    const callbacks = props();
    render(<ReaderMarksPanel {...callbacks} marks={[...marks, ...readerVocabularyNotes]} />);
    fireEvent.click(screen.getByRole("button", { name: "词句自测" }));
    const review = within(screen.getByRole("dialog", { name: "词句自测" }));
    expect(review.getByRole("heading", { name: "bank", exact: true })).toBeInTheDocument();
    expect(review.getByLabelText("保存的语境").textContent).toBe(readerVocabularyNotes[0].vocabulary!.context);
    expect(review.queryByText(readerVocabularyNotes[0].note!)).not.toBeInTheDocument();
    fireEvent.click(review.getByRole("button", { name: "查看释义" }));
    expect(review.getByText(readerVocabularyNotes[0].note!)).toBeInTheDocument();
    fireEvent.click(review.getByRole("button", { name: "下一条词句" }));
    expect(review.getByRole("heading", { name: "kept walking", exact: true })).toBeInTheDocument();
    expect(review.queryByText(readerVocabularyNotes[1].note!)).not.toBeInTheDocument();
    fireEvent.click(review.getByRole("button", { name: "定位原文" }));
    expect(callbacks.onNavigate).toHaveBeenCalledExactlyOnceWith(readerVocabularyNotes[1]);
    expect(callbacks.onEditNote).not.toHaveBeenCalled();
    expect(callbacks.onRemove).not.toHaveBeenCalled();
  });

  it("groups by physical page and position without changing source order or coordinates", () => {
    const callbacks = props();
    render(<ReaderMarksPanel {...callbacks} />);
    const sections = within(screen.getByLabelText("按页分组的阅读标记")).getAllByRole("region");
    expect(sections.map(section => section.getAttribute("aria-label"))).toEqual(["第 1 页标记", "第 3 页标记", "第 5 页标记"]);
    expect([...sections[1].querySelectorAll("[data-reader-mark]")].map(item => item.getAttribute("data-reader-mark"))).toEqual(["early", "late"]);
    fireEvent.click(screen.getByRole("button", { name: "定位第 3 页批注：Method to verify" }));
    expect(callbacks.onNavigate).toHaveBeenCalledExactlyOnceWith(marks[0]);
    expect(marks.map(mark => mark.id)).toEqual(["late", "bookmark", "first", "early"]);
    fireEvent.click(screen.getByRole("button", { name: "关联批注到学习图谱" }));
    expect(callbacks.onLinkNote).toHaveBeenCalledWith(marks[0]);
  });

  it("combines type and text filtering and handles empty matches without writing", async () => {
    const callbacks = props();
    render(<ReaderMarksPanel {...callbacks} />);
    fireEvent.keyDown(screen.getByRole("combobox", { name: "阅读标记类型" }), { key: "ArrowDown" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "批注 · 1" }), { key: "Enter" });
    expect(screen.queryByText("Introduction")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "ORIGINAL" } });
    expect(screen.getByText("Exact original evidence")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "no match" } });
    expect(screen.getByRole("status")).toHaveTextContent("没有匹配的阅读标记");
    fireEvent.click(screen.getByRole("button", { name: "清除标记搜索" }));
    expect(screen.getByText("Method to verify")).toBeInTheDocument();
    expect(callbacks.onRemove).not.toHaveBeenCalled();
    expect(callbacks.onNavigate).not.toHaveBeenCalled();
  });

  it("confirms removal, preserves the dialog on a failed write, and exposes bookmark state", () => {
    const callbacks = props();
    callbacks.onRemove.mockReturnValue(false);
    const view = render(<ReaderMarksPanel {...callbacks} currentPage={5} />);
    expect(screen.getByRole("button", { name: "移除本页书签" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "移除本页书签" }));
    expect(callbacks.onToggleBookmark).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "删除第 3 页批注" }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(callbacks.onRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "删除第 3 页批注" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除标记" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    callbacks.onRemove.mockReturnValue(true);
    view.rerender(<ReaderMarksPanel {...callbacks} />);
    fireEvent.click(screen.getByRole("button", { name: "确认删除标记" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(callbacks.onRemove).toHaveBeenLastCalledWith(marks[0]);
  });
});

describe("shared reading note editor", () => {
  it("edits a vocabulary meaning while showing immutable target and source context", () => {
    const save = vi.fn(() => false);
    const close = vi.fn();
    render(<ReaderNoteDialog draft={{ mark: readerVocabularyNotes[0], isNew: false }} onSave={save} onClose={close} />);
    expect(screen.getByText(readerVocabularyNotes[0].vocabulary!.context)).toBeInTheDocument();
    expect(screen.getByLabelText("本句释义")).toHaveValue(readerVocabularyNotes[0].note);
    fireEvent.change(screen.getByLabelText("本句释义"), { target: { value: "我修订后的释义" } });
    fireEvent.click(screen.getByRole("button", { name: "保存词句" }));
    expect(save).toHaveBeenCalledExactlyOnceWith("我修订后的释义");
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByLabelText("本句释义")).toHaveValue("我修订后的释义");
  });

  it("does not truncate an existing long annotation when opening the shared editor", () => {
    const save = vi.fn(() => true);
    const note = "x".repeat(5000);
    render(<ReaderNoteDialog draft={{ mark: { ...marks[0], note }, isNew: false }} onSave={save} onClose={vi.fn()} />);
    expect(screen.getByLabelText("批注内容")).toHaveValue(note);
    expect(screen.getByLabelText("批注内容")).toHaveAttribute("maxlength", "5000");
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));
    expect(save).toHaveBeenCalledExactlyOnceWith(note);
  });

  it("edits only the note, preserves original evidence, and requires explicit save", () => {
    const save = vi.fn(() => true);
    const close = vi.fn();
    render(<ReaderNoteDialog draft={{ mark: marks[0], isNew: false }} onSave={save} onClose={close} />);
    expect(screen.getByLabelText("批注内容")).toHaveValue("Method to verify");
    expect(screen.getByText("Exact original evidence")).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("批注内容"), { target: { value: " Updated note " } });
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));
    expect(save).toHaveBeenCalledExactlyOnceWith("Updated note");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not discard a draft on a failed save or submit while composing", () => {
    const save = vi.fn(() => false);
    const close = vi.fn();
    render(<ReaderNoteDialog draft={{ mark: marks[0], isNew: true }} onSave={save} onClose={close} />);
    const textarea = screen.getByLabelText("批注内容");
    expect(textarea).toHaveAttribute("maxlength", "4000");
    expect(screen.getByRole("button", { name: "保存批注" })).toBeDisabled();
    fireEvent.change(textarea, { target: { value: "Draft" } });
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229, isComposing: true });
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));
    expect(close).not.toHaveBeenCalled();
    expect(textarea).toHaveValue("Draft");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(close).toHaveBeenCalledTimes(1);
  });
});
