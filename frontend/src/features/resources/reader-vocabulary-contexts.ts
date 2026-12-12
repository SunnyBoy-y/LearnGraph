import type { LocalVocabularyEntry } from "./local-vocabulary";
import { normalizeSourceSpelling } from "./reader-spelling";

export function vocabularyContextKey(text: string, includeCaseVariants = false) {
  const key = normalizeSourceSpelling(text);
  return includeCaseVariants ? key.toLocaleLowerCase("en-US") : key;
}

export function matchingVocabularyContexts(entries: LocalVocabularyEntry[], text: string, includeCaseVariants = false) {
  const key = vocabularyContextKey(text, includeCaseVariants);
  return key ? entries.filter(entry => vocabularyContextKey(entry.mark.text, includeCaseVariants) === key) : [];
}

export function indexVocabularyContexts(entries: LocalVocabularyEntry[]) {
  const groups = new Map<string, LocalVocabularyEntry[]>();
  for (const entry of entries) {
    const key = vocabularyContextKey(entry.mark.text, true);
    if (!key) continue;
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  return groups;
}
