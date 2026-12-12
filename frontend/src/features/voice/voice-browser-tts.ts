import { systemVoiceSupported, type VoiceTTSSettings } from "./voice-tts-settings";
import { setAudioPlaybackActive } from "@/lib/audio-playback-activity";

export const BROWSER_SPEECH_MAX_LENGTH = 360;

export interface BrowserSpeechCommand { generation_id: number; turn_id: string; sentence_seq: number; text: string }
export interface BrowserSpeechReceipt extends Omit<BrowserSpeechCommand, "text"> { phase: "started" | "ended" | "failed"; duration_ms?: number }
export interface KokoroStatus { backend: "webgpu" | "wasm"; progress?: number }
interface PCM extends KokoroStatus { pcm: Float32Array<ArrayBuffer>; sampleRate: number }
interface WorkerResponse extends Partial<PCM> { id: number; status: "loading" | "done" | "error"; detail?: string }

type Job = { resolve: (response: WorkerResponse) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; timeoutMs: number; progress?: (status: KokoroStatus) => void };
let worker: Worker | null = null;
let sequence = 0;
const jobs = new Map<number, Job>();
const warmed = new Map<VoiceTTSSettings["kokoroVoice"], Promise<KokoroStatus>>();
const systemSpeechOwners = new WeakMap<SpeechSynthesis, symbol>();

function resetWorker() {
  worker?.terminate();
  worker = null;
  warmed.clear();
  for (const entry of jobs.values()) {
    clearTimeout(entry.timer);
    entry.reject(new Error("无法运行 Kokoro 模型，请检查网络和设备支持情况。"));
  }
  jobs.clear();
}

function runKokoro(settings: VoiceTTSSettings, text: string, warmup: boolean, progress?: Job["progress"]) {
  return new Promise<WorkerResponse>((resolve, reject) => {
    if (!worker) {
      worker = new Worker(new URL("./voice-kokoro.worker.ts", import.meta.url), { type: "module" });
      worker.onerror = resetWorker;
      worker.onmessageerror = resetWorker;
      worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
        const job = jobs.get(data.id);
        if (!job) return;
        if (data.status === "loading" && data.backend) {
          clearTimeout(job.timer);
          job.timer = setTimeout(resetWorker, job.timeoutMs);
          job.progress?.({ backend: data.backend, progress: data.progress });
          return;
        }
        jobs.delete(data.id);
        clearTimeout(job.timer);
        if (data.status === "done") job.resolve(data);
        else {
          const detail = data.detail ? `（${data.detail}）` : "";
          job.reject(new Error(`Kokoro 合成失败，请检查模型下载和设备支持情况${detail}。`));
        }
      };
    }
    const id = ++sequence;
    const timeoutMs = warmup ? 120_000 : 45_000;
    const timer = setTimeout(resetWorker, timeoutMs);
    jobs.set(id, { resolve, reject, timer, timeoutMs, progress });
    worker.postMessage({ id, text, voice: settings.kokoroVoice, speed: settings.rate, warmup });
  });
}

export function warmKokoro(settings: VoiceTTSSettings, progress?: Job["progress"]) {
  const existing = warmed.get(settings.kokoroVoice);
  if (existing) return existing;
  const promise = runKokoro(settings, "你好。", true, progress)
    .then((response) => ({ backend: response.backend! }))
    .catch((error) => {
      if (warmed.get(settings.kokoroVoice) === promise) warmed.delete(settings.kokoroVoice);
      throw error;
    });
  warmed.set(settings.kokoroVoice, promise);
  return promise;
}

export function chooseSystemVoice(text: string, selected: string, voices: SpeechSynthesisVoice[]) {
  const chinese = /\p{Script=Han}/u.test(text);
  const matches = (voice: SpeechSynthesisVoice) => voice.lang.toLowerCase().startsWith(chinese ? "zh" : "en");
  return voices.find((voice) => voice.voiceURI === selected)
    ?? voices.find((voice) => matches(voice) && voice.localService && voice.lang.toLowerCase() === (chinese ? "zh-cn" : "en-us"))
    ?? voices.find((voice) => matches(voice) && voice.localService)
    ?? voices.find(matches);
}

