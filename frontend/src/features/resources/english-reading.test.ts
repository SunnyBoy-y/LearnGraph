import { describe, expect, it } from "vitest";
import { applyLocale } from "@/lib/i18n";
import { englishReadingQuestion, isEnglishReadingSelection } from "./english-reading";

describe("English reading questions", () => {
  it.each(["bank", "take into account", "I", "The bank approved the loan."])("offers explicit study actions for %s", value => {
    expect(isEnglishReadingSelection(value)).toBe(true);
  });
  it.each(["", "12345", "数学学习与英语 ABC 的比较", "学习", "word ".repeat(501)])("does not intrude on non-English or excessive selections: %.30s", value => {
    expect(isEnglishReadingSelection(value)).toBe(false);
    expect(englishReadingQuestion("meaning", value)).toBeNull();
  });
  it("keeps the selected target distinct from its source context and focuses meaning on this usage", () => {
    const question = englishReadingQuestion("meaning", "bank", "The bank approved the loan.")!;
    expect(question).toContain('"bank"');
    expect(question).toContain('"The bank approved the loan."');
    expect(question).toContain("本句最贴切的含义");
    expect(question).toContain("不要堆砌无关的词典义项");
    expect(question).toContain("发送后仍需原文校验");
  });
  it("matches PDF whitespace but does not invent context for mismatched or ambiguous excerpts", () => {
    expect(englishReadingQuestion("meaning", "take into account", "We take\ninto account the evidence.")).toContain("We take into account the evidence.");
    expect(englishReadingQuestion("meaning", "bank", "There is no matching term.")).not.toContain("邻近语境");
    expect(englishReadingQuestion("meaning", "bank", "The bank is by the river bank.")).not.toContain("邻近语境");
    expect(englishReadingQuestion("meaning", "bank")).toContain("上下文不足");
  });
  it("bounds supplementary context around the actual target, including targets near the end", () => {
    const question = englishReadingQuestion("sentence", "This sentence matters.", `${"Before ".repeat(2000)}This sentence matters. More context.`)!;
    expect(question.length).toBeLessThan(2300);
    expect(question).toContain("This sentence matters. More context.");
    expect(question).toContain("不能唯一定位时先问清楚");
  });
  it("uses the interface language without changing the selected text", () => {
    applyLocale("en-US");
    expect(englishReadingQuestion("meaning", "bank", "The bank approved the loan.")).toContain("most appropriate meaning here first");
    expect(englishReadingQuestion("sentence", "The bank approved the loan.")).toContain("subject, verb, object or complement");
  });
});
