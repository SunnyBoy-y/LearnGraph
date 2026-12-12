import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyLocale } from "@/lib/i18n";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";
import { createSourceCloze } from "./reader-cloze";
import { ReaderVocabularyReview } from "./reader-vocabulary-review";

beforeEach(() => applyLocale("zh-CN"));

describe("saved-selection cloze cues", () => {
  it("preserves exact surrounding text and the matched source span", () => {
    const context = "The bank approved the loan.";
    expect(createSourceCloze("bank", context)).toEqual({ status: "ready", before: "The ", selected: "bank", after: " approved the loan." });
    expect(createSourceCloze("kept\nwalking", "They kept  walking home.")).toEqual({ status: "ready", before: "They ", selected: "kept  walking", after: " home." });
    expect(createSourceCloze("don't", "Please don’t stop.")).toMatchObject({ status: "ready", selected: "don’t" });
    expect(createSourceCloze("a+b", "The token a+b is literal.")).toMatchObject({ status: "ready", selected: "a+b" });
  });

  it.each([
    ["bank", "The bank is near the river bank.", "ambiguous"],
    ["aba", "ababa", "ambiguous"],
    ["bank", "The bank and BANK are here.", "ambiguous"],
    ["bank", "The bank and ＢＡＮＫ are here.", "ambiguous"],
    ["bank", "The Bank approved it.", "unmatched"],
    ["bank", "An unrelated sentence.", "unmatched"],
    ["bank", "", "missing"],
    [" ", "A sentence.", "missing"],
    ["bank", " bank. ", "no-context"],
  ])("does not guess a cue for %j in %j", (selection, context, expected) => {
    expect(createSourceCloze(selection, context).status).toBe(expected);
  });
});

describe("optional contextual cloze recall", () => {
  const first = readerVocabularyNotes[0];
  const enter = () => fireEvent.mouseDown(screen.getByRole("tab", { name: "语境填空" }), { button: 0, ctrlKey: false });
  const answer = (value: string) => fireEvent.change(screen.getByRole("textbox", { name: "填写原选区" }), { target: { value } });
  const check = () => fireEvent.submit(screen.getByRole("form", { name: "语境填空核对" }));

  it("keeps meaning recall as default and reveals only a safely blanked context", () => {
    render(<ReaderVocabularyReview marks={readerVocabularyNotes} onClose={vi.fn()} onNavigate={vi.fn()} />);
    expect(screen.getByRole("tab", { name: "词义回忆" })).toHaveAttribute("aria-selected", "true");
    enter();
    const cue = screen.getByLabelText("填空语境");
    expect(cue).toHaveTextContent("The ____ approved the loan after reviewing the plan.");
    expect(cue.textContent).not.toContain("bank");
    expect(screen.queryByText("bank", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText(first.note!)).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "填写原选区" })).toHaveValue("");
  });

  it("retains incorrect drafts and compares only the saved selection without writes or auto-advance", () => {
    const original = JSON.stringify(readerVocabularyNotes);
    render(<ReaderVocabularyReview marks={readerVocabularyNotes} onClose={vi.fn()} onNavigate={vi.fn()} />);
    enter();
    const writes = vi.spyOn(Storage.prototype, "setItem");
    answer("ban"); check();
    expect(screen.getByRole("textbox", { name: "填写原选区" })).toHaveValue("ban");
    expect(screen.getByRole("status")).toHaveTextContent("与保存的选区不同");
    answer("bank"); check();
    expect(screen.getByRole("status")).toHaveTextContent("与保存的选区一致");
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    expect(screen.queryByText("bank", { exact: true })).not.toBeInTheDocument();
    expect(writes).not.toHaveBeenCalled();
    expect(JSON.stringify(readerVocabularyNotes)).toBe(original);
    writes.mockRestore();
  });

  it("uses explicit masked personal hints and explicit source reveal with temporary viewed markers", () => {
    render(<ReaderVocabularyReview marks={[{ ...first, note: "bank 在本句指银行。" }]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    enter();
    fireEvent.click(screen.getByRole("button", { name: "查看个人释义提示" }));
    expect(screen.getByText("____ 在本句指银行。")).toBeInTheDocument();
    expect(screen.getByText("本条已查看释义提示")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "隐藏个人释义提示" }));
    expect(screen.getByText("本条已查看释义提示")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看原选区" }));
    expect(screen.getByRole("heading", { name: "bank", exact: true })).toBeInTheDocument();
    expect(screen.getByLabelText("原文语境").textContent).toBe(first.vocabulary!.context);
    expect(screen.getByText("本条已查看原选区")).toBeInTheDocument();
  });

  it("does not expose the answer when current context becomes ambiguous or disappears", () => {
    const view = render(<ReaderVocabularyReview marks={[first]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    enter(); answer("bank");
    view.rerender(<ReaderVocabularyReview marks={[{ ...first, vocabulary: { ...first.vocabulary!, context: "A bank near another bank." } }]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    expect(screen.getByRole("tab", { name: "语境填空" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByText("bank", { exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("无法唯一匹配");
    view.rerender(<ReaderVocabularyReview marks={[{ ...first, vocabulary: { ...first.vocabulary!, context: "" } }]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("未保存可用语境");
    expect(screen.queryByText("bank", { exact: true })).not.toBeInTheDocument();
    view.rerender(<ReaderVocabularyReview marks={[{ ...first, vocabulary: { ...first.vocabulary!, context: "bank" } }]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("缺少选区外的提示");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("keeps IME composition safe and resets hints, drafts and references on the next note", () => {
    render(<ReaderVocabularyReview marks={readerVocabularyNotes} onClose={vi.fn()} onNavigate={vi.fn()} />);
    enter();
    const input = screen.getByRole("textbox", { name: "填写原选区" });
    fireEvent.compositionStart(input); answer("bank"); check();
    expect(screen.getByRole("status")).toHaveTextContent("尚未核对");
    fireEvent.compositionEnd(input); check();
    fireEvent.click(screen.getByRole("button", { name: "查看个人释义提示" }));
    fireEvent.click(screen.getByRole("button", { name: "下一条词句" }));
    expect(screen.getByRole("textbox", { name: "填写原选区" })).toHaveValue("");
    expect(screen.queryByText("本条已查看释义提示")).not.toBeInTheDocument();
    expect(screen.queryByText("kept walking", { exact: true })).not.toBeInTheDocument();
  });

  it("does not offer a new cue for missing context and provides English source navigation", () => {
    const view = render(<ReaderVocabularyReview marks={[{ ...first, vocabulary: { ...first.vocabulary!, context: "" } }]} onClose={vi.fn()} onNavigate={vi.fn()} />);
    expect(screen.queryByRole("tab", { name: "语境填空" })).not.toBeInTheDocument();
    view.unmount();
    applyLocale("en-US");
    const navigate = vi.fn();
    render(<ReaderVocabularyReview marks={[first]} onClose={vi.fn()} onNavigate={navigate} />);
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Context cloze" }), { button: 0, ctrlKey: false });
    expect(screen.getByRole("textbox", { name: "Fill in the saved selection" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Locate source" }));
    expect(navigate).toHaveBeenCalledExactlyOnceWith(first);
  });
});
