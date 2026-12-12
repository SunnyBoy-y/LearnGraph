export function installReaderPronunciationMock() {
  const localEnglish = { voiceURI: "fixture-en-local", name: "Authored local English", lang: "en-US", localService: true, default: false };
  const remoteEnglish = { voiceURI: "fixture-en-remote", name: "Authored remote English", lang: "en-US", localService: false, default: false };
  const chinese = { voiceURI: "fixture-zh-local", name: "Authored local Chinese", lang: "zh-CN", localService: true, default: true };
  const calls = [];
  let voices = [chinese, remoteEnglish, localEnglish];
  let active = null;
  let canceled = 0;
  class Utterance {
    constructor(text) { this.text = text; }
    onstart = null; onend = null; onerror = null;
  }
  const synth = Object.assign(new EventTarget(), {
    speaking: false, pending: false, paused: false,
    getVoices: () => voices,
    speak(utterance) {
      if (active) throw new Error("The authored pronunciation fixture forbids overlap");
      calls.push({ text: utterance.text, voice: utterance.voice?.voiceURI, lang: utterance.lang, rate: utterance.rate });
      active = utterance;
      this.speaking = true;
      utterance.onstart?.();
    },
    cancel() { canceled++; const previous = active; active = null; this.speaking = this.pending = this.paused = false; previous?.onerror?.(); },
    resume() { this.paused = false; },
    pause() { this.paused = true; },
  });
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: synth });
  Object.defineProperty(window, "SpeechSynthesisUtterance", { configurable: true, value: Utterance });
  window.readerPronunciationFixture = {
    state: () => ({ calls: [...calls], canceled, active: active?.text ?? null }),
    finish() { const previous = active; active = null; synth.speaking = synth.pending = false; previous?.onend?.(); },
    unavailable() { voices = [chinese, remoteEnglish]; synth.dispatchEvent(new Event("voiceschanged")); },
    restore() { voices = [chinese, remoteEnglish, localEnglish]; synth.dispatchEvent(new Event("voiceschanged")); },
  };
}
