import { diffArrays } from "diff";

export const DICTATION_COMPARISON_MAX_LENGTH = 4000;
export interface DictationComparisonPart { text: string; different: boolean }
export type DictationComparison = { status: "ready"; draft: DictationComparisonPart[]; reference: DictationComparisonPart[]; identical: boolean }
  | { status: "empty" | "too-long" | "unavailable" };

export function compareDictationText(draft: string, reference: string): DictationComparison {
  if (!draft.trim() || !reference.trim()) return { status: "empty" };
  if (draft.length > DICTATION_COMPARISON_MAX_LENGTH || reference.length > DICTATION_COMPARISON_MAX_LENGTH) return { status: "too-long" };
  if (draft === reference) return { status: "ready", draft: [{ text: draft, different: false }], reference: [{ text: reference, different: false }], identical: true };
  try {
    if (typeof Intl.Segmenter !== "function") return { status: "unavailable" };
    const segmenter = new Intl.Segmenter("en", { granularity: "word" });
    const tokens = (text: string) => Array.from(segmenter.segment(text), item => item.segment);
    const changes = diffArrays(tokens(draft), tokens(reference), { maxEditLength: 256, timeout: 25 });
    if (!changes) return { status: "unavailable" };
    const draftParts = changes.filter(change => !change.added).map(change => ({ text: change.value.join(""), different: Boolean(change.removed) }));
    const referenceParts = changes.filter(change => !change.removed).map(change => ({ text: change.value.join(""), different: Boolean(change.added) }));
    // Never display a diff that normalizes, loses or substitutes source text.
    if (draftParts.map(part => part.text).join("") !== draft || referenceParts.map(part => part.text).join("") !== reference) return { status: "unavailable" };
    return { status: "ready", draft: draftParts, reference: referenceParts, identical: false };
  } catch { return { status: "unavailable" }; }
}
