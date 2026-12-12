/* eslint-disable no-control-regex -- Intentional C0/DEL guards for CSV text and download names. */
import { csvFormatRows } from "d3-dsv";
import { tx } from "@/lib/i18n";
import type { FileRecord } from "@/types/files";
import type { ReaderMark } from "./reader-marks";
import { readerVocabularyContext } from "./reader-vocabulary";

export type VocabularyExportSource = Pick<FileRecord, "id" | "workspace_id" | "original_name" | "sha256">;
export type VocabularyExportFormat = "csv" | "json";

export function vocabularyCsvCell(value: string) {
  const normalized = value.normalize("NFKC");
  const risky = /^[\s\u0000-\u001f\u007f]*[=+@-]/u.test(normalized)
    || /^[\s\u0000-\u001f\u007f]*[\u0000-\u001f\u007f]/u.test(normalized);
  return risky ? `'${value}` : value;
}

export function buildVocabularyExport(source: VocabularyExportSource, marks: ReaderMark[], format: VocabularyExportFormat, date = new Date()) {
  const notes = marks.filter(mark => readerVocabularyContext(mark) && mark.note?.trim()).map(mark => {
    const context = readerVocabularyContext(mark)!;
    return {
      id: mark.id, kind: "note" as const, page: mark.page, text: mark.text, note: mark.note!,
      rects: mark.rects.map(({ x, y, width, height }) => ({ x, y, width, height })),
      vocabulary: {
        version: 1 as const, context: context.context,
        ...(context.source_title !== undefined ? { source_title: context.source_title } : {}),
        ...(context.document_revision_id !== undefined ? { document_revision_id: context.document_revision_id } : {}),
        ...(context.chunk_id !== undefined ? { chunk_id: context.chunk_id } : {}),
      },
    };
  });
  const stem = Array.from(source.original_name.replace(/\.[^.]+$/u, "").replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/gu, "_").trim().replace(/[. ]+$/u, "")).slice(0, 80).join("") || "notes";
  const filename = `learngraph-vocabulary-${stem}.${format}`;
  if (format === "json") return {
    filename, mime: "application/json;charset=utf-8", count: notes.length,
    content: JSON.stringify({
      schema: "learngraph.vocabulary-export", version: 1, exported_at: date.toISOString(),
      source: { file_id: source.id, workspace_id: source.workspace_id, title: source.original_name, sha256: source.sha256 }, notes,
    }, null, 2) + "\n",
  };
  const headings = [
    tx("词句", "Text"), tx("个人释义", "Personal meaning"), tx("原文语境", "Source context"),
    tx("来源文件", "Source file"), tx("页码", "Page"), tx("文件 ID", "File ID"),
    tx("工作空间 ID", "Workspace ID"), tx("文件 SHA-256", "File SHA-256"),
    tx("记录时的来源标题", "Recorded source title"), tx("文稿版本 ID", "Document revision ID"), tx("内容块 ID", "Chunk ID"),
  ];
  const rows = notes.map(mark => [mark.text, mark.note, mark.vocabulary.context, source.original_name,
    String(mark.page), source.id, source.workspace_id, source.sha256, mark.vocabulary.source_title ?? "",
    mark.vocabulary.document_revision_id ?? "", mark.vocabulary.chunk_id ?? "",
  ].map(vocabularyCsvCell));
  return { filename, mime: "text/csv;charset=utf-8", count: notes.length, content: "\uFEFF" + csvFormatRows([headings, ...rows]) + "\n" };
}
