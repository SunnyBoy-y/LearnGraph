import type { AudioTranscription, FileRecord } from "@/types/files";
import type { Provider } from "@/types/providers";
import { documentPreviewProviders } from "./document-model";

// Synthetic fixtures, not imported recordings, provider results or exam material.
export const audioStudyFile: FileRecord = {
  id: "audio-study",
  workspace_id: "preview",
  original_name: "Listening practice.wav",
  mime_type: "audio/wav",
  size_bytes: 192044,
  sha256: "audio-study-fixture",
  storage_status: "stored",
  parse_status: "pending",
  parse_capability: "attachment_only",
  parser_name: null,
  parser_version: null,
  created_at: "2026-12-11T00:00:00Z",
};

export const audioStudyTranscript: AudioTranscription = {
  id: "audio-study-transcript",
  workspace_id: audioStudyFile.workspace_id,
  file_id: audioStudyFile.id,
  provider_id: "audio-study-provider",
  model_id: "stored-asr-demo",
  language: "en",
  status: "completed",
  transcript: "The library opens at nine.\nPlease return your books before Friday.",
  duration_seconds: 12,
  provider_request_id: null,
  provider_trace: {},
  error_code: null,
  error_message: null,
  created_at: "2026-12-11T00:00:00Z",
  updated_at: "2026-12-11T00:00:00Z",
  completed_at: "2026-12-11T00:00:00Z",
};

export const audioStudyProvider: Provider = {
  ...documentPreviewProviders[0],
  id: "audio-study-provider",
  workspace_id: audioStudyFile.workspace_id,
  display_name: "Preview ASR",
  provider_type: "openai_compatible_transcription",
  capabilities: { default_transcription_model_id: audioStudyTranscript.model_id },
};

export const audioStudyTimedTranscript: AudioTranscription = {
  ...audioStudyTranscript,
  transcript: `${audioStudyTranscript.transcript}\nYes.`,
  provider_trace: { transcript_timeline: {
    version: 1, source: "provider", segments: [
      { start: 0.5, end: 2.2, text: "The library opens at nine." },
      { start: 2.2, end: 4.3, text: "Please return your books before Friday." },
      { start: 4.3, end: 4.5, text: "Yes." },
    ],
  } },
};
