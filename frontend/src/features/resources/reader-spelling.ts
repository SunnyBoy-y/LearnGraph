export type SourceSpellingComparison = "empty" | "match" | "case" | "different";

export function normalizeSourceSpelling(value: string) {
  return value.normalize("NFKC").replace(/[\u2018\u2019]/g, "'").replace(/[\u2010\u2011]/g, "-").replace(/\s+/gu, " ").trim();
}

export function compareSourceSpelling(draft: string, source: string): SourceSpellingComparison {
  const answer = normalizeSourceSpelling(draft);
  const target = normalizeSourceSpelling(source);
  if (!answer || !target) return "empty";
  if (answer === target) return "match";
  if (answer.toLocaleLowerCase("en-US") === target.toLocaleLowerCase("en-US")) return "case";
  return "different";
}

export function sourceSpellingPattern(source: string) {
  return normalizeSourceSpelling(source).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/'/g, "['\u2018\u2019]").replace(/-/g, "[-\u2010\u2011]").replace(/\s+/gu, "\\s+");
}

export function spellingMeaningClue(meaning: string, source: string) {
  const target = normalizeSourceSpelling(source);
  if (!target) return meaning;
  const pattern = sourceSpellingPattern(target);
  const masked = meaning.replace(new RegExp(pattern, "giu"), "____");
  // Compatibility glyphs and combining sequences can change string offsets.
  // Hide the whole clue rather than leave a normalized answer visible.
  return normalizeSourceSpelling(masked).toLocaleLowerCase("en-US").includes(target.toLocaleLowerCase("en-US")) ? "____" : masked;
}
