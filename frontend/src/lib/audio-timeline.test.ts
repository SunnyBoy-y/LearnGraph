import { describe, expect, it } from "vitest";
import { audioStudyTranscript } from "@/test/fixtures/audio-study";
import { audioSegmentClock, audioSegmentFits, readAudioTimeline } from "./audio-timeline";

describe("provider audio timeline", () => {
  it("requires explicit versioned provider data and never derives times from text", () => {
    expect(readAudioTimeline(audioStudyTranscript)).toEqual([]);
    for (const timeline of [{ version: 2, source: "provider", segments: [] }, { version: 1, source: "estimated", segments: [] }, { segments: [{ start: 0, end: 1, text: "not normalized" }] }]) {
      expect(readAudioTimeline({ ...audioStudyTranscript, provider_trace: { transcript_timeline: timeline } })).toEqual([]);
    }
  });
  it("filters invalid rows and sorts without mutating or stretching supplied times", () => {
    const rows = [{ start: 2, end: 3, text: "Later" }, { start: 0.5, end: 0.7, text: "Short" }, { start: "1", end: 2, text: "wrong units" }, { start: -1, end: 2, text: "negative" }, { start: 1, end: Number.NaN, text: "invalid" }];
    const result = readAudioTimeline({ ...audioStudyTranscript, provider_trace: { transcript_timeline: { version: 1, source: "provider", segments: rows } } });
    expect(result).toEqual([rows[1], rows[0]]);
    expect(rows[0].text).toBe("Later");
    expect(audioSegmentClock(62.25)).toBe("1:02.2");
    expect(audioSegmentClock(Number.NaN)).toBe("--:--.-");
    expect(audioSegmentClock(1e308)).toBe("--:--.-");
    expect(audioSegmentClock(-1)).toBe("--:--.-");
  });
  it("validates ranges against native media duration rather than trusting ASR duration", () => {
    expect(audioSegmentFits({ start: 1, end: 2 }, 12)).toBe(true);
    expect(audioSegmentFits({ start: 1, end: 99 }, 12)).toBe(false);
    expect(audioSegmentFits({ start: 1, end: 2 }, Number.POSITIVE_INFINITY)).toBe(false);
    expect(audioSegmentFits({ start: 2, end: 1 }, 12)).toBe(false);
  });
});
