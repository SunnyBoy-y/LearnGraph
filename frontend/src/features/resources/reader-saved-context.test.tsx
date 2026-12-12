import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { applyLocale } from "@/lib/i18n";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";
import { ReaderSavedContext } from "./reader-saved-context";
import { ReaderVocabularyReview } from "./reader-vocabulary-review";

describe("saved-selection context emphasis", () => {
  it.each([
    ["bank", "The bank approved the loan.", "bank"],
    ["don't stop", "They said: don’t  \nstop, please.", "don’t  \nstop"],
    ["C++", "Learning C++ takes practice.", "C++"],
    ["bank", "A bankrupt firm closed.", "bank"],
  ])("preserves every source character while emphasizing a unique supported span: %s", (selection, context, selected) => {
    const original = context;
    const view = render(<blockquote><ReaderSavedContext selection={selection} context={context} /></blockquote>);
    expect(view.container.querySelector("blockquote")!.textContent).toBe(original);
    expect(view.container.querySelectorAll("mark")).toHaveLength(1);
    expect(view.container.querySelector("mark")!.textContent).toBe(selected);
  });

  it.each([
    ["bank", "A bank near another bank."],
    ["ana", "A banana grew nearby."],
    ["bank", "Bank approved the loan."],
    ["bank", "The bank and ＢＡＮＫ are different renderings."],
    ["bank", "No matching selection here."],
    ["bank", "bank"],
    ["bank", " \n "],
  ])("keeps unavailable or ambiguous context unchanged without guessing a span: %s", (selection, context) => {
    const view = render(<blockquote><ReaderSavedContext selection={selection} context={context} /></blockquote>);
    expect(view.container.querySelector("blockquote")!.textContent).toBe(context);
    expect(view.container.querySelector("mark")).toBeNull();
  });

  it("never interprets source HTML and has no interactive or write behavior", () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    const context = "Literal <img src=x> is source text.";
    const view = render(<blockquote><ReaderSavedContext selection="img" context={context} /></blockquote>);
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.querySelector("blockquote")!.textContent).toBe(context);
    fireEvent.click(view.container.querySelector("mark")!);
    expect(view.container.querySelector("button,a,input")).toBeNull();
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it("removes a stale emphasis when the saved context changes", () => {
    const view = render(<blockquote><ReaderSavedContext selection="bank" context="The bank opened." /></blockquote>);
    expect(view.container.querySelector("mark")).not.toBeNull();
    view.rerender(<blockquote><ReaderSavedContext selection="bank" context="A bank near another bank." /></blockquote>);
    expect(view.container.querySelector("mark")).toBeNull();
    expect(view.container.querySelector("blockquote")!.textContent).toBe("A bank near another bank.");
  });

  it("provides an English explanation without altering source text", () => {
    applyLocale("en-US");
    const view = render(<ReaderSavedContext selection="bank" context="The bank opened." />);
    expect(view.container.querySelector("mark")).toHaveAttribute("title", "Unique text match for the saved selection");
    expect(view.container.textContent).toBe("The bank opened.");
  });

  it("is wired into visible review context but does not reveal a cloze answer", () => {
    applyLocale("zh-CN");
    render(<ReaderVocabularyReview marks={readerVocabularyNotes} onClose={vi.fn()} onNavigate={vi.fn()} />);
    expect(screen.getByRole("dialog").querySelector("blockquote mark")).not.toBeNull();
    expect(screen.getByRole("heading", { name: "bank", exact: true })).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "语境填空" }), { button: 0, ctrlKey: false });
    expect(document.querySelector('[role="dialog"] blockquote mark')).toBeNull();
    expect(screen.queryByRole("heading", { name: "bank", exact: true })).not.toBeInTheDocument();
  });
});
