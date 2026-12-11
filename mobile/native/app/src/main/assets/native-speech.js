/* Web Speech fallback for Android System WebView, backed by the phone's TTS service. */
(() => {
  "use strict";
  if (window !== window.top || !window.LearnGraphSpeech || window.__lgNativeSpeech) return;
  if (window.speechSynthesis && typeof window.SpeechSynthesisUtterance === "function") return;
  const bridge = window.LearnGraphSpeech;
  const page = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let serial = 0;
  let voices = [];
  let queue = [];
  let current = null;
  let paused = false;
  let timer = null;
  const send = (data) => bridge.postMessage(JSON.stringify(data));
  const emit = (target, type, detail = {}) => {
    const event = new Event(type);
    Object.assign(event, detail);
    target.dispatchEvent(event);
    if (typeof target[`on${type}`] === "function") target[`on${type}`](event);
  };

  class Utterance extends EventTarget {
    constructor(text = "") {
      super();
      this.text = String(text);
      this.lang = "";
      this.voice = null;
      this.volume = 1;
      this.rate = 1;
      this.pitch = 1;
    }
  }

  function finish(type, error) {
    if (!current) return;
    const utterance = current.utterance;
    const charIndex = current.offset;
    current = null;
    clearTimeout(timer);
    timer = null;
    emit(utterance, type, { utterance, charIndex, ...(error ? { error } : {}) });
    pump();
  }

  function pump() {
    if (paused || current?.id) return;
    if (!current) {
      const utterance = queue.shift();
      if (!utterance) return;
      current = { utterance, offset: 0, boundary: 0, started: false, id: null, length: 0 };
    }
    const job = current;
    const text = String(job.utterance.text).slice(job.offset);
    if (!text.trim()) { finish("end"); return; }
    // Leave headroom below Android's 4000 UTF-16 input limit, without splitting a surrogate pair.
    let length = Math.min(text.length, 3000);
    if (length < text.length && /[\uD800-\uDBFF]/.test(text[length - 1])) length--;
    job.length = length;
    job.boundary = 0;
    job.id = `${page}-${++serial}`;
    const id = job.id;
    timer = setTimeout(() => {
      if (current?.id !== id) return;
      send({ type: "cancel" });
      finish("error", "synthesis-failed");
    }, Math.max(30_000, length * 1500 / Math.max(0.1, Number(job.utterance.rate) || 1)));
    try {
      send({ type: "speak", id, text: text.slice(0, length), lang: job.utterance.lang,
        voiceURI: job.utterance.voice?.voiceURI || "", rate: job.utterance.rate,
        pitch: job.utterance.pitch, volume: job.utterance.volume });
    } catch { finish("error", "synthesis-unavailable"); }
  }

  const synth = new class extends EventTarget {
    get speaking() { return Boolean(current?.started); }
    get pending() { return queue.length > 0 || Boolean(current && !current.started); }
    get paused() { return paused; }
    getVoices() { return voices.slice(); }
    speak(utterance) {
      if (!(utterance instanceof Utterance)) throw new TypeError("Expected SpeechSynthesisUtterance");
      if (queue.length >= 64 || String(utterance.text).length > 100_000) {
        queueMicrotask(() => emit(utterance, "error", { utterance, error: "text-too-long" }));
        return;
      }
      queue.push(utterance);
      pump();
    }
    cancel() {
      const canceled = current ? [{ utterance: current.utterance, started: current.started }, ...queue.map(utterance => ({ utterance, started: false }))]
        : queue.map(utterance => ({ utterance, started: false }));
      queue = [];
      current = null;
      clearTimeout(timer);
      timer = null;
      send({ type: "cancel" });
      // External lifecycle cancellation must release the web player's active job too.
      queueMicrotask(() => canceled.forEach(({ utterance, started }) => emit(utterance, "error",
        { utterance, error: started ? "interrupted" : "canceled" })));
    }
    pause() {
      if (paused) return;
      paused = true;
      if (current) {
        current.offset += current.boundary;
        current.id = null;
        clearTimeout(timer);
        timer = null;
        send({ type: "cancel" });
        emit(current.utterance, "pause", { utterance: current.utterance, charIndex: current.offset });
      }
    }
    resume() {
      if (!paused) return;
      paused = false;
      if (current) emit(current.utterance, "resume", { utterance: current.utterance, charIndex: current.offset });
      pump();
    }
  };

  bridge.onmessage = ({ data }) => {
    let message;
    try { message = JSON.parse(data); } catch { return; }
    if (message.type === "voices") {
      voices = Array.isArray(message.voices) ? message.voices : [];
      emit(synth, "voiceschanged");
      return;
    }
    if (!current || message.id !== current.id) return;
    if (message.type === "start" && !current.started) {
      current.started = true;
      emit(current.utterance, "start", { utterance: current.utterance, charIndex: current.offset });
    } else if (message.type === "boundary") {
      current.boundary = Math.max(0, Math.min(current.length, Number(message.charIndex) || 0));
      emit(current.utterance, "boundary", { utterance: current.utterance, charIndex: current.offset + current.boundary, name: "word" });
    } else if (message.type === "end") {
      current.offset += current.length;
      current.id = null;
      clearTimeout(timer);
      timer = null;
      if (current.offset >= String(current.utterance.text).length) finish("end");
      else pump();
    } else if (message.type === "error") finish("error", message.error || "synthesis-failed");
  };

  Object.defineProperty(window, "SpeechSynthesisUtterance", { configurable: true, value: Utterance });
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: synth });
  window.__lgNativeSpeech = true;
  window.addEventListener("pagehide", () => synth.cancel());
  document.addEventListener("visibilitychange", () => { if (document.hidden) synth.cancel(); });
  send({ type: "voices" });
})();
