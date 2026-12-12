import { describe, expect, it, vi } from "vitest";
import { hasOtherAudioPlayback, setAudioPlaybackActive, subscribeAudioPlayback } from "./audio-playback-activity";

describe("read-only audio activity", () => {
  it("tracks independent owners without storing duplicate activity or controlling output", () => {
    const first = {}, second = {};
    const notify = vi.fn();
    const unsubscribe = subscribeAudioPlayback(notify);
    try {
      expect(hasOtherAudioPlayback()).toBe(false);
      setAudioPlaybackActive(first, true);
      setAudioPlaybackActive(first, true);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(hasOtherAudioPlayback(first)).toBe(false);
      setAudioPlaybackActive(second, true);
      expect(hasOtherAudioPlayback(first)).toBe(true);
      setAudioPlaybackActive(first, false);
      expect(hasOtherAudioPlayback()).toBe(true);
      setAudioPlaybackActive(second, false);
      expect(hasOtherAudioPlayback()).toBe(false);
    } finally { unsubscribe(); setAudioPlaybackActive(first, false); setAudioPlaybackActive(second, false); }
  });

  it("permits a yielding owner to release itself during a notification", () => {
    const low = {}, incoming = {};
    setAudioPlaybackActive(low, true);
    const unsubscribe = subscribeAudioPlayback(() => { if (hasOtherAudioPlayback(low)) setAudioPlaybackActive(low, false); });
    try {
      setAudioPlaybackActive(incoming, true);
      expect(hasOtherAudioPlayback(incoming)).toBe(false);
    } finally { unsubscribe(); setAudioPlaybackActive(low, false); setAudioPlaybackActive(incoming, false); }
  });
});
