import { apiClient, type ApiRequestOptions } from "./client";
import type { PaperDocument, PaperImportResponse, PaperReadRequest, PaperReadResponse, PaperSaveRequest, PaperSearchRequest, PaperSearchResponse } from "@/types/papers";
import type { SourceRecord } from "@/types/workflow";

export function searchPapers(request: PaperSearchRequest): Promise<PaperSearchResponse> {
  return apiClient.post("/papers/search", request);
}

export function readPaper(request: PaperReadRequest): Promise<PaperReadResponse> {
  return apiClient.post("/papers/read", request);
}

export function savePaper(request: PaperSaveRequest): Promise<SourceRecord> {
  return apiClient.post("/papers/save", request);
}

export function listPaperLibrary(): Promise<SourceRecord[]> {
  return apiClient.get("/papers/library");
}

export function getPaperBibtex(sourceId: string): Promise<string> {
  return apiClient.get(`/papers/library/${encodeURIComponent(sourceId)}/bibtex`);
}

export function importPaperDocument(request: PaperReadRequest, options: ApiRequestOptions = {}): Promise<PaperImportResponse> {
  return apiClient.post("/papers/import", request, { timeoutMs: 90_000, ...options, noRetry: true });
}

export function listPaperDocuments(sourceId: string, options: ApiRequestOptions = {}): Promise<PaperDocument[]> {
  return apiClient.get(`/papers/library/${encodeURIComponent(sourceId)}/documents`, options);
}
