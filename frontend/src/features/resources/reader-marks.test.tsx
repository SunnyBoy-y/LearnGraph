import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authStore } from "@/api/auth-store";
import { createSelectionMark, readerMarksKey, useReaderMarks, type ReaderMark } from "./reader-marks";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";

vi.mock("@/lib/notifications", () => ({ toast: { error: vi.fn() } }));
const rect = { x: 0.1, y: 0.25, width: 0.7, height: 0.02 };
const note: ReaderMark = { id: "note", page: 3, kind: "note", text: "Original evidence\n  Keep whitespace.", note: "Initial note", rects: [rect] };
beforeEach(() => { localStorage.clear(); vi.spyOn(authStore, "getSession").mockReturnValue({ userId: "reader", workspaceId: "ws", accessToken: "test" }); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("reader marks storage and mutations", () => {
  it("saves and edits vocabulary as additive note metadata while retaining legacy records", () => {
    const first = renderHook(() => useReaderMarks("ws", "pdf"));
    const second = renderHook(() => useReaderMarks("ws", "pdf"));
    act(() => { first.result.current.saveMarks([note]); });
    const vocabulary = readerVocabularyNotes[0];
    act(() => { expect(first.result.current.saveNote(vocabulary, vocabulary.note!, true)).toBe(true); });
    expect(second.result.current.marks).toEqual([note, vocabulary]);
    act(() => { expect(second.result.current.saveNote(vocabulary, "A revised contextual meaning", false)).toBe(true); });
    expect(first.result.current.marks[0]).toEqual(note);
    expect(first.result.current.marks[1]).toEqual({ ...vocabulary, note: "A revised contextual meaning" });
    expect(first.result.current.highlightsByPage[1]).toEqual(vocabulary.rects);
  });

  it("reads the existing storage schema without rewriting it or losing coordinates", () => {
    const raw = JSON.stringify([{ ...note, custom_metadata: "preserve" }]);
    localStorage.setItem(readerMarksKey("ws", "pdf"), raw);
    const { result } = renderHook(() => useReaderMarks("ws", "pdf"));
    expect(result.current.marks[0]).toMatchObject(note);
    expect(result.current.highlightsByPage[3]).toEqual([rect]);
    expect(localStorage.getItem(readerMarksKey("ws", "pdf"))).toBe(raw);
    act(() => { result.current.toggleBookmark(1); });
    expect(JSON.parse(localStorage.getItem(readerMarksKey("ws", "pdf"))!)[0].custom_metadata).toBe("preserve");
  });

  it("toggles a unique page bookmark without removing notes or highlights on that page", () => {
    const { result } = renderHook(() => useReaderMarks("ws", "pdf"));
    act(() => { result.current.saveMarks([note]); result.current.toggleBookmark(3); });
    expect(result.current.marks.filter(mark => mark.kind === "bookmark")).toHaveLength(1);
    act(() => { result.current.toggleBookmark(3); });
    expect(result.current.marks).toEqual([note]);
    expect(result.current.toggleBookmark(0)).toBe(false);
    expect(result.current.toggleBookmark(1.5)).toBe(false);
  });

  it("updates all mounted views and observes cross-tab storage changes", () => {
    const first = renderHook(() => useReaderMarks("ws", "pdf"));
    const second = renderHook(() => useReaderMarks("ws", "pdf"));
    act(() => { first.result.current.saveMarks([note]); });
    expect(second.result.current.marks).toEqual([note]);
    act(() => { second.result.current.toggleBookmark(5); });
    expect(first.result.current.marks).toHaveLength(2);
    act(() => {
      localStorage.setItem(readerMarksKey("ws", "pdf"), "[]");
      window.dispatchEvent(new StorageEvent("storage", { key: readerMarksKey("ws", "pdf") }));
    });
    expect(first.result.current.marks).toEqual([]);
    expect(second.result.current.highlightsByPage).toEqual({});
  });

  it("isolates marks by account, workspace, and file", () => {
    const first = renderHook(() => useReaderMarks("ws", "pdf"));
    act(() => { first.result.current.saveMarks([note]); });
    first.unmount();
    const differentFile = renderHook(() => useReaderMarks("ws", "another"));
    expect(differentFile.result.current.marks).toEqual([]);
    differentFile.unmount();
    const differentWorkspace = renderHook(() => useReaderMarks("other-ws", "pdf"));
    expect(differentWorkspace.result.current.marks).toEqual([]);
    differentWorkspace.unmount();
    vi.mocked(authStore.getSession).mockReturnValue({ userId: "other-reader", workspaceId: "ws", accessToken: "test" });
    const differentUser = renderHook(() => useReaderMarks("ws", "pdf"));
    expect(differentUser.result.current.marks).toEqual([]);
  });

  it.each(['{"bad":true}', '[null]', '[{"id":"broken","rects":null}]', 'broken JSON'])("does not overwrite malformed old records: %s", raw => {
    const key = readerMarksKey("ws", "pdf");
    localStorage.setItem(key, raw);
    const { result } = renderHook(() => useReaderMarks("ws", "pdf"));
    expect(result.current.highlightsByPage).toEqual({});
    expect(result.current.toggleBookmark(1)).toBe(false);
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it("does not claim success if local storage is unavailable", () => {
    localStorage.setItem(readerMarksKey("ws", "pdf"), JSON.stringify([note]));
    const { result } = renderHook(() => useReaderMarks("ws", "pdf"));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    expect(result.current.toggleBookmark(2)).toBe(false);
    expect(result.current.marks).toEqual([note]);
  });

  it("edits a note without duplicating it, clobbering another mark, or reviving a deletion", () => {
    const first = renderHook(() => useReaderMarks("ws", "pdf"));
    const second = renderHook(() => useReaderMarks("ws", "pdf"));
    act(() => { first.result.current.saveMarks([note]); second.result.current.toggleBookmark(4); });
    act(() => { expect(first.result.current.saveNote(note, "  Updated note  ", false)).toBe(true); });
    expect(second.result.current.marks).toHaveLength(2);
    expect(second.result.current.marks[0]).toEqual({ ...note, note: "Updated note" });
    act(() => { second.result.current.saveMarks(current => current.filter(mark => mark.id !== note.id)); });
    expect(first.result.current.saveNote(note, "Stale edit", false)).toBe(false);
    expect(first.result.current.marks).toHaveLength(1);
    act(() => { expect(first.result.current.saveNote({ ...note, id: "new" }, "New note", true)).toBe(true); });
    expect(first.result.current.marks.map(mark => mark.id)).not.toContain("note");
    expect(first.result.current.marks).toHaveLength(2);
  });

  it("rejects invalid selection locators and keeps original selected text unchanged", () => {
    expect(createSelectionMark("note", "text", { page: 0, bounding_rects: [rect] })).toBeUndefined();
    expect(createSelectionMark("highlight", "text", { page: 2, bounding_rects: [null, { x: "bad" }] })).toBeUndefined();
    expect(createSelectionMark("note", note.text, { page: 3, bounding_rects: [rect] })).toMatchObject({ text: note.text, page: 3, rects: [rect] });
  });

  it("preserves and edits long legacy notes while bounding newly created annotations", () => {
    const legacy = { ...note, note: "x".repeat(5000) };
    const key = readerMarksKey("ws", "pdf");
    localStorage.setItem(key, JSON.stringify([legacy]));
    const { result } = renderHook(() => useReaderMarks("ws", "pdf"));
    expect(result.current.marks[0].note).toHaveLength(5000);
    act(() => { expect(result.current.saveNote(legacy, "y" + "x".repeat(4999), false)).toBe(true); });
    expect(result.current.marks[0].note).toHaveLength(5000);
    expect(result.current.marks[0].text).toBe(note.text);
    expect(result.current.saveNote({ ...note, id: "new" }, "z".repeat(4001), true)).toBe(false);
    expect(result.current.marks).toHaveLength(1);
  });
});
