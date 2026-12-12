import { compareSourceSpelling, normalizeSourceSpelling, sourceSpellingPattern, spellingMeaningClue } from "./reader-spelling";

export type SourceCloze = { status: "ready"; before: string; selected: string; after: string }
  | { status: "missing" | "ambiguous" | "unmatched" | "no-context" };

export function createSourceCloze(selection: string, context?: string): SourceCloze {
  if (!normalizeSourceSpelling(selection) || !context?.trim()) return { status: "missing" };
  // Lookahead also detects overlapping occurrences; never choose one implicitly.
  const pattern = new RegExp(`(?=(${sourceSpellingPattern(selection)}))`, "giu");
  let found: { index: number; selected: string } | undefined;
  for (const match of context.matchAll(pattern)) {
    if (found) return { status: "ambiguous" };
    found = { index: match.index, selected: match[1] };
  }
  if (!found || compareSourceSpelling(found.selected, selection) !== "match") return { status: "unmatched" };
  const before = context.slice(0, found.index);
  const after = context.slice(found.index + found.selected.length);
  if (spellingMeaningClue(before, selection) !== before || spellingMeaningClue(after, selection) !== after) return { status: "ambiguous" };
  if (!/[\p{L}\p{N}]/u.test(before + after)) return { status: "no-context" };
  return { status: "ready", before, selected: found.selected, after };
}
