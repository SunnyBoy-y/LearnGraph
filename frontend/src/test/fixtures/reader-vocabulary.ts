import type { ReaderMark } from "@/features/resources/reader-marks";
import { englishReadingChunks, englishReadingFile, englishReadingRevision } from "./english-reading";

export const readerVocabularyNotes: ReaderMark[] = [
  {
    id: "vocabulary-bank", page: 1, kind: "note", text: "bank", note: "本句指银行，而非河岸。",
    rects: [{ x: 0.14, y: 0.3, width: 0.07, height: 0.04 }],
    vocabulary: { version: 1, context: englishReadingChunks[0].content, source_title: englishReadingFile.original_name, document_revision_id: englishReadingRevision.id, chunk_id: englishReadingChunks[0].id },
  },
  {
    id: "vocabulary-kept", page: 2, kind: "note", text: "kept walking", note: "继续走下去。",
    rects: [{ x: 0.55, y: 0.3, width: 0.2, height: 0.04 }],
    vocabulary: { version: 1, context: englishReadingChunks[1].content, source_title: englishReadingFile.original_name, document_revision_id: englishReadingRevision.id, chunk_id: englishReadingChunks[1].id },
  },
];
