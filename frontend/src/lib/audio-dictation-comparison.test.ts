import { describe, expect, it, vi } from "vitest";
import { compareDictationText, DICTATION_COMPARISON_MAX_LENGTH } from "./audio-dictation-comparison";

describe("literal draft/transcript comparison", () => {
  it.each([
    ["The library open at nine", "The library opens at nine."],
    ["Bank  \nopens.\r\n", "bank opens!\n"],
    ["Don't stop", "Do not stop"],
    ["cafe\u0301 👩‍💻", "café 👩🏽‍💻"],
    ["听写 bank bank", "听写 bank"],
    ["Literal <img src=x>", "Literal <script>alert(1)</script>"],
  ])("preserves both exact strings, without normalizing or scoring: %s", (draft, reference) => {
    const result = compareDictationText(draft, reference);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("Expected a bounded comparison");
    expect(result.draft.map(part => part.text).join("")).toBe(draft);
    expect(result.reference.map(part => part.text).join("")).toBe(reference);
    expect(result.identical).toBe(false);
    expect(result.draft.some(part => part.different) || result.reference.some(part => part.different)).toBe(true);
    expect(result).not.toHaveProperty("score");
  });

  it("reports exact identity without treating it as correctness", () => {
    const result = compareDictationText(" Same\ntext. ", " Same\ntext. ");
    expect(result).toEqual({ status: "ready", draft: [{ text: " Same\ntext. ", different: false }], reference: [{ text: " Same\ntext. ", different: false }], identical: true });
  });

  it("refuses blank or over-limit inputs without truncating them", () => {
    expect(compareDictationText(" ", "Source").status).toBe("empty");
    expect(compareDictationText("Draft", "\n").status).toBe("empty");
    const long = "x".repeat(DICTATION_COMPARISON_MAX_LENGTH + 1);
    expect(compareDictationText(long, "Source")).toEqual({ status: "too-long" });
    expect(compareDictationText("Draft", long)).toEqual({ status: "too-long" });
    expect(long).toHaveLength(DICTATION_COMPARISON_MAX_LENGTH + 1);
  });

  it("does not manufacture partial results when the edit budget is exceeded", () => {
    const draft = Array.from({ length: 300 }, (_, index) => `left${index}`).join(" ");
    const reference = Array.from({ length: 300 }, (_, index) => `right${index}`).join(" ");
    expect(compareDictationText(draft, reference)).toEqual({ status: "unavailable" });
  });

  it("degrades without a segmenter rather than using approximate normalization", () => {
    const segmenter = vi.spyOn(Intl, "Segmenter").mockImplementation(() => { throw new Error("Unavailable fixture"); });
    try { expect(compareDictationText("Draft", "Reference")).toEqual({ status: "unavailable" }); }
    finally { segmenter.mockRestore(); }
  });
});
