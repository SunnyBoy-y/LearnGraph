import type { DocumentRevision, FileRecord, FileTextChunk } from "@/types/files";

const createdAt = "2026-12-11T00:00:00Z";

// Authored test passages, not imported papers, exams or dictionary content.
export const englishReadingPassages = [
  "The bank approved the loan after reviewing the plan.",
  "Although the path was long, the students kept walking.",
];

export const englishReadingFile: FileRecord = {
  id: "english-reading",
  workspace_id: "preview",
  original_name: "English reading.pdf",
  mime_type: "application/pdf",
  size_bytes: 2000,
  sha256: "english-reading-fixture",
  storage_status: "stored",
  parse_status: "indexed",
  parse_capability: "indexed_qa",
  parser_name: "fixture",
  parser_version: "1",
  created_at: createdAt,
};

export const englishReadingRevision: DocumentRevision = {
  id: "english-reading-revision",
  workspace_id: englishReadingFile.workspace_id,
  file_id: englishReadingFile.id,
  revision_no: 1,
  source_sha256: englishReadingFile.sha256,
  size_bytes: englishReadingFile.size_bytes,
  mime_detected: englishReadingFile.mime_type,
  processor_id: "fixture",
  processor_version: "1",
  config_hash: "fixture",
  status: "succeeded",
  quality_report: {},
  artifact_manifest: {},
  created_by: "fixture-user",
  completed_at: createdAt,
  error_code: null,
  created_at: createdAt,
  updated_at: createdAt,
};

export const englishReadingChunks: FileTextChunk[] = englishReadingPassages.map((content, index) => ({
  id: `english-reading-chunk-${index + 1}`,
  workspace_id: englishReadingFile.workspace_id,
  file_id: englishReadingFile.id,
  document_revision_id: englishReadingRevision.id,
  ordinal: index + 1,
  locator: `page:${index + 1}`,
  locator_json: { page: index + 1 },
  section_path: [],
  token_count: 20,
  content,
  content_hash: "fixture",
  created_at: createdAt,
}));
