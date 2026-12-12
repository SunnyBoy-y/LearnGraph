import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { applyLocale } from "@/lib/i18n";
import { englishReadingFile } from "@/test/fixtures/english-reading";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";
import type { LocalVocabularyEntry } from "./local-vocabulary";
import { readerMarksKeyForUser } from "./reader-marks";
import { LocalVocabularyDialog } from "./local-vocabulary-dialog";
import { VocabularyContextsDialog } from "./reader-vocabulary-contexts-dialog";
import { indexVocabularyContexts, matchingVocabularyContexts } from "./reader-vocabulary-contexts";

const firstFile = { ...englishReadingFile, id: "first", original_name: "Financial.pdf" };
const secondFile = { ...englishReadingFile, id: "second", original_name: "River.pdf" };
const first: LocalVocabularyEntry = { key: "first-entry", file: firstFile, mark: readerVocabularyNotes[0] };
const second: LocalVocabularyEntry = { key: "second-entry", file: secondFile, mark: { ...first.mark, note: "本句指河岸。", vocabulary: { ...first.mark.vocabulary!, context: "They rested on the bank of the river." } } };

describe("saved context matching", () => {
  it("keeps contexts separate and does not infer lemmas or ignore capitalization by default", () => {
    const entries = [first, second, { ...second, key: "caps", mark: { ...second.mark, text: "Bank" } }, { ...second, key: "plural", mark: { ...second.mark, text: "banks" } }];
    const original = JSON.stringify(entries);
    expect(matchingVocabularyContexts(entries, "bank").map(entry => entry.key)).toEqual([first.key, second.key]);
    expect(matchingVocabularyContexts(entries, "bank", true).map(entry => entry.key)).toEqual([first.key, second.key, "caps"]);
    expect(indexVocabularyContexts(entries).get("bank")).toHaveLength(3);
    expect(JSON.stringify(entries)).toBe(original);
  });

  it("matches only supported typography/spacing variants, not substrings or missing targets", () => {
    const entry = { ...first, mark: { ...first.mark, text: "don’t  stop" } };
    expect(matchingVocabularyContexts([entry], "don't stop")).toEqual([entry]);
    expect(matchingVocabularyContexts([entry], "stop")).toEqual([]);
    expect(matchingVocabularyContexts([entry], " ")).toEqual([]);
  });
});

describe("read-only source context comparison", () => {
  it("shows original contexts and personal meanings without merging, writing or automatically navigating", () => {
    const open = vi.fn();
    const writes = vi.spyOn(Storage.prototype, "setItem");
    render(<VocabularyContextsDialog target={first} entries={[first, second]} onClose={vi.fn()} onOpenSource={open} />);
    expect(screen.getAllByLabelText("保存的语境").map(element => element.textContent)).toEqual([first.mark.vocabulary!.context, second.mark.vocabulary!.context]);
    expect(screen.getByText(first.mark.note!)).toBeInTheDocument();
    expect(screen.getByText(second.mark.note!)).toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "打开原文：River.pdf · 第 1 页" }));
    expect(open).toHaveBeenCalledExactlyOnceWith(second);
    writes.mockRestore();
  });

  it("includes capitalization variants only after explicit selection and never invents absent context", () => {
    const capital = { ...second, key: "caps", mark: { ...second.mark, text: "Bank", vocabulary: { ...second.mark.vocabulary!, context: "" } } };
    render(<VocabularyContextsDialog target={first} entries={[first, capital]} onClose={vi.fn()} onOpenSource={vi.fn()} />);
    expect(screen.queryByText("Bank", { exact: true })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "包含大小写变体" }));
    expect(screen.getByText("Bank", { exact: true })).toBeInTheDocument();
    expect(screen.getByText("未保存可用的原文语境")).toBeInTheDocument();
  });

  it("paginates comparisons and provides English controls", () => {
    applyLocale("en-US");
    const entries = Array.from({ length: 8 }, (_, index) => ({ ...first, key: `entry-${index}`, mark: { ...first.mark, id: `mark-${index}` } }));
    render(<VocabularyContextsDialog target={entries[0]} entries={entries} onClose={vi.fn()} onOpenSource={vi.fn()} />);
    expect(within(screen.getByRole("list", { name: "Saved vocabulary contexts" })).getAllByRole("listitem")).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: "Next page", exact: true }));
    expect(within(screen.getByRole("list", { name: "Saved vocabulary contexts" })).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByRole("checkbox", { name: "Include capitalization variants" })).not.toBeChecked();
  });

  it("opens comparison across the allowed collection even when the background source filter is narrower", () => {
    localStorage.setItem(readerMarksKeyForUser("a", "preview", firstFile.id), JSON.stringify([first.mark]));
    localStorage.setItem(readerMarksKeyForUser("a", "preview", secondFile.id), JSON.stringify([second.mark]));
    render(<LocalVocabularyDialog userId="a" workspaceId="preview" files={[firstFile, secondFile]} onClose={vi.fn()} onOpenSource={vi.fn()} />);
    fireEvent.change(screen.getByRole("combobox", { name: "按来源资料筛选" }), { target: { value: firstFile.id } });
    fireEvent.click(screen.getByRole("button", { name: "对照语境：bank" }));
    const dialog = screen.getByRole("dialog", { name: "语境对照" });
    expect(within(dialog).getAllByLabelText("保存的语境").map(element => element.textContent)).toEqual([first.mark.vocabulary!.context, second.mark.vocabulary!.context]);
    act(() => {
      localStorage.setItem(readerMarksKeyForUser("a", "preview", firstFile.id), "[]");
      dispatchEvent(new StorageEvent("storage", { key: readerMarksKeyForUser("a", "preview", firstFile.id) }));
    });
    expect(screen.queryByRole("dialog", { name: "语境对照" })).not.toBeInTheDocument();
  });
});
