import { fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PdfInkLayer } from "./pdf-ink-layer";
import { inkPath, type PdfInkChange, type PdfInkController, type PdfInkStroke, type PdfTextAnnotation } from "./pdf-ink";

const saved: PdfInkStroke = { id: "saved", page: 3, kind: "pen", color: "#dc2626", width: 0.004, points: [{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.2 }] };
const savedNote: PdfTextAnnotation = { id: "note-saved", page: 3, x: 0.25, y: 0.35, text: "Existing note", color: "#202124", fontSize: 14 / 612 };
const bounds = new DOMRect(10, 20, 612, 792);
class TestPointerEvent extends MouseEvent {
  pointerId: number;
  isPrimary: boolean;
  pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.isPrimary = init.isPrimary ?? true;
    this.pointerType = init.pointerType ?? "mouse";
  }
}
beforeEach(() => { vi.stubGlobal("PointerEvent", TestPointerEvent); });
afterEach(() => { vi.unstubAllGlobals(); });

function setup(tool: PdfInkController["tool"] = "pen", textsByPage: PdfInkController["textsByPage"] = { 3: [savedNote] }) {
  const onChange = vi.fn((_change: PdfInkChange) => true);
  const ink: PdfInkController = { tool, size: tool === "text" ? 14 : 4, color: "#2563eb", strokesByPage: { 3: [saved] }, textsByPage, onChange };
  const { container } = render(<div className="document-pdf-surface" tabIndex={0}><PdfInkLayer ink={ink} page={3} scale={1} /></div>);
  const surface = container.querySelector<HTMLDivElement>(".document-pdf-ink")!;
  surface.getBoundingClientRect = () => bounds;
  surface.setPointerCapture = vi.fn();
  surface.hasPointerCapture = () => true;
  surface.releasePointerCapture = vi.fn();
  const at = (x: number, y: number, options: PointerEventInit = {}) => ({ clientX: bounds.left + x * bounds.width, clientY: bounds.top + y * bounds.height, pointerId: 1, isPrimary: true, button: 0, ...options });
  return { container, surface, onChange, at };
}

describe("PDF ink pointer lifecycle", () => {
  it("commits exactly one zoom-independent stroke on pointer up, never on move", () => {
    const { surface, onChange, at } = setup();
    fireEvent.pointerDown(surface, at(0.2, 0.3));
    fireEvent.pointerMove(surface, at(0.4, 0.35));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.pointerUp(surface, at(0.6, 0.3));
    expect(onChange).toHaveBeenCalledOnce();
    const stroke = onChange.mock.calls[0][0].add![0];
    expect(stroke).toMatchObject({ page: 3, kind: "pen", color: "#2563eb", width: 4 / 612 });
    expect(stroke.points).toEqual([{ x: 0.2, y: expect.closeTo(0.3, 8) }, { x: 0.4, y: 0.35 }, { x: 0.6, y: expect.closeTo(0.3, 8) }]);
  });
  it("keeps a touch tap as a dot and clamps captured points to page boundaries", () => {
    const { surface, onChange, at } = setup();
    fireEvent.pointerDown(surface, at(0.2, 0.3, { pointerType: "touch" }));
    fireEvent.pointerUp(surface, at(0.2, 0.3, { pointerType: "touch" }));
    expect(onChange.mock.calls[0][0].add![0].points).toHaveLength(1);
    fireEvent.pointerDown(surface, at(0.2, 0.3));
    fireEvent.pointerMove(surface, at(1.2, -0.1));
    fireEvent.pointerUp(surface, at(1.2, -0.1));
    expect(onChange.mock.calls[1][0].add![0].points.at(-1)).toEqual({ x: 1, y: 0 });
  });
  it.each(["pointerCancel", "lostPointerCapture"] as const)("discards an interrupted gesture on %s", type => {
    const { surface, onChange, at } = setup();
    fireEvent.pointerDown(surface, at(0.2, 0.3));
    fireEvent.pointerMove(surface, at(0.4, 0.3));
    fireEvent[type](surface, { pointerId: 1 });
    fireEvent.pointerUp(surface, at(0.6, 0.3));
    expect(onChange).not.toHaveBeenCalled();
  });
  it("ignores a second pointer and its cancellation while a pen stroke is active", () => {
    const { surface, onChange, at } = setup();
    fireEvent.pointerDown(surface, at(0.2, 0.3, { pointerType: "pen" }));
    fireEvent.pointerDown(surface, at(0.9, 0.9, { pointerId: 2, pointerType: "touch" }));
    fireEvent.pointerMove(surface, at(0.95, 0.9, { pointerId: 2 }));
    fireEvent.pointerCancel(surface, { pointerId: 2 });
    fireEvent.pointerUp(surface, at(0.4, 0.3, { pointerType: "pen" }));
    expect(onChange.mock.calls[0][0].add![0].points).toEqual([{ x: 0.2, y: expect.closeTo(0.3, 8) }, { x: 0.4, y: expect.closeTo(0.3, 8) }]);
  });
  it("erases crossed strokes as one operation without adding eraser paths", () => {
    const { surface, onChange, at } = setup("eraser");
    fireEvent.pointerDown(surface, at(0.3, 0.1));
    fireEvent.pointerMove(surface, at(0.3, 0.4));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.pointerUp(surface, at(0.3, 0.4));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ remove: ["saved"] });
  });
  it("supports the inverted stylus eraser without changing the selected pen tool", () => {
    const { surface, onChange, at } = setup("pen");
    fireEvent.pointerDown(surface, at(0.3, 0.2, { button: 5, pointerType: "pen" }));
    fireEvent.pointerUp(surface, at(0.3, 0.2, { button: 5, pointerType: "pen" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ remove: ["saved"] });
  });
  it.each(["select", "hand"] as const)("does not consume input in %s mode", tool => {
    const { surface, onChange, at } = setup(tool);
    fireEvent.pointerDown(surface, at(0.2, 0.3));
    fireEvent.pointerUp(surface, at(0.4, 0.3));
    expect(onChange).not.toHaveBeenCalled();
    expect(surface).not.toHaveAttribute("data-active");
  });
  it("serializes taps and multi-point paths without losing page-relative coordinates", () => {
    expect(inkPath([])).toBe("");
    expect(inkPath([{ x: 0.1, y: 0.2 }])).toBe("M0.100000,0.200000 l0.000001,0.000001");
    expect(inkPath([{ x: 0.1, y: 0.2 }, { x: 0.9, y: 0.8 }])).toBe("M0.100000,0.200000 L0.900000,0.800000");
  });
});

