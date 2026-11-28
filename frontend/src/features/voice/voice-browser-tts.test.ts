import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserTTSPlayback, chooseSystemVoice, type BrowserSpeechReceipt } from "./voice-browser-tts";
import { defaultVoiceTTS, loadVoiceTTS } from "./voice-tts-settings";

class Utterance {
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}
const synth = { speak: vi.fn(), cancel: vi.fn(), getVoices: () => [], pause: vi.fn(), resume: vi.fn(), speaking: true };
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
