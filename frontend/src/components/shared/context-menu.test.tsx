import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenuProvider, useContextMenu } from "./context-menu";
import type { ContextTarget } from "./context-actions";

function Objects({ action, primary }: { action: (kind: string) => void; primary: () => void }) {
  const menu = useContextMenu();
  const target = (kind: "file" | "project"): ContextTarget => ({ kind, id: kind, title: kind, actions: () => [
    { id: "open", label: `Open ${kind}`, run: () => action(kind) },
    { id: "move", label: "Move to", children: [{ id: "folder", label: "Folder", run: () => action("move") }] },
    { id: "delete", label: "Delete", destructive: true, run: () => action("delete") },
  ] });
  return <div {...menu.bind(target("project"))}>
    <button>Project</button>
    <article {...menu.bind(target("file"))}>
      <button onClick={primary}>File</button>
      <button {...menu.trigger(target("file"))}>More</button>
      <input aria-label="editable" />
      <p data-native-context-menu>Ordinary text</p>
    </article>
  </div>;
}
function fixture() {
  const action = vi.fn();
  const primary = vi.fn();
  render(<ContextMenuProvider><Objects action={action} primary={primary} /></ContextMenuProvider>);
  return { action, primary, file: screen.getByRole("button", { name: "File" }) };
}
function touch(node: Element, type: string, options?: { x?: number; id?: number; primary?: boolean }) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: options?.x ?? 40, clientY: 45 });
  Object.defineProperties(event, { pointerType: { value: "touch" }, isPrimary: { value: options?.primary ?? true }, pointerId: { value: options?.id ?? 1 } });
  fireEvent(node, event);
}

afterEach(() => vi.useRealTimers());

describe("object context menu", () => {
  it("uses the same actions for context click, the more button and keyboard; the child wins", () => {
    const { file, action } = fixture();
    expect(fireEvent.contextMenu(file, { clientX: 120, clientY: 140 })).toBe(false);
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.queryByRole("menuitem", { name: "Open project" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open file" }));
    expect(action).toHaveBeenCalledWith("file");
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("menuitem", { name: "Open file" })).toBeVisible();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.keyDown(file, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menuitem", { name: "Open file" })).toBeVisible();
    fireEvent.contextMenu(screen.getByRole("button", { name: "Project" }));
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.getByRole("menuitem", { name: "Open project" })).toBeVisible();
  });

  it("keeps native context menus for inputs, ordinary text, and active selections", () => {
    const { file } = fixture();
    expect(fireEvent.contextMenu(screen.getByRole("textbox"))).toBe(true);
    expect(fireEvent.contextMenu(screen.getByText("Ordinary text"))).toBe(true);
    const selection = document.getSelection()!;
    selection.selectAllChildren(file);
    try { expect(fireEvent.contextMenu(file)).toBe(true); } finally { selection.removeAllRanges(); }
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("opens the same anchored popover on long press without activating the file", () => {
    vi.useFakeTimers();
    const { file, primary } = fixture();
    touch(file, "pointerdown");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(500));
    expect(screen.getByRole("menu")).toHaveClass("object-menu-popover");
    expect(document.querySelector(".object-menu-anchor")).toHaveStyle({ left: "40px", top: "45px" });
    touch(file, "pointerup");
    act(() => file.focus());
    fireEvent.click(file, { detail: 1 });
    expect(primary).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeVisible();
    act(() => window.dispatchEvent(new PopStateEvent("popstate")));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.click(file, { detail: 1 });
    expect(primary).toHaveBeenCalledTimes(1);
  });

  it("uses a non-modal popover on narrow screens and keeps the submenu in place", () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));
    try {
      const { action } = fixture();
      const more = screen.getByRole("button", { name: "More" });
      fireEvent.click(more);
      const menu = screen.getByRole("menu");
      expect(menu).toHaveClass("object-menu-popover");
      expect(menu).not.toHaveAttribute("aria-modal", "true");
      expect(document.body).not.toHaveAttribute("data-scroll-locked");
      expect(screen.getAllByRole("separator")).toHaveLength(1);
      expect(screen.getByRole("separator").nextElementSibling).toBe(screen.getByRole("menuitem", { name: "Delete" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /Move to/ }));
      expect(screen.getByRole("menu")).toBe(menu);
      fireEvent.click(screen.getByRole("menuitem", { name: /返回/ }));
      fireEvent.click(screen.getByRole("menuitem", { name: /Move to/ }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Folder" }));
      expect(action).toHaveBeenCalledOnce();
      expect(action).toHaveBeenCalledWith("move");
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps the menu open during internal scrolling and closes when the view scrolls", () => {
    const { file } = fixture();
    const more = screen.getByRole("button", { name: "More" });
    fireEvent.click(more);
    fireEvent.scroll(screen.getByRole("menu"));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.scroll(file.parentElement!);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.click(more);
    fireEvent.click(more);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it.each(["move", "scroll", "cancel", "multitouch", "drag", "tap"])("cancels long press on %s", (kind) => {
    vi.useFakeTimers();
    const { file } = fixture();
    touch(file, "pointerdown");
    if (kind === "move") touch(file, "pointermove", { x: 60 });
    if (kind === "scroll") fireEvent.scroll(file);
    if (kind === "cancel") touch(file, "pointercancel");
    if (kind === "multitouch") touch(file, "pointerdown", { id: 2, primary: false });
    if (kind === "drag") fireEvent.dragStart(file);
    if (kind === "tap") touch(file, "pointerup");
    act(() => vi.advanceTimersByTime(600));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
