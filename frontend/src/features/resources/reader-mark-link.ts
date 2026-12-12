import type { PdfPageRect } from "@/components/resources/document-previewers";
import type { DocumentRevision, FileRecord } from "@/types/files";
import type { ReaderMark } from "./reader-marks";
import { readerVocabularyContext } from "./reader-vocabulary";

type MarkLinkResult = { status: "ready"; mark: ReaderMark; rect: PdfPageRect | undefined }
  | { status: "missing" | "ambiguous" | "out-of-range" | "unverified" };

export function resolveReaderMarkLink(file: FileRecord, marks: ReaderMark[], id: string, pageCount: number, revisions: DocumentRevision[]): MarkLinkResult {
  const matches = marks.filter(mark => mark.id === id && readerVocabularyContext(mark));
  if (!matches.length) return { status: "missing" };
  if (matches.length !== 1) return { status: "ambiguous" };
  const mark = matches[0];
  if (!Number.isSafeInteger(pageCount) || pageCount < 1 || !Number.isSafeInteger(mark.page) || mark.page < 1 || mark.page > pageCount) return { status: "out-of-range" };
  const revisionId = readerVocabularyContext(mark)?.document_revision_id;
  const revision = revisions.find(item => item.id === revisionId && item.workspace_id === file.workspace_id && item.file_id === file.id && item.status === "succeeded");
  if (!revision || !file.sha256 || revision.source_sha256 !== file.sha256) return { status: "unverified" };
  const rect = mark.rects.find(rect => [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height > 0 && rect.x + rect.width <= 1.000001 && rect.y + rect.height <= 1.000001);
  return { status: "ready", mark, rect };
}
