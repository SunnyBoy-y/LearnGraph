import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";
import { applyLocale } from "@/lib/i18n";
import { ReaderVocabularyReview } from "./reader-vocabulary-review";
import { compareSourceSpelling, spellingMeaningClue } from "./reader-spelling";

describe("source spelling comparison", () => {
  it.each([
    [" bank ", "bank", "match"],
    ["kept\n  walking", "kept walking", "match"],
    ["don't", "don’t", "match"],
    ["well-known", "well‑known", "match"],
    ["ＢＡＮＫ", "BANK", "match"],
    ["cafe\u0301", "café", "match"],
    ["US", "us", "case"],
    ["Bank", "bank", "case"],
    ["banked", "bank", "different"],
    ["cafe", "café", "different"],
    ["well known", "well-known", "different"],
    ["bank.", "bank", "different"],
    ["", "bank", "empty"],
    [" \n ", "bank", "empty"],
  ])("compares %j to %j without grading mastery", (draft, source, expected) => {
    expect(compareSourceSpelling(draft, source)).toBe(expected);
  });

  it("masks every literal target in the personal clue without interpreting regex syntax", () => {
    expect(spellingMeaningClue("BANK / bank 指金融机构。", "bank")).toBe("____ / ____ 指金融机构。");
    expect(spellingMeaningClue("Don't 和 don’t 都是缩写。", "don't")).toBe("____ 和 ____ 都是缩写。");
    expect(spellingMeaningClue("a+b 是选区；aab 不是。", "a+b")).toBe("____ 是选区；aab 不是。");
    expect(spellingMeaningClue("kept\n walking means continued.", "kept walking")).toBe("____ means continued.");
    expect(spellingMeaningClue("ＢＡＮＫ 指银行。", "bank")).toBe("____");
  });
});

describe("optional vocabulary spelling recall", () => {
  function open() {
    return render(<ReaderVocabularyReview marks={readerVocabularyNotes} onClose={vi.fn()} onNavigate={vi.fn()} />);
  }
  function spelling() { fireEvent.mouseDown(screen.getByRole("tab", { name: "拼写回忆" }), { button: 0, ctrlKey: false }); }
  function answer(value: string) { fireEvent.change(screen.getByRole("textbox", { name: "写出原文词句" }), { target: { value } }); }
  function check() { fireEvent.submit(screen.getByRole("form", { name: "拼写核对" })); }

  it("keeps meaning recall as default and hides the source in spelling mode", () => {
    open();
    expect(screen.getByRole("heading", { name: "bank", exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "写出原文词句" })).not.toBeInTheDocument();
    spelling();
    expect(screen.queryByText("bank", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("原文语境")).not.toBeInTheDocument();
    expect(screen.getByText(readerVocabularyNotes[0].note!)).toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "写出原文词句" });
    expect(input).toHaveAttribute("autocomplete", "off");
    expect(input).toHaveAttribute("autocapitalize", "none");
    expect(input).toHaveAttribute("spellcheck", "false");
    expect(screen.getByRole("button", { name: "核对拼写", exact: true })).toBeDisabled();
  });

  it("keeps a wrong draft for correction, distinguishes case, and never writes records", () => {
    const original = JSON.stringify(readerVocabularyNotes);
    open();
    spelling();
    const writes = vi.spyOn(Storage.prototype, "setItem");
    answer("ban"); check();
    expect(screen.getByRole("status")).toHaveTextContent("与原文拼写不同");
    expect(screen.getByRole("textbox", { name: "写出原文词句" })).toHaveValue("ban");
    expect(screen.queryByText("bank", { exact: true })).not.toBeInTheDocument();
    answer("Bank");
    expect(screen.getByRole("status")).not.toHaveTextContent("与原文拼写不同");
    check();
    expect(screen.getByRole("status")).toHaveTextContent("字母一致，请核对大小写");
    answer("bank"); check();
    expect(screen.getByRole("status")).toHaveTextContent("与原文拼写一致");
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    expect(writes).not.toHaveBeenCalled();
    expect(JSON.stringify(readerVocabularyNotes)).toBe(original);
    writes.mockRestore();
  });

  it("reveals only explicitly and retains the viewed marker after hiding again", () => {
    open(); spelling();
    fireEvent.click(screen.getByRole("button", { name: "查看原词", exact: true }));
    expect(screen.getByRole("heading", { name: "bank", exact: true })).toBeInTheDocument();
    expect(screen.getByLabelText("原文语境").textContent).toBe(readerVocabularyNotes[0].vocabulary!.context);
    expect(screen.getByText("本条已查看原词")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "隐藏原词", exact: true }));
    expect(screen.queryByText("bank", { exact: true })).not.toBeInTheDocument();
    expect(screen.getByText("本条已查看原词")).toBeInTheDocument();
  });

  it("resets drafts, feedback and revealed sources on navigation or external edits", () => {
    const view = open(); spelling();
    answer("bank"); check();
    fireEvent.click(screen.getByRole("button", { name: "查看原词", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "下一条词句" }));
    expect(screen.getByRole("textbox", { name: "写出原文词句" })).toHaveValue("");
    expect(screen.queryByText("本条已查看原词")).not.toBeInTheDocument();
    expect(screen.queryByText("kept walking", { exact: true })).not.toBeInTheDocument();
    answer("kept walking"); check();
    view.rerender(<ReaderVocabularyReview marks={[readerVocabularyNotes[0], { ...readerVocabularyNotes[1], text: "continued walking" }]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    expect(screen.getByRole("textbox", { name: "写出原文词句" })).toHaveValue("");
    expect(screen.getByRole("status")).not.toHaveTextContent("与原文拼写一致");
    view.rerender(<ReaderVocabularyReview marks={[]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下一条词句" })).toBeDisabled();
  });

  it("does not check a composing IME draft", () => {
    open(); spelling();
    const input = screen.getByRole("textbox", { name: "写出原文词句" });
    fireEvent.compositionStart(input);
    answer("bank"); check();
    expect(screen.getByRole("status")).not.toHaveTextContent("与原文拼写一致");
    fireEvent.compositionEnd(input);
    check();
    expect(screen.getByRole("status")).toHaveTextContent("与原文拼写一致");
  });

  it("masks a personal clue and resets on a source-only revision change", () => {
    const note = { ...readerVocabularyNotes[0], note: "bank / BANK 在本句指银行。" };
    const view = render(<ReaderVocabularyReview marks={[note]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    spelling();
    expect(screen.getByText("____ / ____ 在本句指银行。")).toBeInTheDocument();
    answer("bank"); check();
    fireEvent.click(screen.getByRole("button", { name: "查看原词", exact: true }));
    view.rerender(<ReaderVocabularyReview marks={[{ ...note, vocabulary: { ...note.vocabulary!, document_revision_id: "new-source-revision" } }]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    expect(screen.getByRole("textbox", { name: "写出原文词句" })).toHaveValue("");
    expect(screen.getByRole("status")).toHaveTextContent("尚未核对");
    expect(screen.queryByText("bank", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText("本条已查看原词")).not.toBeInTheDocument();
  });

  it("offers English controls and preserves source navigation", () => {
    applyLocale("en-US");
    const navigate = vi.fn();
    render(<ReaderVocabularyReview marks={readerVocabularyNotes} onClose={vi.fn()} onNavigate={navigate} />);
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Spelling recall" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("button", { name: "Reveal source word", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Locate source", exact: true }));
    expect(navigate).toHaveBeenCalledWith(readerVocabularyNotes[0]);
  });
});
