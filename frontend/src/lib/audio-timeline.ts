import type { AudioTranscription } from "@/types/files";

export interface AudioSegment { start: number; end: number; text: string }
export const AUDIO_REPEAT_MIN_SECONDS = 0.5;

export function readAudioTimeline(record: AudioTranscription): AudioSegment[] {
  const raw = record.provider_trace?.transcript_timeline;
  if (!raw || typeof raw !== "object") return [];
  const timeline = raw as Record<string, unknown>;
  if (timeline.version !== 1 || timeline.source !== "provider" || !Array.isArray(timeline.segments) || timeline.segments.length > 10000) return [];
  return timeline.segments.filter((value): value is AudioSegment => {
    if (!value || typeof value !== "object") return false;
    const row = value as Record<string, unknown>;
    return typeof row.start === "number" && Number.isFinite(row.start) && row.start >= 0 &&
      typeof row.end === "number" && Number.isFinite(row.end) && row.end > row.start &&
      typeof row.text === "string" && Boolean(row.text.trim()) && row.text.length <= 8000;
  }).toSorted((left, right) => left.start - right.start || left.end - right.end);
}

export function audioSegmentFits(segment: Pick<AudioSegment, "start" | "end">, duration: number) {
  return Number.isFinite(duration) && duration > 0 && Number.isFinite(segment.start) && Number.isFinite(segment.end) && segment.start >= 0 && segment.end > segment.start && segment.end <= duration;
}

export function audioSegmentClock(value: number) {
  const tenths = Math.floor(value * 10);
  if (!Number.isSafeInteger(tenths) || tenths < 0) return "--:--.-";
  const seconds = Math.floor(tenths / 10);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.${tenths % 10}`;
}