/** Per-connection queue: canceled jobs can finish computing, but cannot reach the speakers. */
export class BrowserTTSPlayback {
  private context: AudioContext | null = null;
  private gain: GainNode | null = null;
  private queue: BrowserSpeechCommand[] = [];
  private generation = -1;
  private floor = 0;
  private lastSequence = 0;
  private token = 0;
  private turn: string | null = null;
  private busy = false;
  private ducked = false;
  private muted = false;
  private closed = false;
  private stop: (() => void) | null = null;
  private prefetched: { job: BrowserSpeechCommand; audio: Promise<PCM | null> } | null = null;
  private firstPCM = true;
  private speaking = false;
  get active() { return this.speaking; }
  get blocked() { return !!this.context && this.context.state !== "running"; }

  private settings: VoiceTTSSettings;
  private receipt: (message: BrowserSpeechReceipt) => void;
  private synthesize: (options: VoiceTTSSettings, text: string) => Promise<PCM>;
  private systemVoiceFilter?: (voice: SpeechSynthesisVoice) => boolean;

  constructor(settings: VoiceTTSSettings, receipt: (message: BrowserSpeechReceipt) => void,
    synthesize = async (options: VoiceTTSSettings, text: string) => await runKokoro(options, text, false) as PCM,
    systemVoiceFilter?: (voice: SpeechSynthesisVoice) => boolean) {
    this.settings = settings;
    this.receipt = receipt;
    this.synthesize = synthesize;
    this.systemVoiceFilter = systemVoiceFilter;
    if (settings.engine === "browser-kokoro") {
      this.context = new AudioContext();
      this.gain = this.context.createGain();
      this.gain.connect(this.context.destination);
    }
  }

  async resume() {
    if (this.context && this.context.state !== "running") await this.context.resume();
    this.pump();
  }

  accept(data: Record<string, unknown>) {
    const { generation_id: generation, turn_id: turn, action, sentence_seq: seq, text } = data;
    if (this.closed || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < this.floor
      || typeof turn !== "string" || !turn || generation < this.generation) return;
    if (action === "cancel") {
      if (generation === this.generation && turn === this.turn) this.cancelTurn(turn);
      return;
    }
    if (action !== "speak" || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1
      || typeof text !== "string" || !text.trim() || text.length > BROWSER_SPEECH_MAX_LENGTH) return;
    if (this.retiredTurns.has(turn)) return;
    if (generation !== this.generation || turn !== this.turn) {
      if (this.turn && this.turn !== turn) this.cancelTurn(this.turn);
      else this.abort();
      this.generation = generation;
      this.turn = turn;
      this.lastSequence = 0;
    }
    if (seq <= this.lastSequence || this.queue.length >= 128) return;
    this.lastSequence = seq;
    this.queue.push({ generation_id: generation, turn_id: turn, sentence_seq: seq, text });
    this.pump();
    this.prefetch();
  }

  private retiredTurns = new Set<string>();
  cancelTurn(turn: string) {
    this.retiredTurns.add(turn);
    if (this.retiredTurns.size > 64) this.retiredTurns.delete(this.retiredTurns.values().next().value!);
    if (this.turn === turn) this.abort();
  }

  interrupt() {
    if (this.turn) this.cancelTurn(this.turn);
    else this.abort();
    this.floor = this.generation + 1;
  }

  private applyGain() {
    if (this.gain && this.context) {
      const target = this.muted ? 0 : this.ducked ? .25 : 1;
      this.gain.gain.setTargetAtTime(target, this.context.currentTime, .01);
    }
  }

  setDucked(ducked: boolean) {
    if (this.ducked === ducked) return;
    this.ducked = ducked;
    this.applyGain();
    // System engines cannot change a live utterance's gain. Some browsers also
    // cannot pause a live utterance reliably; confirmed barge-in always cancels.
    if (this.speaking && this.settings.engine === "browser-native" && systemVoiceSupported()) {
      if (ducked || this.muted) window.speechSynthesis.pause();
      else window.speechSynthesis.resume();
    }
    if (!ducked && !this.muted) this.pump();
  }

  setMuted(muted: boolean) {
    if (this.muted === muted) return;
    this.muted = muted;
    this.applyGain();
    if (this.settings.engine === "browser-native" && systemVoiceSupported()) {
      if (muted && this.speaking) window.speechSynthesis.pause();
      else if (!muted && !this.ducked && this.speaking) window.speechSynthesis.resume();
    }
    if (!muted && !this.ducked) this.pump();
  }

  private abort() {
    this.token++;
    this.queue = [];
    this.prefetched = null;
    this.firstPCM = true;
    this.busy = this.speaking = false;
    this.clearOutput();
  }

  private clearOutput() {
    const stop = this.stop;
    this.stop = null;
    try { stop?.(); } finally { setAudioPlaybackActive(this, false); }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.abort();
    void this.context?.close().catch(() => undefined);
  }

