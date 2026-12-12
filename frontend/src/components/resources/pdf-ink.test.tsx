import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authStore } from "@/api/auth-store";
import { toast } from "@/lib/notifications";
import { inkStrokeHit, pdfInkStorageKey, usePdfInk, validInkStroke, validTextAnnotation, type PdfInkStroke, type PdfTextAnnotation } from "./pdf-ink";

vi.mock("@/lib/notifications", () => ({ toast: { error: vi.fn() } }));
const stroke: PdfInkStroke = { id: "one", page: 1, kind: "pen", color: "#dc2626", width: 0.004, points: [{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.2 }] };
const second: PdfInkStroke = { ...stroke, id: "two", page: 2, kind: "marker" };
const note: PdfTextAnnotation = { id: "note-1", page: 1, x: 0.2, y: 0.3, text: "Key finding", color: "#2563eb", fontSize: 0.025 };
const secondNote: PdfTextAnnotation = { id: "note-2", page: 2, x: 0.5, y: 0.6, text: "Check ref", color: "#dc2626", fontSize: 0.02 };
beforeEach(() => { localStorage.clear(); vi.spyOn(authStore, "getSession").mockReturnValue(null); vi.clearAllMocks(); });

describe("PDF ink persistence and history", () => {
  it("separates ink by account, workspace and file without altering legacy marks", () => {
    const key = pdfInkStorageKey("ws", "pdf");
    expect(key).not.toBe(pdfInkStorageKey("other", "pdf"));
    expect(key).not.toBe(pdfInkStorageKey("ws", "other"));
    vi.spyOn(authStore, "getSession").mockReturnValue({ userId: "other", workspaceId: "ws", accessToken: "test" });
    expect(key).not.toBe(pdfInkStorageKey("ws", "pdf"));
    const legacyKey = "lg:pdf-marks:" + JSON.stringify(["local", "ws", "pdf"]);
    localStorage.setItem(legacyKey, '[{"legacy":"unchanged"}]');
    const { result } = renderHook(() => usePdfInk(key));
    act(() => { expect(result.current.onChange({ add: [stroke] })).toBe(true); });
    expect(result.current.strokesByPage[1]).toEqual([stroke]);
    expect(localStorage.getItem(legacyKey)).toBe('[{"legacy":"unchanged"}]');
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ version: 1, strokes: [stroke] });
  });
  it("undoes and redoes complete gestures, clearing redo after a new stroke", () => {
    const { result } = renderHook(() => usePdfInk("ink"));
    act(() => { result.current.onChange({ add: [stroke] }); result.current.onChange({ add: [second] }); });
    expect(result.current.canUndo).toBe(true);
    act(() => { result.current.undo(); });
    expect(result.current.strokes).toEqual([stroke]);
    expect(result.current.canRedo).toBe(true);
    act(() => { result.current.redo(); });
    expect(result.current.strokes).toEqual([stroke, second]);
    act(() => { result.current.onChange({ remove: [stroke.id, second.id] }); });
    expect(result.current.strokes).toEqual([]);
    act(() => { result.current.undo(); });
    expect(result.current.strokes).toEqual([stroke, second]);
    act(() => { result.current.onChange({ add: [{ ...stroke, id: "third" }] }); });
    expect(result.current.canRedo).toBe(false);
  });
  it("clears only the requested physical page and permits undo", () => {
    const { result } = renderHook(() => usePdfInk("ink"));
    act(() => { result.current.onChange({ add: [stroke, second] }); });
    act(() => { result.current.clearPage(1); });
    expect(result.current.strokes).toEqual([second]);
    act(() => { result.current.undo(); });
    expect(result.current.strokes).toEqual([stroke, second]);
  });
  it("survives reopening and shares changes between two reader entries", () => {
    const first = renderHook(() => usePdfInk("ink"));
    const secondView = renderHook(() => usePdfInk("ink"));
    act(() => { first.result.current.onChange({ add: [stroke] }); });
    expect(secondView.result.current.strokes).toEqual([stroke]);
    act(() => { secondView.result.current.onChange({ add: [second] }); });
    expect(first.result.current.strokes).toEqual([stroke, second]);
    expect(first.result.current.canUndo).toBe(false);
    first.unmount();
    const reopened = renderHook(() => usePdfInk("ink"));
    expect(reopened.result.current.strokes).toEqual([stroke, second]);
    expect(reopened.result.current.canUndo).toBe(false);
  });
  it("invalidates stale undo on external changes and preserves those changes on the next edit", () => {
    const { result } = renderHook(() => usePdfInk("ink"));
    act(() => { result.current.onChange({ add: [stroke] }); });
    act(() => {
      localStorage.setItem("ink", JSON.stringify({ version: 1, strokes: [stroke, second] }));
      window.dispatchEvent(new StorageEvent("storage", { key: "ink" }));
    });
    expect(result.current.canUndo).toBe(false);
    act(() => { expect(result.current.undo()).toBe(false); result.current.onChange({ add: [{ ...stroke, id: "third" }] }); });
    expect(result.current.strokes.map(item => item.id)).toEqual(["one", "two", "third"]);
    act(() => { result.current.undo(); });
    expect(result.current.strokes).toEqual([stroke, second]);
  });
  it.each(['{"version":2,"strokes":[]}', 'broken', '{"version":1,"strokes":[{}]}', JSON.stringify({ version: 1, strokes: [stroke, stroke] })])("does not overwrite unsupported or damaged records: %s", raw => {
    localStorage.setItem("ink", raw);
    const { result } = renderHook(() => usePdfInk("ink"));
    expect(result.current.writable).toBe(false);
    act(() => { expect(result.current.onChange({ add: [stroke] })).toBe(false); });
    expect(localStorage.getItem("ink")).toBe(raw);
    expect(toast.error).toHaveBeenCalled();
  });
  it("retains additional stored metadata", () => {
    localStorage.setItem("ink", JSON.stringify({ version: 1, extra: "retain", strokes: [{ ...stroke, custom: true }] }));
    const { result } = renderHook(() => usePdfInk("ink"));
    act(() => { result.current.onChange({ add: [second] }); });
    expect(JSON.parse(localStorage.getItem("ink")!)).toMatchObject({ extra: "retain", strokes: [{ custom: true }, {}] });
  });
  it("does not claim a failed storage write succeeded or change undo history", () => {
    const { result } = renderHook(() => usePdfInk("ink"));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("quota", "QuotaExceededError"); });
    act(() => { expect(result.current.onChange({ add: [stroke] })).toBe(false); });
    expect(result.current.strokes).toEqual([]);
    expect(result.current.canUndo).toBe(false);
    expect(toast.error).toHaveBeenCalled();
  });
  it("bounds record size and rejects invalid coordinates and duplicate stroke ids", () => {
    const { result } = renderHook(() => usePdfInk("ink"));
    act(() => { expect(result.current.onChange({ add: [{ ...stroke, points: [{ x: NaN, y: 0 }] }] })).toBe(false); });
    act(() => { expect(result.current.onChange({ add: [stroke, stroke] })).toBe(false); });
    const many = Array.from({ length: 31 }, (_, index) => ({ ...stroke, id: String(index), points: Array.from({ length: 4096 }, () => ({ x: 0.1, y: 0.2 })) }));
    act(() => { expect(result.current.onChange({ add: many })).toBe(false); });
    expect(localStorage.getItem("ink")).toBeNull();
  });
  it("keeps unscoped ink temporary and isolated between mounts", () => {
    const first = renderHook(() => usePdfInk());
    const secondView = renderHook(() => usePdfInk());
    act(() => { first.result.current.onChange({ add: [stroke] }); });
    expect(first.result.current.strokes).toEqual([stroke]);
    expect(secondView.result.current.strokes).toEqual([]);
    expect(first.result.current.persistent).toBe(false);
    expect(localStorage.length).toBe(0);
    act(() => { first.result.current.undo(); });
    expect(first.result.current.strokes).toEqual([]);
  });
  it("does not mix records or history after switching files", () => {
    const { result, rerender } = renderHook(({ id }) => usePdfInk(id), { initialProps: { id: "first" } });
    act(() => { result.current.onChange({ add: [stroke] }); });
    rerender({ id: "second" });
    expect(result.current.strokes).toEqual([]);
    expect(result.current.canUndo).toBe(false);
    act(() => { result.current.onChange({ add: [second] }); });
    rerender({ id: "first" });
    expect(result.current.strokes).toEqual([stroke]);
    expect(result.current.canUndo).toBe(false);
  });
  it("persists, updates, removes, undoes, and clears text annotations per page", () => {
    const { result } = renderHook(() => usePdfInk("ink"));
    act(() => { expect(result.current.onChange({ addTexts: [note, secondNote] })).toBe(true); });
    expect(result.current.textsByPage[1]).toEqual([note]);
    expect(result.current.textsByPage[2]).toEqual([secondNote]);
    const updated = { ...note, text: "Updated finding", x: 0.35, y: 0.45 };
    act(() => { expect(result.current.onChange({ updateTexts: [updated] })).toBe(true); });
    expect(result.current.textsByPage[1]).toEqual([updated]);
    act(() => { result.current.undo(); });
    expect(result.current.textsByPage[1]).toEqual([note]);
    act(() => { result.current.redo(); });
    expect(result.current.textsByPage[1]).toEqual([updated]);
    act(() => { result.current.clearPage(1); });
    expect(result.current.textsByPage[1]).toBeUndefined();
    expect(result.current.textsByPage[2]).toEqual([secondNote]);
    act(() => { result.current.undo(); });
    expect(result.current.textsByPage[1]).toEqual([updated]);
  });
  it("rejects invalid text annotations", () => {
    expect(validTextAnnotation({ ...note, text: "   " })).toBe(false);
    expect(validTextAnnotation({ ...note, x: 1.5 })).toBe(false);
    expect(validTextAnnotation({ ...note, fontSize: 0 })).toBe(false);
    expect(validTextAnnotation({ ...note, color: "red" })).toBe(false);
    expect(validTextAnnotation(note)).toBe(true);
  });
});

