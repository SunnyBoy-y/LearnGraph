import { englishReadingExcerpt, isEnglishReadingSelection } from "./english-reading";
import { createSelectionMark, type ReaderMark, type ReaderVocabularyContext } from "./reader-marks";

export function readerVocabularyContext(mark: ReaderMark): ReaderVocabularyContext | undefined {
  const value: unknown = mark.vocabulary;
  if (mark.kind !== "note" || !value || typeof value !== "object") return;
  const data = value as Record<string, unknown>;
  if (data.version !== 1 || typeof data.context !== "string" || data.context.length > 4000) return;
  if ([data.source_title, data.document_revision_id, data.chunk_id].some(item => item !== undefined && typeof item !== "string")) return;
  return value as ReaderVocabularyContext;
}

export function createReaderVocabularyMark(
  text: string,
  locator: Record<string, unknown>,
  source?: { content?: string; title?: string; documentRevisionId?: string; chunkId?: string | null },
) {
  if (!isEnglishReadingSelection(text)) return;
  const mark = createSelectionMark("note", text, locator);
  if (!mark) return;
  const excerpt = englishReadingExcerpt(text, source?.content);
  return {
    ...mark,
    vocabulary: {
      version: 1 as const,
      context: excerpt ?? "",
      ...(source?.title ? { source_title: source.title } : {}),
      ...(source?.documentRevisionId ? { document_revision_id: source.documentRevisionId } : {}),
      ...(excerpt && source?.chunkId ? { chunk_id: source.chunkId } : {}),
    },
  };
}