  private prefetch() {
    const job = this.queue[0];
    if (!this.context || !this.busy || this.prefetched || !job) return;
    const token = this.token;
    this.prefetched = { job, audio: Promise.resolve().then(() =>
      token === this.token ? this.synthesize(this.settings, job.text) : null).catch(() => null) };
  }

  private pump() {
    if (this.busy || this.closed || this.blocked || ((this.ducked || this.muted) && !this.context)) return;
    const job = this.queue.shift();
    if (!job) return;
    const token = this.token;
    this.busy = true;
    setAudioPlaybackActive(this, true);
    if (token !== this.token || this.closed) return;
    let startedAt = 0;
    const notify = (phase: BrowserSpeechReceipt["phase"]) => {
      if (token !== this.token || this.closed) return;
      const { text: _text, ...identity } = job;
      if (phase === "started") {
        if (this.speaking) return;
        this.speaking = true;
        startedAt = performance.now();
        this.receipt({ ...identity, phase });
        return;
      }
      this.speaking = this.busy = false;
      this.clearOutput();
      this.receipt({ ...identity, phase, duration_ms: startedAt ? Math.round(performance.now() - startedAt) : undefined });
      if (phase === "failed") this.cancelTurn(job.turn_id);
      else this.pump();
    };
    try {
      if (this.context) {
        const audio = this.prefetched?.job === job ? this.prefetched.audio : null;
        this.prefetched = null;
        void this.playPCM(job.text, token, notify, audio).catch(() => notify("failed"));
        this.prefetch();
      } else this.playSystem(job.text, notify);
    } catch { notify("failed"); }
  }

  private playSystem(text: string, notify: (phase: BrowserSpeechReceipt["phase"]) => void) {
    if (!systemVoiceSupported()) throw new Error("System TTS unavailable");
    const synth = window.speechSynthesis;
    // Web Speech cannot cancel one queued utterance without canceling its owner.
    if (systemSpeechOwners.has(synth)) throw new Error("System speech is already in use");
    const voices = synth.getVoices();
    const voice = chooseSystemVoice(text, this.settings.systemVoice, this.systemVoiceFilter ? voices.filter(this.systemVoiceFilter) : voices);
    if (this.systemVoiceFilter && !voice) throw new Error("No eligible system voice is available");
    if (synth.paused) synth.resume();
    const utterance = new SpeechSynthesisUtterance(text);
    if (voice) utterance.voice = voice;
    utterance.lang = voice?.lang ?? (/\p{Script=Han}/u.test(text) ? "zh-CN" : "en-US");
    utterance.rate = this.settings.rate;
    const playTimeoutMs = Math.max(45_000, Math.ceil((text.length / Math.max(this.settings.rate, 0.5)) * 600) + 15_000);
    const owner = Symbol();
    let timeout = setTimeout(() => notify("failed"), 20_000);
    this.stop = () => {
      clearTimeout(timeout);
      utterance.onstart = utterance.onend = utterance.onerror = null;
      if (systemSpeechOwners.get(synth) !== owner) return;
      systemSpeechOwners.delete(synth);
      if (synth.speaking || synth.pending || synth.paused) synth.cancel();
      if (synth.paused) synth.resume();
    };
    utterance.onstart = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => notify("failed"), playTimeoutMs);
      notify("started");
    };
    utterance.onend = () => notify("ended");
    utterance.onerror = () => notify("failed");
    systemSpeechOwners.set(synth, owner);
    synth.speak(utterance);
  }

  private async playPCM(text: string, token: number, notify: (phase: BrowserSpeechReceipt["phase"]) => void, ready: Promise<PCM | null> | null) {
    const context = this.context!;
    const audio = ready ? await ready : await this.synthesize(this.settings, text);
    if (token !== this.token || this.closed) return;
    if (context.state !== "running" || !audio?.pcm.length) throw new Error("Audio output is unavailable");
    const buffer = context.createBuffer(1, audio.pcm.length, audio.sampleRate);
    buffer.copyToChannel(audio.pcm, 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gain!);
    const leadMs = this.firstPCM ? 80 : 0;
    this.firstPCM = false;
    const startAt = context.currentTime + leadMs / 1000;
    const timer = setTimeout(() => notify("started"), leadMs);
    source.onended = () => { notify("started"); notify("ended"); };
    this.stop = () => {
      clearTimeout(timer);
      source.onended = null;
      try { source.stop(); } catch { /* Already stopped. */ }
      source.disconnect();
    };
    source.start(startAt);
  }
}