describe("PDF ink geometry", () => {
  it("detects a swept eraser crossing the middle of a stroke even when both endpoints miss", () => {
    expect(inkStrokeHit(stroke, { x: 0.4, y: 0.1 }, { x: 0.4, y: 0.4 }, 612, 792)).toBe(true);
    expect(inkStrokeHit(stroke, { x: 0.8, y: 0.1 }, { x: 0.8, y: 0.4 }, 612, 792)).toBe(false);
  });
  it("handles dots, non-square pages, parallel segments and scaled thickness", () => {
    const dot = { ...stroke, points: [stroke.points[0]] };
    expect(inkStrokeHit(dot, { x: 0.1, y: 0.2 }, { x: 0.1, y: 0.2 }, 200, 1000)).toBe(true);
    expect(inkStrokeHit(dot, { x: 0.1, y: 0.3 }, { x: 0.1, y: 0.3 }, 200, 1000)).toBe(false);
    expect(inkStrokeHit(stroke, { x: 0.1, y: 0.21 }, { x: 0.6, y: 0.21 }, 612, 792)).toBe(true);
    expect(inkStrokeHit(stroke, { x: 0.1, y: 0.21 }, { x: 0.6, y: 0.21 }, 1224, 1584)).toBe(false);
  });
  it.each([{ ...stroke, page: 0 }, { ...stroke, color: "url(javascript:alert(1))" }, { ...stroke, points: [{ x: -1, y: 0.2 }] }, { ...stroke, width: Infinity }, { ...stroke, points: [] }])("rejects unsafe strokes: %j", invalid => expect(validInkStroke(invalid)).toBe(false));
});
