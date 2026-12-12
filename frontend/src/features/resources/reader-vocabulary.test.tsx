import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { applyLocale } from "@/lib/i18n";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";
import { createReaderVocabularyMark, readerVocabularyContext } from "./reader-vocabulary";
import { ReaderVocabularyReview } from "./reader-vocabulary-review";
import { ReaderMarksPanel } from "./reader-marks-panel";
import type { ReaderMark } from "./reader-marks";

describe("source-bearing vocabulary notes", () => {
  const first = readerVocabularyNotes[0];
  it("preserves exact source selection and coordinates without generating a meaning", () => {
    const mark = createReaderVocabularyMark(" bank ", { page: 1, bounding_rects: first.rects }, {
      content: first.vocabulary!.context, title: "Source.pdf", documentRevisionId: "revision", chunkId: "chunk",
    })!;
    expect(mark).toMatchObject({ kind: "note", text: " bank ", page: 1, rects: first.rects, vocabulary: { version: 1, source_title: "Source.pdf", document_revision_id: "revision", chunk_id: "chunk" } });
    expect(mark.vocabulary.context).toBe(first.vocabulary!.context);
    expect(mark.note).toBeUndefined();
  });
  it("does not invent context or a chunk anchor for ambiguous or unmatched words", () => {
    for (const content of ["The bank is near the river bank.", "There is no matching target."]) {
      const mark = createReaderVocabularyMark("bank", { page: 1, bounding_rects: first.rects }, { content, chunkId: "wrong-anchor" })!;
      expect(mark.vocabulary.context).toBe("");
      expect(mark.vocabulary.chunk_id).toBeUndefined();
    }
  });
  it("rejects missing source geometry and non-English selections without changing ordinary notes", () => {
    expect(createReaderVocabularyMark("bank", { page: 1 })).toBeUndefined();
    expect(createReaderVocabularyMark("原文内容", { page: 1, bounding_rects: first.rects })).toBeUndefined();
    expect(readerVocabularyContext({ ...first, vocabulary: undefined })).toBeUndefined();
  });
  it.each([null, { version: 2, context: "future" }, { version: 1, context: {} }, { version: 1, context: "", source_title: 42 }])("treats unrecognized optional metadata as an ordinary note: %j", vocabulary => {
    const mark = { ...first, vocabulary } as unknown as ReaderMark;
    expect(readerVocabularyContext(mark)).toBeUndefined();
    render(<ReaderMarksPanel marks={[mark]} currentPage={1} onNavigate={vi.fn()} onToggleBookmark={vi.fn()} onEditNote={vi.fn()} onRemove={vi.fn(() => true)} />);
    expect(screen.getByText(first.note!)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "词句自测" })).not.toBeInTheDocument();
  });
});

describe("vocabulary self-review state", () => {
  it("respects the current mark search, including context text", () => {
    render(<ReaderMarksPanel marks={readerVocabularyNotes} currentPage={1} onNavigate={vi.fn()} onToggleBookmark={vi.fn()} onEditNote={vi.fn()} onRemove={vi.fn(() => true)} />);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "loan" } });
    fireEvent.click(screen.getByRole("button", { name: "词句自测" }));
    const review = within(screen.getByRole("dialog", { name: "词句自测" }));
    expect(review.getByRole("heading", { name: "bank", exact: true })).toBeInTheDocument();
    expect(review.getByText("1 / 1")).toBeInTheDocument();
    expect(review.getByRole("button", { name: "下一条词句" })).toBeDisabled();
  });
  it("hides an externally edited meaning and safely handles deleted notes without writing", () => {
    const navigate = vi.fn();
    const view = render(<ReaderVocabularyReview marks={readerVocabularyNotes} onClose={vi.fn()} onNavigate={navigate} />);
    fireEvent.click(screen.getByRole("button", { name: "查看释义" }));
    expect(screen.getByText(readerVocabularyNotes[0].note!)).toBeInTheDocument();
    view.rerender(<ReaderVocabularyReview marks={[{ ...readerVocabularyNotes[0], note: "Externally revised meaning" }]} onClose={vi.fn()} onNavigate={navigate} />);
    expect(screen.queryByText("Externally revised meaning")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("释义已隐藏");
    view.rerender(<ReaderVocabularyReview marks={[]} onClose={vi.fn()} onNavigate={navigate} />);
    expect(screen.queryByText("bank", { exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下一条词句" })).toBeDisabled();
    expect(navigate).not.toHaveBeenCalled();
  });
  it("provides English controls and keeps answers hidden on previous/next navigation", () => {
    applyLocale("en-US");
    render(<ReaderVocabularyReview marks={readerVocabularyNotes} onClose={vi.fn()} onNavigate={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Next vocabulary note" }));
    expect(screen.getByRole("heading", { name: "kept walking", exact: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reveal meaning" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous vocabulary note" }));
    expect(screen.queryByText(readerVocabularyNotes[0].note!)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous vocabulary note" })).toBeDisabled();
  });
});
