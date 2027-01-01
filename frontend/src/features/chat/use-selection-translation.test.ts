import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { deferred } from "@/test/async";
import { clearSelectionTranslations, listSelectionTranslations } from "./selection-translation";
import { useSelectionTranslation } from "./use-selection-translation";

afterEach(() => {
  clearSelectionTranslations();
  vi.unstubAllGlobals();
});

it("uses the latest translator and never revives a removed mark or popup in a new session", async () => {
  vi.stubGlobal("CSS", { ...CSS, escape: (id: string) => id });
  const late = deferred<string>();
  const original = vi.fn(async () => "old");
  const updated = vi.fn(() => late.promise);
  const dismiss = vi.fn();
  const { result, rerender, unmount } = renderHook(({ id, translate }) => useSelectionTranslation(id, dismiss, translate), {
    initialProps: { id: "source", translate: original },
  });
  const start = result.current.handleTranslateSelection;
  rerender({ id: "source", translate: updated });
  act(() => start({ source_message_id: "m", selected_text: "word", prefix: "a ", suffix: "!",
    contentMatched: true, left: 10, top: 20, occurrenceIndex: 0 }));
  await waitFor(() => expect(result.current.popover?.record.status).toBe("loading"));
  expect(dismiss).toHaveBeenCalledWith(null);
  expect(original).not.toHaveBeenCalled();
  expect(updated).toHaveBeenCalledTimes(1);
  act(() => result.current.popover!.clear());
  rerender({ id: "next", translate: updated });
  await act(async () => { late.resolve("late"); await late.promise; });
  expect(result.current.popover).toBeNull();
  expect(listSelectionTranslations("source")).toEqual([]);
  expect(listSelectionTranslations("next")).toEqual([]);
  unmount();
});
