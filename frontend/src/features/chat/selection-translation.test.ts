import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSelectionTranslations,
  computeTranslationPopoverPosition,
  decorateSelectionTranslationMarks,
  listSelectionTranslations,
  removeSelectionTranslation,
  runSelectionTranslationRequest,
  upsertSelectionTranslation,
  type RectBox,
} from "./selection-translation";

function rectsOverlap(a: RectBox, b: RectBox): boolean {
  return (
    a.left < b.right &&
    a.right > b.left &&
    a.top < b.bottom &&
    a.bottom > b.top
  );
}

describe("selection-translation", () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearSelectionTranslations();
  });

  it("persists, lists, and removes translation records per session", () => {
    const record = upsertSelectionTranslation({
      id: "tr-1",
      sessionId: "sess-1",
      sourceMessageId: "msg-1",
      selectedText: "bottleneck",
      prefix: "biggest ",
      suffix: ": if you",
      translatedText: "瓶颈",
      status: "ready",
      createdAt: "2026-12-03T08:00:00Z",
    });

    expect(listSelectionTranslations("sess-1")).toEqual([record]);
    expect(listSelectionTranslations("sess-2")).toEqual([]);

    removeSelectionTranslation("sess-1", "tr-1");
    expect(listSelectionTranslations("sess-1")).toEqual([]);
  });

  it("keeps an active request loading and only offers retries after a failure or reload", async () => {
    const record = {
      id: "tr-pending",
      sessionId: "sess-1",
      sourceMessageId: "msg-1",
      selectedText: "bottleneck",
      prefix: "",
      suffix: "",
      translatedText: "",
      status: "loading" as const,
      createdAt: "2026-12-03T08:00:00Z",
    };
    upsertSelectionTranslation(record);
    expect(listSelectionTranslations("sess-1")[0]).toMatchObject({ status: "error" });

    let reject!: (reason: Error) => void;
    const pending = runSelectionTranslationRequest(record, () => new Promise((_, onReject) => {
      reject = onReject;
    }));
    const retry = vi.fn(async () => "瓶颈");
    await runSelectionTranslationRequest(record, retry);
    expect(retry).not.toHaveBeenCalled();
    expect(listSelectionTranslations("sess-1")[0]).toMatchObject({ status: "loading" });
    reject(new Error("服务暂时不可用"));
    await pending;
    expect(listSelectionTranslations("sess-1")[0]).toMatchObject({ status: "error", error: "服务暂时不可用" });

    await runSelectionTranslationRequest(record, retry);
    expect(listSelectionTranslations("sess-1")[0]).toMatchObject({ status: "ready", translatedText: "瓶颈" });
  });

  it("decorates single words and multi-element sentences with underline marks", () => {
    const root = document.createElement("div");
    root.innerHTML =
      "<p>vocabulary is the biggest <strong>bottleneck</strong>: if you don't recognize it.</p>";

    const onOpen = vi.fn();
    const dispose = decorateSelectionTranslationMarks(
      root,
      [
        {
          id: "tr-sentence",
          selectedText: "the biggest bottleneck",
          prefix: "vocabulary is ",
          suffix: ": if you",
        },
      ],
      onOpen,
    );

    const marks = root.querySelectorAll<HTMLButtonElement>(
      "[data-selection-translate-id='tr-sentence']",
    );
    expect(marks.length).toBeGreaterThanOrEqual(2);
    expect(
      Array.from(marks)
        .map((el) => el.textContent)
        .join(""),
    ).toBe("the biggest bottleneck");

    marks[0]!.click();
    expect(onOpen).toHaveBeenCalledWith("tr-sentence", marks[0]);

    dispose();
  });

  it("positions popover adjacent to anchor without overlapping anchor or overflowing bounds", () => {
    const bounds: RectBox = {
      left: 200,
      top: 60,
      right: 1000,
      bottom: 700,
      width: 800,
      height: 640,
    };
    const popSize = { width: 260, height: 100 };

    // Normal middle position -> below anchor
    const midAnchor: RectBox = {
      left: 400,
      top: 200,
      right: 480,
      bottom: 220,
      width: 80,
      height: 20,
    };
    const midPos = computeTranslationPopoverPosition(midAnchor, popSize, bounds);
    expect(midPos.visible).toBe(true);
    expect(midPos.placement).toBe("bottom");
    const midPopRect: RectBox = {
      left: midPos.left,
      top: midPos.top,
      right: midPos.left + popSize.width,
      bottom: midPos.top + popSize.height,
      width: popSize.width,
      height: popSize.height,
    };
    expect(rectsOverlap(midAnchor, midPopRect)).toBe(false);
    expect(midPopRect.left).toBeGreaterThanOrEqual(bounds.left);
    expect(midPopRect.right).toBeLessThanOrEqual(bounds.right);
    expect(midPopRect.bottom).toBeLessThanOrEqual(bounds.bottom);

    // Near bottom right -> flips above and clamps left inside bounds
    const bottomRightAnchor: RectBox = {
      left: 920,
      top: 640,
      right: 980,
      bottom: 660,
      width: 60,
      height: 20,
    };
    const brPos = computeTranslationPopoverPosition(
      bottomRightAnchor,
      popSize,
      bounds,
    );
    expect(brPos.visible).toBe(true);
    expect(brPos.placement).toBe("top");
    const brPopRect: RectBox = {
      left: brPos.left,
      top: brPos.top,
      right: brPos.left + popSize.width,
      bottom: brPos.top + popSize.height,
      width: popSize.width,
      height: popSize.height,
    };
    expect(rectsOverlap(bottomRightAnchor, brPopRect)).toBe(false);
    expect(brPopRect.right).toBeLessThanOrEqual(bounds.right - 12);
    expect(brPopRect.top).toBeGreaterThanOrEqual(bounds.top + 12);

    // Scrolled out of bounds -> hidden
    const offscreenAnchor: RectBox = {
      left: 400,
      top: 10,
      right: 480,
      bottom: 30,
      width: 80,
      height: 20,
    };
    const offPos = computeTranslationPopoverPosition(
      offscreenAnchor,
      popSize,
      bounds,
    );
    expect(offPos.visible).toBe(false);
  });
});
