import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { applyLocale } from "@/lib/i18n";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";
import { ReaderVocabularyReview } from "./reader-vocabulary-review";
import { LocalVocabularyDialog } from "./local-vocabulary-dialog";
import { readerMarksKeyForUser } from "./reader-marks";
import { englishReadingFile } from "@/test/fixtures/english-reading";

const first = readerVocabularyNotes[0];
const second = readerVocabularyNotes[1];
const retry = () => screen.getByRole("button", { name: "本轮再练", exact: true });
const start = (count = 1) => screen.getByRole("button", { name: `重练已选（${count}）`, exact: true });
const all = () => screen.getByRole("button", { name: "返回全部词句", exact: true });

describe("temporary vocabulary retry round", () => {
  it("selects explicitly, preserves original navigation and retries only selected notes without writes", () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    const navigate = vi.fn();
    render(<ReaderVocabularyReview marks={readerVocabularyNotes} onClose={vi.fn()} onNavigate={navigate} />);
    expect(screen.getByRole("tab", { name: "词义回忆" })).toHaveFocus();
    expect(retry()).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: /重练已选/ })).not.toBeInTheDocument();
    fireEvent.click(retry());
    expect(retry()).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "下一条词句" }));
    expect(screen.getByRole("heading", { name: second.text, exact: true })).toBeInTheDocument();
    expect(retry()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(start());
    expect(screen.getByRole("heading", { name: first.text, exact: true })).toBeInTheDocument();
    expect(screen.getByText("重练 · 1 / 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下一条词句" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "定位原文" }));
    expect(navigate).toHaveBeenCalledWith(first);
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it("hides revealed meanings and resets spelling drafts even when retrying the same note", () => {
    render(<ReaderVocabularyReview marks={[first]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    fireEvent.click(retry());
    fireEvent.click(screen.getByRole("button", { name: "查看释义" }));
    fireEvent.click(start());
    expect(screen.queryByText(first.note!)).not.toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "拼写回忆" }), { button: 0, ctrlKey: false });
    const input = screen.getByRole("textbox", { name: "写出原文词句" });
    fireEvent.change(input, { target: { value: "unfinished" } });
    fireEvent.click(start());
    expect(screen.getByRole("textbox", { name: "写出原文词句" })).toHaveValue("");
    expect(screen.getByRole("tab", { name: "拼写回忆" })).toHaveAttribute("data-state", "active");
  });

  it("can unselect without advancing and return to all notes without revealing an answer", () => {
    render(<ReaderVocabularyReview marks={readerVocabularyNotes} onClose={vi.fn()} onNavigate={vi.fn()} />);
    fireEvent.click(retry());
    fireEvent.click(start());
    fireEvent.click(retry());
    expect(screen.getByText("重练 · 1 / 1")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: first.text, exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /重练已选/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看释义" }));
    fireEvent.click(all());
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    expect(screen.queryByText(first.note!)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下一条词句" })).toBeEnabled();
  });

  it("keeps different records with duplicate raw IDs separate and starts in source order", () => {
    const duplicate = { ...second, id: first.id };
    render(<ReaderVocabularyReview marks={[first, duplicate]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "下一条词句" }));
    fireEvent.click(retry());
    fireEvent.click(screen.getByRole("button", { name: "上一条词句" }));
    fireEvent.click(retry());
    fireEvent.click(start(2));
    expect(screen.getByRole("heading", { name: first.text, exact: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "下一条词句" }));
    expect(screen.getByRole("heading", { name: duplicate.text, exact: true })).toBeInTheDocument();
    expect(screen.getByText("重练 · 2 / 2")).toBeInTheDocument();
  });

  it("preserves two identical saved occurrences rather than deduplicating them", () => {
    render(<ReaderVocabularyReview marks={[first, { ...first }]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    fireEvent.click(retry());
    fireEvent.click(screen.getByRole("button", { name: "下一条词句" }));
    expect(retry()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(retry());
    fireEvent.click(start(2));
    expect(screen.getByText("重练 · 1 / 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "下一条词句" }));
    expect(screen.getByText("重练 · 2 / 2")).toBeInTheDocument();
  });

  it("does not automatically select or advance after a spelling comparison", () => {
    render(<ReaderVocabularyReview marks={readerVocabularyNotes} onClose={vi.fn()} onNavigate={vi.fn()} />);
    fireEvent.mouseDown(screen.getByRole("tab", { name: "拼写回忆" }), { button: 0, ctrlKey: false });
    const input = screen.getByRole("textbox", { name: "写出原文词句" });
    fireEvent.change(input, { target: { value: "wrong" } });
    fireEvent.submit(screen.getByRole("form", { name: "拼写核对" }));
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    expect(retry()).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: /重练已选/ })).not.toBeInTheDocument();
  });

  it("prunes edited or deleted selections and does not resurrect them when old data returns", () => {
    const props = { onClose: vi.fn(), onNavigate: vi.fn() };
    const view = render(<ReaderVocabularyReview marks={[first, second]} {...props} />);
    fireEvent.click(retry());
    fireEvent.click(start());
    view.rerender(<ReaderVocabularyReview marks={[{ ...first, note: "Changed personal meaning" }, second]} {...props} />);
    expect(screen.queryByText(first.text, { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /重练已选/ })).not.toBeInTheDocument();
    view.rerender(<ReaderVocabularyReview marks={[first, second]} {...props} />);
    expect(screen.queryByText(first.text, { exact: true })).not.toBeInTheDocument();
    fireEvent.click(all());
    expect(retry()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(retry());
    view.rerender(<ReaderVocabularyReview marks={[second]} {...props} />);
    expect(screen.queryByRole("button", { name: /重练已选/ })).not.toBeInTheDocument();
  });

  it.each([
    { label: "page", mark: { ...first, page: 4 } },
    { label: "geometry", mark: { ...first, rects: [{ x: 0.2, y: 0.3, width: 0.1, height: 0.04 }] } },
    { label: "revision", mark: { ...first, vocabulary: { ...first.vocabulary!, document_revision_id: "new-revision" } } },
    { label: "context", mark: { ...first, vocabulary: { ...first.vocabulary!, context: "Near the bank." } } },
  ])("invalidates a selected snapshot after its $label changes without switching out of cloze", ({ mark }) => {
    const props = { onClose: vi.fn(), onNavigate: vi.fn() };
    const view = render(<ReaderVocabularyReview marks={[first]} {...props} />);
    fireEvent.click(retry());
    fireEvent.click(start());
    fireEvent.mouseDown(screen.getByRole("tab", { name: "语境填空" }), { button: 0, ctrlKey: false });
    view.rerender(<ReaderVocabularyReview marks={[mark]} {...props} />);
    expect(screen.getByText("已选词句已变化或不可用")).toBeInTheDocument();
    expect(screen.queryByText(first.text, { exact: true })).not.toBeInTheDocument();
    fireEvent.click(all());
    expect(screen.getByRole("tab", { name: "语境填空" })).toHaveAttribute("data-state", "active");
    expect(retry()).toHaveAttribute("aria-pressed", "false");
  });

  it("clears the retry round on reopen and offers English controls", () => {
    applyLocale("en-US");
    const props = { marks: [first], onClose: vi.fn(), onNavigate: vi.fn() };
    const view = render(<ReaderVocabularyReview {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Retry this round", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Retry selected (1)", exact: true }));
    expect(screen.getByRole("button", { name: "Return to all notes", exact: true })).toBeInTheDocument();
    view.unmount();
    render(<ReaderVocabularyReview {...props} />);
    expect(screen.getByRole("button", { name: "Retry this round", exact: true })).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: "Return to all notes", exact: true })).not.toBeInTheDocument();
  });

  it("keeps collection retry choices scoped to the current source/search results", () => {
    const files = [{ ...englishReadingFile, id: "retry-first" }, { ...englishReadingFile, id: "retry-second", original_name: "Second.pdf" }];
    localStorage.setItem(readerMarksKeyForUser("a", "preview", files[0].id), JSON.stringify([first]));
    localStorage.setItem(readerMarksKeyForUser("a", "preview", files[1].id), JSON.stringify([{ ...second, id: first.id }]));
    render(<LocalVocabularyDialog userId="a" workspaceId="preview" files={files} onClose={vi.fn()} onOpenSource={vi.fn()} />);
    fireEvent.change(screen.getByRole("combobox", { name: "按来源资料筛选" }), { target: { value: files[1].id } });
    fireEvent.click(screen.getByRole("button", { name: "词句自测", exact: true }));
    const review = within(screen.getByRole("dialog", { name: "词句自测", exact: true }));
    fireEvent.click(review.getByRole("button", { name: "本轮再练", exact: true }));
    fireEvent.click(start());
    expect(review.getByRole("heading", { name: second.text, exact: true })).toBeInTheDocument();
    expect(review.getByText("重练 · 1 / 1")).toBeInTheDocument();
    act(() => { localStorage.removeItem(readerMarksKeyForUser("a", "preview", files[1].id)); dispatchEvent(new StorageEvent("storage", { key: null })); });
    expect(review.queryByRole("button", { name: "本轮再练", exact: true })).not.toBeInTheDocument();
  });
});
