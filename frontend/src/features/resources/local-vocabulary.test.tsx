import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useLayoutEffect } from "react";
import { authStore } from "@/api/auth-store";
import { englishReadingFile } from "@/test/fixtures/english-reading";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";
import { readerMarksKeyForUser, useReaderMarks } from "./reader-marks";
import { parseLocalVocabularySnapshot, readLocalVocabularySnapshot, useLocalVocabulary } from "./local-vocabulary";
import { LocalVocabularyDialog } from "./local-vocabulary-dialog";

const first = { ...englishReadingFile, id: "first", original_name: "First.pdf" };
const second = { ...englishReadingFile, id: "second", original_name: "Second.pdf" };
const note = readerVocabularyNotes[0];
const save = (user: string, workspace: string, file: string, value: unknown) => localStorage.setItem(readerMarksKeyForUser(user, workspace, file), JSON.stringify(value));

describe("read-only local vocabulary collection", () => {
  it("reuses an unchanged scoped snapshot across unrelated renders", () => {
    save("a", "preview", first.id, [note]);
    const files = [first];
    const get = vi.spyOn(Storage.prototype, "getItem");
    const view = renderHook(() => useLocalVocabulary("a", "preview", files));
    const reads = get.mock.calls.length;
    view.rerender(); view.rerender(); view.rerender();
    expect(view.result.current.entries).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(reads);
    get.mockRestore();
  });

  it("ignores foreign scoped notifications and keeps legacy notifications compatible", () => {
    save("a", "preview", first.id, [note]);
    const files = [first];
    const get = vi.spyOn(Storage.prototype, "getItem");
    const view = renderHook(() => useLocalVocabulary("a", "preview", files));
    const reads = get.mock.calls.length;
    act(() => dispatchEvent(new CustomEvent("lg:pdf-marks:changed", { detail: { key: readerMarksKeyForUser("b", "preview", first.id) } })));
    expect(get).toHaveBeenCalledTimes(reads);
    act(() => {
      save("a", "preview", first.id, [note, readerVocabularyNotes[1]]);
      dispatchEvent(new Event("lg:pdf-marks:changed"));
    });
    expect(view.result.current.entries).toHaveLength(2);
    get.mockRestore();
  });

  it("rechecks changes between render and subscription without requiring a notification", () => {
    save("a", "preview", first.id, [note]);
    const files = [first];
    function Harness() {
      const data = useLocalVocabulary("a", "preview", files);
      useLayoutEffect(() => { save("a", "preview", first.id, [note, readerVocabularyNotes[1]]); }, []);
      return <p data-testid="subscription-count">{data.entries.length}</p>;
    }
    render(<Harness />);
    expect(screen.getByTestId("subscription-count")).toHaveTextContent("2");
  });

  it("invalidates the cache after the existing reader writer saves a scoped note", () => {
    const session = vi.spyOn(authStore, "getSession").mockReturnValue({ userId: "a", workspaceId: "preview", accessToken: "test" });
    const files = [first];
    const collection = renderHook(() => useLocalVocabulary("a", "preview", files));
    const reader = renderHook(() => useReaderMarks("preview", first.id));
    expect(collection.result.current.entries).toHaveLength(0);
    act(() => { expect(reader.result.current.saveNote(note, note.note!, true)).toBe(true); });
    expect(collection.result.current.entries.map(entry => entry.mark)).toEqual([note]);
    act(() => { expect(reader.result.current.saveNote(note, "Updated personal meaning", false)).toBe(true); });
    expect(collection.result.current.entries[0].mark.note).toBe("Updated personal meaning");
    session.mockRestore();
  });

  it("invalidates on a native storage clear and unsubscribes after unmount", () => {
    save("a", "preview", first.id, [note]);
    const files = [first];
    const view = renderHook(() => useLocalVocabulary("a", "preview", files));
    expect(view.result.current.entries).toHaveLength(1);
    act(() => { localStorage.removeItem(readerMarksKeyForUser("a", "preview", first.id)); dispatchEvent(new StorageEvent("storage", { key: null })); });
    expect(view.result.current.entries).toHaveLength(0);
    view.unmount();
    const get = vi.spyOn(Storage.prototype, "getItem");
    act(() => { dispatchEvent(new Event("lg:pdf-marks:changed")); dispatchEvent(new StorageEvent("storage", { key: null })); });
    expect(get).not.toHaveBeenCalled();
    get.mockRestore();
  });

  it("explicitly rereads direct changes and recovers storage access without writing", () => {
    save("a", "preview", first.id, [note]);
    const files = [first];
    const getItem = Storage.prototype.getItem;
    let blocked = true;
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key: string) {
      if (blocked && key === readerMarksKeyForUser("a", "preview", first.id)) throw new DOMException("Blocked", "SecurityError");
      return getItem.call(this, key);
    });
    const view = renderHook(() => useLocalVocabulary("a", "preview", files));
    expect(view.result.current.unreadableFiles).toBe(1);
    blocked = false;
    act(() => view.result.current.refresh());
    expect(view.result.current.entries).toHaveLength(1);
    save("a", "preview", first.id, [note, readerVocabularyNotes[1]]);
    act(() => view.result.current.refresh());
    expect(view.result.current.entries).toHaveLength(2);
    expect(view.result.current.unreadableFiles).toBe(0);
    get.mockRestore();
  });

  it("reads only exact keys for the supplied authorized PDF files and current account/workspace", () => {
    save("a", "preview", first.id, [note]);
    save("b", "preview", first.id, [{ ...note, text: "other-account" }]);
    save("a", "other", first.id, [{ ...note, text: "other-workspace" }]);
    save("a", "preview", "unavailable", [{ ...note, text: "not-allowed" }]);
    const get = vi.spyOn(Storage.prototype, "getItem");
    const keys = vi.spyOn(Storage.prototype, "key");
    const snapshot = readLocalVocabularySnapshot("a", "preview", [first, { ...second, workspace_id: "other" }, { ...second, mime_type: "image/png", original_name: "image.png" }]);
    const result = parseLocalVocabularySnapshot(snapshot, [first, second]);
    expect(result.entries.map(entry => entry.mark.text)).toEqual(["bank"]);
    expect(get.mock.calls.map(([key]) => key)).toEqual([readerMarksKeyForUser("a", "preview", first.id)]);
    expect(keys).not.toHaveBeenCalled();
    get.mockRestore(); keys.mockRestore();
  });

  it("keeps duplicate words and duplicate mark IDs from separate files distinct without writes", () => {
    save("a", "preview", first.id, [note]);
    save("a", "preview", second.id, [{ ...note, note: "A different context" }]);
    const writes = vi.spyOn(Storage.prototype, "setItem");
    const result = parseLocalVocabularySnapshot(readLocalVocabularySnapshot("a", "preview", [first, second]), [first, second]);
    expect(result.entries).toHaveLength(2);
    expect(new Set(result.entries.map(entry => entry.key)).size).toBe(2);
    expect(result.entries.map(entry => entry.mark.id)).toEqual([note.id, note.id]);
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it("reports malformed/unreadable local data without rewriting it or losing other files", () => {
    localStorage.setItem(readerMarksKeyForUser("a", "preview", first.id), "broken-json");
    save("a", "preview", second.id, [note]);
    const original = localStorage.getItem(readerMarksKeyForUser("a", "preview", first.id));
    const result = parseLocalVocabularySnapshot(readLocalVocabularySnapshot("a", "preview", [first, second]), [first, second]);
    expect(result.unreadableFiles).toBe(1);
    expect(result.entries).toHaveLength(1);
    expect(localStorage.getItem(readerMarksKeyForUser("a", "preview", first.id))).toBe(original);
    const nativeGet = Storage.prototype.getItem;
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key: string) {
      if (key === readerMarksKeyForUser("a", "preview", first.id)) throw new DOMException("Blocked", "SecurityError");
      return nativeGet.call(this, key);
    });
    const blocked = parseLocalVocabularySnapshot(readLocalVocabularySnapshot("a", "preview", [first, second]), [first, second]);
    expect(blocked.unreadableFiles).toBe(1);
    expect(blocked.entries).toHaveLength(1);
    get.mockRestore();
  });

  it("reacts to source-list and storage changes, and never falls back to guest notes", () => {
    save("local", "preview", first.id, [{ ...note, text: "guest-secret" }]);
    save("a", "preview", first.id, [note]);
    const view = renderHook(({ user, files }) => useLocalVocabulary(user, "preview", files), { initialProps: { user: "a", files: [first] } });
    expect(view.result.current.entries).toHaveLength(1);
    act(() => {
      save("a", "preview", first.id, [note, readerVocabularyNotes[1]]);
      dispatchEvent(new StorageEvent("storage", { key: readerMarksKeyForUser("a", "preview", first.id) }));
    });
    expect(view.result.current.entries).toHaveLength(2);
    view.rerender({ user: "b", files: [first] });
    expect(view.result.current.entries).toHaveLength(0);
    view.rerender({ user: "a", files: [] });
    expect(view.result.current.entries).toHaveLength(0);
    view.rerender({ user: "", files: [first] });
    expect(view.result.current.entries).toHaveLength(0);
  });
});

