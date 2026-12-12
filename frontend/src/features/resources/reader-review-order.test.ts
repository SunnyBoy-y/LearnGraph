import { describe, expect, it, vi } from "vitest";
import { shuffleRemainingReviewKeys } from "./reader-review-order";

describe("temporary review order", () => {
  it("shuffles only the suffix without mutating frozen source keys", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const keys = Object.freeze(["previous", "current", "one", "two", "three"]);
    expect(shuffleRemainingReviewKeys(keys, 1)).toEqual(["previous", "current", "two", "three", "one"]);
    expect(keys).toEqual(["previous", "current", "one", "two", "three"]);
  });

  it.each([[], ["only"], ["current", "next"]])("leaves short queues unchanged: %j", (...values) => {
    const random = vi.spyOn(Math, "random");
    const result = shuffleRemainingReviewKeys(values, 0);
    expect(result).toEqual(values);
    expect(random).not.toHaveBeenCalled();
  });

  it("preserves every snapshot key and permits a valid unchanged permutation", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999999);
    const keys = ["current", "duplicate-id:first", "duplicate-id:second", "same-snapshot:0", "same-snapshot:1"];
    expect(shuffleRemainingReviewKeys(keys, 0)).toEqual(keys);
  });

  it("keeps the prefix and key multiset across repeated reordering", () => {
    const keys = Array.from({ length: 1500 }, (_, index) => String(index));
    for (const random of [0, 0.2, 0.5, 0.999999]) {
      vi.spyOn(Math, "random").mockReturnValue(random);
      const shuffled = shuffleRemainingReviewKeys(keys, 600);
      expect(shuffled.slice(0, 601)).toEqual(keys.slice(0, 601));
      expect([...shuffled].sort()).toEqual([...keys].sort());
    }
  });
});
