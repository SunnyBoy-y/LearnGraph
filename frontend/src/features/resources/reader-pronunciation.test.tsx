import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "@/api/client";
import { setAudioPlaybackActive } from "@/lib/audio-playback-activity";
import { pauseAllPreviews, resumeAllPreviews } from "@/lib/preview-pause-controller";
import { BrowserTTSPlayback } from "@/features/voice/voice-browser-tts";
import { defaultVoiceTTS } from "@/features/voice/voice-tts-settings";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";
import { applyLocale } from "@/lib/i18n";
import { ReaderPronunciation } from "./reader-pronunciation-control";
import { ReaderVocabularyReview } from "./reader-vocabulary-review";

vi.mock("@/api/client", () => ({ apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));
const english = { voiceURI: "local-en", name: "English fixture", lang: "en-US", localService: true } as SpeechSynthesisVoice;
const remote = { voiceURI: "remote-en", name: "Remote fixture", lang: "en-US", localService: false } as SpeechSynthesisVoice;
const chinese = { voiceURI: "local-zh", name: "Chinese fixture", lang: "zh-CN", localService: true } as SpeechSynthesisVoice;
class Utterance {
  voice?: SpeechSynthesisVoice; lang?: string; rate?: number;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}
class Synth extends EventTarget {
  speaking = false; pending = false; paused = false;
  autoStart = true;
  voices = [chinese, remote, english];
  current: Utterance | null = null;
  getVoices = () => this.voices;
  speak = vi.fn((utterance: Utterance) => {
    this.current = utterance;
    this.pending = !this.autoStart;
    if (this.autoStart) { this.speaking = true; utterance.onstart?.(); }
  });
  cancel = vi.fn(() => { const current = this.current; this.current = null; this.speaking = this.pending = false; current?.onerror?.(); });
  resume = vi.fn(); pause = vi.fn();
}
let synth: Synth;
const read = () => screen.getByRole("button", { name: "本机英语朗读", exact: true });
const stop = () => screen.getByRole("button", { name: "停止本机朗读", exact: true });

beforeEach(() => {
  synth = new Synth();
  vi.stubGlobal("speechSynthesis", synth);
  vi.stubGlobal("SpeechSynthesisUtterance", Utterance);
  vi.clearAllMocks();
});
afterEach(() => { cleanup(); resumeAllPreviews(); document.querySelectorAll("[data-pronunciation-test]").forEach(element => element.remove()); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("optional local English reading", () => {
  it("waits for a click, speaks only the exact selection using a local English voice and writes nothing", () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    render(<ReaderPronunciation text="  bank  " />);
    expect(synth.speak).not.toHaveBeenCalled();
    fireEvent.click(read());
    expect(synth.speak).toHaveBeenCalledOnce();
    expect(synth.current).toMatchObject({ text: "bank", voice: english, lang: "en-US", rate: 0.9 });
    expect(apiClient.get).not.toHaveBeenCalled();
    expect(apiClient.post).not.toHaveBeenCalled();
    expect(apiClient.put).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    fireEvent.click(stop());
    expect(synth.cancel).toHaveBeenCalledOnce();
  });

  it.each(["<speak>bank</speak>", "bank &amp; river", "bank\u202e", "bank".repeat(100), "原文词句"])("never sends unsupported source text to speech: %s", text => {
    render(<ReaderPronunciation text={text} />);
    expect(read()).toBeDisabled();
    expect(synth.speak).not.toHaveBeenCalled();
  });

  it("requires local English voices and does not auto-start when voices become available", () => {
    synth.voices = [chinese, remote];
    render(<ReaderPronunciation text="bank" />);
    expect(read()).toBeDisabled();
    act(() => { synth.voices = [english]; synth.dispatchEvent(new Event("voiceschanged")); });
    expect(read()).toBeEnabled();
    expect(synth.speak).not.toHaveBeenCalled();
    fireEvent.click(read());
    expect(synth.current?.voice).toBe(english);
  });

  it("stops if the eligible voice disappears without falling back to a remote voice", () => {
    render(<ReaderPronunciation text="bank" />);
    fireEvent.click(read());
    act(() => { synth.voices = [chinese, remote]; synth.dispatchEvent(new Event("voiceschanged")); });
    expect(synth.cancel).toHaveBeenCalledOnce();
    expect(read()).toBeDisabled();
    act(() => { synth.voices = [english]; synth.dispatchEvent(new Event("voiceschanged")); });
    expect(synth.speak).toHaveBeenCalledOnce();
  });

  it("yields before another native speech instance starts and never resumes itself", () => {
    render(<ReaderPronunciation text="bank" />);
    fireEvent.click(read());
    const other = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, vi.fn());
    try {
      act(() => other.accept({ action: "speak", generation_id: 0, turn_id: "other", sentence_seq: 1, text: "Other speech" }));
      expect(synth.cancel).toHaveBeenCalledOnce();
      expect(synth.current?.text).toBe("Other speech");
      expect(read()).toBeDisabled();
      act(() => other.close());
      expect(read()).toBeEnabled();
      expect(synth.speak).toHaveBeenCalledTimes(2);
    } finally { act(() => other.close()); }
  });

  it("stays unavailable while a call or other output owns playback", () => {
    const call = {};
    setAudioPlaybackActive(call, true);
    try {
      render(<ReaderPronunciation text="bank" />);
      expect(read()).toBeDisabled();
      act(() => setAudioPlaybackActive(call, false));
      expect(read()).toBeEnabled();
      expect(synth.speak).not.toHaveBeenCalled();
    } finally { act(() => setAudioPlaybackActive(call, false)); }
  });

  it("does not cancel unowned system speech that is already running", () => {
    synth.speaking = true;
    render(<ReaderPronunciation text="bank" />);
    fireEvent.click(read());
    expect(synth.speak).not.toHaveBeenCalled();
    expect(synth.cancel).not.toHaveBeenCalled();
    expect(screen.getByText("系统语音正在使用中，请稍后重试")).toBeInTheDocument();
  });

  it("yields to media without pausing, seeking, changing rate or clearing its loop", () => {
    const audio = document.createElement("audio");
    audio.dataset.pronunciationTest = "true";
    document.body.append(audio);
    Object.defineProperty(audio, "paused", { configurable: true, value: true });
    audio.loop = true; audio.playbackRate = 1.25; audio.volume = 0.4; audio.currentTime = 2;
    const pause = vi.spyOn(audio, "pause");
    render(<ReaderPronunciation text="bank" />);
    fireEvent.click(read());
    act(() => { Object.defineProperty(audio, "paused", { configurable: true, value: false }); audio.dispatchEvent(new Event("play")); });
    expect(synth.cancel).toHaveBeenCalledOnce();
    expect(read()).toBeDisabled();
    expect(pause).not.toHaveBeenCalled();
    expect([audio.loop, audio.playbackRate, audio.volume, audio.currentTime]).toEqual([true, 1.25, 0.4, 2]);
  });

  it("respects global preview pause and does not replay on resume", () => {
    render(<ReaderPronunciation text="bank" />);
    fireEvent.click(read());
    act(() => pauseAllPreviews());
    expect(synth.cancel).toHaveBeenCalledOnce();
    expect(read()).toBeDisabled();
    act(() => resumeAllPreviews());
    expect(synth.speak).toHaveBeenCalledOnce();
    expect(read()).toBeEnabled();
  });

  it("recovers when active media is removed before its queued pause event", async () => {
    const audio = document.createElement("audio");
    audio.dataset.pronunciationTest = "true";
    Object.defineProperty(audio, "paused", { configurable: true, value: false });
    document.body.append(audio);
    render(<ReaderPronunciation text="bank" />);
    expect(read()).toBeDisabled();
    await act(async () => { audio.remove(); await Promise.resolve(); });
    expect(read()).toBeEnabled();
    expect(synth.speak).not.toHaveBeenCalled();
  });

  it("cancels waiting output on unmount and ignores a late start callback", () => {
    synth.autoStart = false;
    const view = render(<ReaderPronunciation text="bank" />);
    fireEvent.click(read());
    expect(screen.getByText("正在等待本机朗读…")).toBeInTheDocument();
    const late = synth.current?.onstart;
    view.unmount();
    late?.();
    expect(synth.cancel).toHaveBeenCalledOnce();
    expect(synth.speaking).toBe(false);
  });

  it("stops when hidden and never starts when visibility returns", () => {
    render(<ReaderPronunciation text="bank" />);
    fireEvent.click(read());
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(synth.cancel).toHaveBeenCalledOnce();
    visibility.mockReturnValue("visible");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(synth.speak).toHaveBeenCalledOnce();
  });

  it("is absent in spelling/cloze and stops on source changes or an explicit retry", () => {
    render(<ReaderVocabularyReview marks={readerVocabularyNotes} onClose={vi.fn()} onNavigate={vi.fn()} />);
    fireEvent.click(read());
    fireEvent.mouseDown(screen.getByRole("tab", { name: "拼写回忆" }), { button: 0, ctrlKey: false });
    expect(synth.cancel).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "本机英语朗读" })).not.toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "语境填空" }), { button: 0, ctrlKey: false });
    expect(screen.queryByRole("button", { name: "本机英语朗读" })).not.toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "词义回忆" }), { button: 0, ctrlKey: false });
    fireEvent.click(read());
    fireEvent.click(screen.getByRole("button", { name: "下一条词句" }));
    expect(synth.cancel).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "本轮再练" }));
    fireEvent.click(read());
    fireEvent.click(screen.getByRole("button", { name: "重练已选（1）" }));
    expect(synth.cancel).toHaveBeenCalledTimes(3);
    expect(synth.speak).toHaveBeenCalledTimes(3);
  });

  it("provides English controls and keeps text readable without a speech API", () => {
    applyLocale("en-US");
    vi.stubGlobal("SpeechSynthesisUtterance", undefined);
    render(<ReaderPronunciation text="bank" />);
    expect(screen.getByRole("heading", { name: "bank" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Read with a local English voice" })).toBeDisabled();
  });
});
