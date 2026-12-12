import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserTTSPlayback, chooseSystemVoice, type BrowserSpeechReceipt } from "./voice-browser-tts";
import { defaultVoiceTTS, loadVoiceTTS } from "./voice-tts-settings";
import { hasOtherAudioPlayback, subscribeAudioPlayback } from "@/lib/audio-playback-activity";

class Utterance {
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}
const synth = { speak: vi.fn(), cancel: vi.fn(), getVoices: (): SpeechSynthesisVoice[] => [], pause: vi.fn(), resume: vi.fn(), speaking: true };
const packet = (seq: number, generation_id = 0, turn_id = "a") => ({ action: "speak", sentence_seq: seq, generation_id, turn_id, text: `第 ${seq} 句。` });
const pcm = () => ({ pcm: new Float32Array(480), sampleRate: 24_000, backend: "wasm" as const });

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.stubGlobal("speechSynthesis", synth);
  vi.stubGlobal("SpeechSynthesisUtterance", Utterance);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("browser voice output", () => {
  it("defaults to cloud without an authenticated workspace", async () => {
    localStorage.setItem("learngraph.voice.tts:one", JSON.stringify({ engine: "browser-kokoro" }));
    expect(await loadVoiceTTS("one")).toEqual(defaultVoiceTTS);
  });

  it("prefers a matching offline voice unless the user selected another voice", () => {
    const voices = [
      { voiceURI: "online", lang: "zh-CN", localService: false },
      { voiceURI: "english", lang: "en-US", localService: true },
      { voiceURI: "local", lang: "zh-CN", localService: true },
    ] as SpeechSynthesisVoice[];
    expect(chooseSystemVoice("你好", "", voices)?.voiceURI).toBe("local");
    expect(chooseSystemVoice("你好", "online", voices)?.voiceURI).toBe("online");
    expect(chooseSystemVoice("hello", "", voices)?.voiceURI).toBe("english");
  });

  it("only receipts actual native playback, ignores duplicates and kills an old queue", () => {
    const receipt = vi.fn<(message: BrowserSpeechReceipt) => void>();
    const player = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, receipt);
    player.accept(packet(1)); player.accept(packet(2)); player.accept(packet(2));
    expect(synth.speak).toHaveBeenCalledTimes(1);
    expect(receipt).not.toHaveBeenCalled();
    const first = synth.speak.mock.calls[0][0] as Utterance;
    first.onstart?.(); first.onend?.();
    expect(receipt.mock.calls.map(([r]) => r.phase)).toEqual(["started", "ended"]);
    expect(synth.speak).toHaveBeenCalledTimes(2);
    const lateStart = (synth.speak.mock.calls[1][0] as Utterance).onstart;
    player.interrupt();
    lateStart?.();
    player.accept(packet(3));
    player.accept(packet(1, 2, "b"));
    expect(receipt).toHaveBeenCalledTimes(2);
    expect(synth.speak).toHaveBeenCalledTimes(3);
    player.close();
  });

  it.each([false, true])("does not enqueue or cancel another native instance (started: %s)", started => {
    const firstReceipt = vi.fn();
    const secondReceipt = vi.fn();
    const first = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, firstReceipt);
    const second = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, secondReceipt);
    try {
      first.accept(packet(1));
      if (started) (synth.speak.mock.calls[0][0] as Utterance).onstart?.();
      second.accept(packet(1, 0, "second"));
      expect(synth.speak).toHaveBeenCalledTimes(1);
      expect(secondReceipt).toHaveBeenCalledWith(expect.objectContaining({ phase: "failed", turn_id: "second" }));
      second.close();
      expect(synth.cancel).not.toHaveBeenCalled();
      expect(firstReceipt.mock.calls.map(([message]) => message.phase)).toEqual(started ? ["started"] : []);
      expect(first.active).toBe(started);
    } finally { second.close(); first.close(); }
  });

  it("publishes pending/playing native activity and releases it on close", () => {
    const player = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, vi.fn());
    try {
      expect(hasOtherAudioPlayback()).toBe(false);
      player.accept(packet(1));
      expect(player.active).toBe(false);
      expect(hasOtherAudioPlayback()).toBe(true);
      expect(hasOtherAudioPlayback(player)).toBe(false);
      player.close();
      expect(hasOtherAudioPlayback()).toBe(false);
    } finally { player.close(); }
  });

  it("filters native voices at playback time and never falls back outside the constraint", () => {
    const localEnglish = { voiceURI: "local-en", lang: "en-US", localService: true } as SpeechSynthesisVoice;
    const remoteEnglish = { voiceURI: "remote-en", lang: "en-US", localService: false } as SpeechSynthesisVoice;
    const localChinese = { voiceURI: "local-zh", lang: "zh-CN", localService: true } as SpeechSynthesisVoice;
    const getVoices = vi.spyOn(synth, "getVoices").mockReturnValue([localChinese, remoteEnglish, localEnglish]);
    const eligible = (voice: SpeechSynthesisVoice) => voice.localService && voice.lang.startsWith("en-");
    const firstReceipt = vi.fn();
    const first = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native", systemVoice: "local-zh" }, firstReceipt, undefined, eligible);
    const unavailableReceipt = vi.fn();
    const unavailable = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native", systemVoice: "local-en" }, unavailableReceipt, undefined, eligible);
    try {
      first.accept({ ...packet(1), text: "bank" });
      expect(synth.speak.mock.calls[0][0]).toMatchObject({ voice: localEnglish, lang: "en-US" });
      first.close();
      getVoices.mockReturnValue([remoteEnglish, localChinese]);
      unavailable.accept({ ...packet(1), text: "bank" });
      expect(synth.speak).toHaveBeenCalledTimes(1);
      expect(unavailableReceipt).toHaveBeenCalledWith(expect.objectContaining({ phase: "failed" }));
      expect(hasOtherAudioPlayback()).toBe(false);
    } finally { first.close(); unavailable.close(); getVoices.mockRestore(); }
  });

  it("announces incoming PCM work before synthesis so low-priority speech can yield", async () => {
    vi.useFakeTimers();
    const gain = { gain: { setTargetAtTime: vi.fn() }, connect: vi.fn() };
    vi.stubGlobal("AudioContext", class {
      state = "running"; destination = {};
      createGain = () => gain;
      close = vi.fn().mockResolvedValue(undefined);
    });
    const synthesize = vi.fn().mockImplementation(() => new Promise(() => {}));
    const native = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, vi.fn());
    const pcmPlayer = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-kokoro" }, vi.fn(), synthesize);
    native.accept(packet(1));
    const unsubscribe = subscribeAudioPlayback(() => { if (hasOtherAudioPlayback(native)) native.close(); });
    try {
      pcmPlayer.accept(packet(1));
      expect(synth.cancel).toHaveBeenCalledOnce();
      expect(synthesize).toHaveBeenCalledOnce();
      expect(hasOtherAudioPlayback(pcmPlayer)).toBe(false);
    } finally { unsubscribe(); native.close(); pcmPlayer.close(); }
    expect(hasOtherAudioPlayback()).toBe(false);
  });

  it("allows a new native owner after completion without a closed old instance canceling it", () => {
    const first = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, vi.fn());
    const next = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, vi.fn());
    try {
      first.accept(packet(1));
      const utterance = synth.speak.mock.calls[0][0] as Utterance;
      utterance.onstart?.(); utterance.onend?.();
      const afterCompletion = synth.cancel.mock.calls.length;
      next.accept(packet(1, 1, "next"));
      expect(synth.speak).toHaveBeenCalledTimes(2);
      first.close();
      expect(synth.cancel).toHaveBeenCalledTimes(afterCompletion);
    } finally { first.close(); next.close(); }
  });

  it("releases native ownership after a synchronous speak error", () => {
    synth.speak.mockImplementationOnce(() => { throw new Error("Fixture speech error"); });
    const receipt = vi.fn();
    const failed = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, receipt);
    const next = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, vi.fn());
    try {
      failed.accept(packet(1));
      expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ phase: "failed" }));
      next.accept(packet(1, 1, "next"));
      expect(synth.speak).toHaveBeenCalledTimes(2);
    } finally { failed.close(); next.close(); }
  });

  it("releases a never-started native owner after its watchdog timeout", async () => {
    vi.useFakeTimers();
    const failed = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, vi.fn());
    const next = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, vi.fn());
    try {
      failed.accept(packet(1));
      await vi.advanceTimersByTimeAsync(20_000);
      next.accept(packet(1, 1, "next"));
      expect(synth.speak).toHaveBeenCalledTimes(2);
      const cancels = synth.cancel.mock.calls.length;
      failed.close();
      expect(synth.cancel).toHaveBeenCalledTimes(cancels);
    } finally { failed.close(); next.close(); }
  });

  it("drops stale worker PCM, plays new PCM through gain, and cancels scheduled samples", async () => {
    vi.useFakeTimers();
    const gain = { gain: { setTargetAtTime: vi.fn() }, connect: vi.fn() };
    const source = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(), onended: null as (() => void) | null };
    const createBufferSource = vi.fn(() => source);
    vi.stubGlobal("AudioContext", class {
      currentTime = 1; state = "running"; destination = {};
      createGain = () => gain;
      createBuffer = () => ({ copyToChannel: vi.fn() });
      createBufferSource = createBufferSource;
      close = vi.fn().mockResolvedValue(undefined);
    });
    let release!: (value: ReturnType<typeof pcm>) => void;
    const synthesize = vi.fn().mockReturnValueOnce(new Promise((resolve) => { release = resolve; })).mockResolvedValue(pcm());
    const receipt = vi.fn();
    const player = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-kokoro" }, receipt, synthesize);
    player.accept(packet(1));
    player.accept({ action: "cancel", generation_id: 0, turn_id: "a" });
    release(pcm());
    await vi.advanceTimersByTimeAsync(100);
    expect(createBufferSource).not.toHaveBeenCalled();
    player.accept(packet(1, 1, "b"));
    await vi.advanceTimersByTimeAsync(80);
    expect(source.start).toHaveBeenCalledWith(1.08);
    expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ phase: "started", turn_id: "b" }));
    player.setDucked(true);
    expect(gain.gain.setTargetAtTime).toHaveBeenCalledWith(.25, 1, .01);
    player.setMuted(true);
    expect(gain.gain.setTargetAtTime).toHaveBeenCalledWith(0, 1, .01);
    player.setMuted(false);
    expect(gain.gain.setTargetAtTime).toHaveBeenCalledWith(.25, 1, .01);
    player.setDucked(false);
    expect(gain.gain.setTargetAtTime).toHaveBeenCalledWith(1, 1, .01);
    player.interrupt();
    expect(source.stop).toHaveBeenCalledOnce();
    expect(source.onended).toBeNull();
    player.close();
  });

  it("resumes a paused system synthesizer before speaking and fails fast if onstart never fires", async () => {
    vi.useFakeTimers();
    const pausedSynth = { speak: vi.fn(), cancel: vi.fn(), getVoices: () => [], pause: vi.fn(), resume: vi.fn(), speaking: false, pending: false, paused: true };
    vi.stubGlobal("speechSynthesis", pausedSynth);
    const receipt = vi.fn<(message: BrowserSpeechReceipt) => void>();
    const player = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, receipt);
    player.accept(packet(1));
    expect(pausedSynth.resume).toHaveBeenCalledOnce();
    expect(pausedSynth.speak).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ phase: "failed", sentence_seq: 1 }));
    player.close();
  });
});