describe("PDF text annotations", () => {
  it("creates a text annotation on click and commits on Enter", () => {
    const { surface, onChange, at } = setup("text", {});
    fireEvent.pointerDown(surface, at(0.2, 0.3));
    const textarea = surface.querySelector("textarea")!;
    expect(textarea).toBeTruthy();
    fireEvent.change(textarea, { target: { value: "Margin note" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange.mock.calls[0][0].addTexts?.[0]).toMatchObject({
      page: 3,
      x: expect.closeTo(0.2, 5),
      y: expect.closeTo(0.3, 5),
      text: "Margin note",
      color: "#2563eb",
      fontSize: 14 / 612,
    });
    expect(surface.querySelector("textarea")).toBeNull();
  });
  it("cancels new text annotation on Escape without committing", () => {
    const { surface, onChange, at } = setup("text", {});
    fireEvent.pointerDown(surface, at(0.2, 0.3));
    const textarea = surface.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "Draft" } });
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(onChange).not.toHaveBeenCalled();
    expect(surface.querySelector("textarea")).toBeNull();
  });
  it("edits and deletes an existing text annotation", () => {
    const { surface, onChange, at } = setup("text");
    const noteEl = surface.querySelector<HTMLDivElement>(`[data-text-note="${savedNote.id}"]`)!;
    noteEl.setPointerCapture = vi.fn();
    noteEl.hasPointerCapture = () => true;
    noteEl.releasePointerCapture = vi.fn();
    fireEvent.pointerDown(noteEl, at(0.25, 0.35));
    fireEvent.pointerUp(noteEl, at(0.25, 0.35));
    const textarea = surface.querySelector("textarea")!;
    expect(textarea.value).toBe("Existing note");
    fireEvent.change(textarea, { target: { value: "Revised note" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith({ updateTexts: [{ ...savedNote, text: "Revised note" }] });
  });
  it("drags an existing text annotation to a new position", () => {
    const { surface, onChange, at } = setup("text");
    const noteEl = surface.querySelector<HTMLDivElement>(`[data-text-note="${savedNote.id}"]`)!;
    noteEl.setPointerCapture = vi.fn();
    noteEl.hasPointerCapture = () => true;
    noteEl.releasePointerCapture = vi.fn();
    fireEvent.pointerDown(noteEl, at(0.25, 0.35));
    fireEvent.pointerMove(noteEl, at(0.45, 0.55));
    fireEvent.pointerUp(noteEl, at(0.45, 0.55));
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange.mock.calls[0][0].updateTexts?.[0]).toMatchObject({
      id: savedNote.id,
      x: expect.closeTo(0.45, 5),
      y: expect.closeTo(0.55, 5),
    });
  });
  it("deletes an existing text annotation when cleared to empty or delete button clicked", () => {
    const { surface, onChange, at } = setup("text");
    const noteEl = surface.querySelector<HTMLDivElement>(`[data-text-note="${savedNote.id}"]`)!;
    noteEl.setPointerCapture = vi.fn();
    noteEl.hasPointerCapture = () => true;
    noteEl.releasePointerCapture = vi.fn();
    fireEvent.pointerDown(noteEl, at(0.25, 0.35));
    fireEvent.pointerUp(noteEl, at(0.25, 0.35));
    const deleteBtn = surface.querySelector<HTMLButtonElement>(".document-pdf-text-editor__delete")!;
    fireEvent.click(deleteBtn);
    expect(onChange).toHaveBeenCalledWith({ removeTexts: [savedNote.id] });
  });
});