describe("local vocabulary collection dialog", () => {
  it("rereads without changing the current source or query and never writes notes", () => {
    save("a", "preview", first.id, [note]);
    save("a", "preview", second.id, [readerVocabularyNotes[1]]);
    render(<LocalVocabularyDialog userId="a" workspaceId="preview" files={[first, second]} onClose={vi.fn()} onOpenSource={vi.fn()} />);
    const search = screen.getByRole("searchbox", { name: "搜索本机词句" });
    const source = screen.getByRole("combobox", { name: "按来源资料筛选" });
    fireEvent.change(search, { target: { value: "bank" } });
    fireEvent.change(source, { target: { value: first.id } });
    save("a", "preview", first.id, [{ ...note, note: "Updated outside the dialog" }]);
    const writes = vi.spyOn(Storage.prototype, "setItem");
    fireEvent.click(screen.getByRole("button", { name: "重新读取本机词句" }));
    expect(search).toHaveValue("bank");
    expect(source).toHaveValue(first.id);
    expect(screen.getByText("Updated outside the dialog")).toBeInTheDocument();
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it("filters by source/context and opens only the selected original mark without writes", () => {
    save("a", "preview", first.id, [note]);
    save("a", "preview", second.id, [readerVocabularyNotes[1]]);
    const open = vi.fn();
    const close = vi.fn();
    const writes = vi.spyOn(Storage.prototype, "setItem");
    render(<LocalVocabularyDialog userId="a" workspaceId="preview" files={[first, second]} onClose={close} onOpenSource={open} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索本机词句" }), { target: { value: "loan" } });
    const list = screen.getByRole("list", { name: "本机词句列表" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByText(first.original_name)).toBeInTheDocument();
    fireEvent.click(within(list).getByRole("button", { name: /打开原文/ }));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ file: first, mark: note }));
    expect(close).toHaveBeenCalledOnce();
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it("uses bounded pagination and current filtered notes in shared self-review", () => {
    save("a", "preview", first.id, Array.from({ length: 25 }, (_, index) => ({ ...note, id: `note-${index}`, text: `word-${index}` })));
    render(<LocalVocabularyDialog userId="a" workspaceId="preview" files={[first]} onClose={vi.fn()} onOpenSource={vi.fn()} />);
    expect(within(screen.getByRole("list", { name: "本机词句列表" })).getAllByRole("listitem")).toHaveLength(20);
    fireEvent.click(screen.getByRole("button", { name: "下一页", exact: true }));
    expect(within(screen.getByRole("list", { name: "本机词句列表" })).getAllByRole("listitem")).toHaveLength(5);
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索本机词句" }), { target: { value: "word-24" } });
    fireEvent.click(screen.getByRole("button", { name: "词句自测", exact: true }));
    expect(within(screen.getByRole("dialog", { name: "词句自测" })).getByText("word-24")).toBeInTheDocument();
  });
});
