import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useWorkbenchLayoutMotion } from "./use-workbench-layout-motion";

it("interpolates existing nodes after a local edit and cancels on drag", () => {
  let tick: FrameRequestCallback | undefined;
  const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { tick = callback; return 1; });
  const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => { tick = undefined; });
  const clock = vi.spyOn(performance, "now").mockReturnValue(100);
  const boxes = (x: number) => new Map([["node", { x, y: 0, width: 120, height: 40, row: 0, column: 0 }]]);
  try {
    const { result, rerender } = renderHook(({ target, revision, enabled }) => useWorkbenchLayoutMotion(target, "graph", revision, enabled), {
      initialProps: { target: boxes(0), revision: "before", enabled: true },
    });
    const target = boxes(120);
    rerender({ target, revision: "after", enabled: true });
    expect(result.current.get("node")?.x).toBe(0);
    act(() => tick?.(190));
    expect(result.current.get("node")?.x).toBeGreaterThan(0);
    expect(result.current.get("node")?.x).toBeLessThan(120);
    rerender({ target, revision: "after", enabled: false });
    expect(result.current).toBe(target);
    expect(tick).toBeUndefined();
  } finally {
    request.mockRestore();
    cancel.mockRestore();
    clock.mockRestore();
  }
});
