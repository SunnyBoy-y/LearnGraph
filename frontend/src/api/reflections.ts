import { apiClient, type ApiRequestOptions } from "./client";
import type {
  ReflectionCalendarResponse,
  ReflectionCandidatesConfirmResponse,
  ReflectionFollowupResponse,
  ReflectionGenerateRequest,
  ReflectionPeriodType,
  ReflectionPreference,
  ReflectionPreferenceUpdate,
  ReflectionReportDetail,
  ReflectionReportSummary,
  ReflectionShareChannel,
  ReflectionShareResponse,
  ReflectionStrategyActionResponse,
  ReflectionTimelineResponse,
} from "@/types/reflections";

export function getReflectionPreferences(
  options?: ApiRequestOptions,
): Promise<ReflectionPreference> {
  return apiClient.get<ReflectionPreference>("/reflections/preferences", options);
}

export function updateReflectionPreferences(
  payload: ReflectionPreferenceUpdate,
  options?: ApiRequestOptions,
): Promise<ReflectionPreference> {
  return apiClient.put<ReflectionPreference, ReflectionPreferenceUpdate>(
    "/reflections/preferences",
    payload,
    options,
  );
}

export function getReflectionCalendar(
  params: { year: number; month: number },
  options?: ApiRequestOptions,
): Promise<ReflectionCalendarResponse> {
  return apiClient.get<ReflectionCalendarResponse>("/reflections/calendar", {
    ...options,
    query: { year: params.year, month: params.month },
  });
}

export function listReflections(
  params: { period_type?: ReflectionPeriodType; limit?: number } = {},
  options?: ApiRequestOptions,
): Promise<ReflectionReportSummary[]> {
  return apiClient.get<ReflectionReportSummary[]>("/reflections", {
    ...options,
    query: {
      period_type: params.period_type,
      limit: params.limit,
    },
  });
}

export function getReflectionTimeline(
  limit = 30,
  options?: ApiRequestOptions,
): Promise<ReflectionTimelineResponse> {
  return apiClient.get<ReflectionTimelineResponse>("/reflections/timeline", {
    ...options,
    query: { limit },
  });
}

export function getReflection(
  reportId: string,
  options?: ApiRequestOptions,
): Promise<ReflectionReportDetail> {
  return apiClient.get<ReflectionReportDetail>(
    `/reflections/${encodeURIComponent(reportId)}`,
    options,
  );
}

export function generateReflection(
  payload: ReflectionGenerateRequest,
  options?: ApiRequestOptions,
): Promise<ReflectionReportDetail> {
  return apiClient.post<ReflectionReportDetail, ReflectionGenerateRequest>(
    "/reflections/generate",
    payload,
    options,
  );
}

export function updateReflectionNotes(
  reportId: string,
  payload: { manual_notes: string; regenerate?: boolean },
  options?: ApiRequestOptions,
): Promise<ReflectionReportDetail> {
  return apiClient.patch<ReflectionReportDetail, { manual_notes: string; regenerate?: boolean }>(
    `/reflections/${encodeURIComponent(reportId)}/notes`,
    payload,
    options,
  );
}

export function confirmReflectionCandidates(
  reportId: string,
  candidateIds: string[],
  options?: ApiRequestOptions,
): Promise<ReflectionCandidatesConfirmResponse> {
  return apiClient.post<ReflectionCandidatesConfirmResponse, { candidate_ids: string[] }>(
    `/reflections/${encodeURIComponent(reportId)}/candidates/confirm`,
    { candidate_ids: candidateIds },
    options,
  );
}

export function dismissReflectionCandidate(
  reportId: string,
  candidateId: string,
  options?: ApiRequestOptions,
): Promise<ReflectionReportDetail> {
  return apiClient.post<ReflectionReportDetail, Record<string, never>>(
    `/reflections/${encodeURIComponent(reportId)}/candidates/${encodeURIComponent(candidateId)}/dismiss`,
    {},
    options,
  );
}

export function createReflectionFollowup(
  reportId: string,
  prompt: string,
  options?: ApiRequestOptions,
): Promise<ReflectionFollowupResponse> {
  return apiClient.post<ReflectionFollowupResponse, { prompt: string }>(
    `/reflections/${encodeURIComponent(reportId)}/follow-up`,
    { prompt },
    options,
  );
}

export function shareReflection(
  reportId: string,
  payload: { channel: ReflectionShareChannel; custom_text?: string },
  options?: ApiRequestOptions,
): Promise<ReflectionShareResponse> {
  return apiClient.post<
    ReflectionShareResponse,
    { channel: ReflectionShareChannel; custom_text?: string }
  >(`/reflections/${encodeURIComponent(reportId)}/share`, payload, options);
}

export function applyReflectionStrategy(
  reportId: string,
  changesetId: string,
  options?: ApiRequestOptions,
): Promise<ReflectionStrategyActionResponse> {
  return apiClient.post<ReflectionStrategyActionResponse, Record<string, never>>(
    `/reflections/${encodeURIComponent(reportId)}/strategies/${encodeURIComponent(changesetId)}/apply`,
    {},
    options,
  );
}

export function rollbackReflectionStrategy(
  reportId: string,
  changesetId: string,
  options?: ApiRequestOptions,
): Promise<ReflectionStrategyActionResponse> {
  return apiClient.post<ReflectionStrategyActionResponse, Record<string, never>>(
    `/reflections/${encodeURIComponent(reportId)}/strategies/${encodeURIComponent(changesetId)}/rollback`,
    {},
    options,
  );
}
