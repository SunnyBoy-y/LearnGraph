import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5340";
const output = join(process.cwd(), "..", "artifacts", "english-pronunciation-audit");
await mkdir(output, { recursive: true });
const stage = process.env.LEARNGRAPH_PRONUNCIATION_PROBE_STAGE || "after";
assert.ok(["before", "after"].includes(stage));
if (stage === "before") {
  const exists = await readFile(join(output, "before.json")).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
  assert.equal(exists, false, "The measured before probe already exists and will not be overwritten.");
}
const sourceHashes = {};
for (const path of ["src/features/voice/voice-browser-tts.ts", "src/features/voice/voice-tts-settings.ts", "src/features/settings/voice-tts-settings-panel.tsx", "src/lib/preview-pause-controller.ts", "src/api/voice.ts"]) {
  sourceHashes[path] = createHash("sha256").update(await readFile(path)).digest("hex");
}
const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
  const page = await browser.newPage();
  const errors = [];
  const rejectedOrigins = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    rejectedOrigins.push(url.origin);
    return route.abort("blockedbyclient");
  });
  await page.goto(`${origin}/scripts/fixtures/english-reading.html?localVocabulary`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "资料库", exact: true }).waitFor();
  const result = await page.evaluate(async () => {
    const { BrowserTTSPlayback, chooseSystemVoice } = await import("/src/features/voice/voice-browser-tts.ts");
    const { defaultVoiceTTS } = await import("/src/features/voice/voice-tts-settings.ts");
    const stored = () => ["english-reading", "english-reading-second"].map(id => localStorage.getItem("lg:pdf-marks:" + JSON.stringify(["local", "preview", id])));
    const originalNotes = stored();
    const synthDescriptor = Object.getOwnPropertyDescriptor(window, "speechSynthesis");
    const utteranceDescriptor = Object.getOwnPropertyDescriptor(window, "SpeechSynthesisUtterance");
    const receipts = [];
    const canceledTexts = [];
    const voices = [
      { voiceURI: "probe-english-local", name: "Authored English fixture", lang: "en-US", localService: true, default: false },
      { voiceURI: "probe-chinese-selected", name: "Authored Chinese fixture", lang: "zh-CN", localService: true, default: false },
    ];
    let active = null;
    let queue = [];
    let cancelCalls = 0;
    const synth = {
      speaking: false, pending: false, paused: false,
      getVoices: () => voices,
      speak(utterance) {
        if (active) { queue.push(utterance); this.pending = true; return; }
        active = utterance;
        this.speaking = true;
        utterance.onstart?.();
      },
      cancel() {
        cancelCalls++;
        const canceled = [active, ...queue].filter(Boolean);
        canceledTexts.push(...canceled.map(item => item.text));
        active = null;
        queue = [];
        this.speaking = this.pending = this.paused = false;
        canceled.forEach(item => item.onerror?.({ error: "canceled" }));
      },
      pause() { this.paused = true; },
      resume() { this.paused = false; },
    };
    class FixtureUtterance {
      constructor(text) { this.text = text; }
      onstart = null;
      onend = null;
      onerror = null;
    }
    let existing;
    let candidate;
    try {
      Object.defineProperty(window, "speechSynthesis", { configurable: true, value: synth });
      Object.defineProperty(window, "SpeechSynthesisUtterance", { configurable: true, value: FixtureUtterance });
      const settings = { ...defaultVoiceTTS, engine: "browser-native", systemVoice: voices[0].voiceURI };
      existing = new BrowserTTSPlayback(settings, receipt => receipts.push({ owner: "existing", ...receipt }));
      candidate = new BrowserTTSPlayback(settings, receipt => receipts.push({ owner: "candidate", ...receipt }));
      existing.accept({ action: "speak", generation_id: 0, turn_id: "existing-voice", sentence_seq: 1, text: "An existing authored voice reply." });
      candidate.accept({ action: "speak", generation_id: 0, turn_id: "candidate-vocabulary", sentence_seq: 1, text: "bank" });
      const beforeCandidateClose = { activeText: active?.text, pendingTexts: queue.map(item => item.text), existingActive: existing.active, candidateActive: candidate.active, cancelCalls };
      candidate.close();
      const afterCandidateClose = { activeText: active?.text ?? null, pendingTexts: queue.map(item => item.text), existingActive: existing.active, cancelCalls };
      const selectedVoice = chooseSystemVoice("bank", voices[1].voiceURI, voices);
      return {
        beforeCandidateClose, afterCandidateClose, canceledTexts: [...canceledTexts], receipts: [...receipts],
        existingPlaybackInterrupted: canceledTexts.includes("An existing authored voice reply.") && receipts.some(item => item.owner === "existing" && item.phase === "failed"),
        explicitlySelectedVoiceLanguage: selectedVoice?.lang,
        originalNotes: originalNotes.every((raw, index) => raw === stored()[index]),
        modelRequests: document.documentElement.dataset.readingModelRequests,
        sessionCreates: document.documentElement.dataset.readingSessionCreates,
      };
    } finally {
      candidate?.close();
      existing?.close();
      if (synthDescriptor) Object.defineProperty(window, "speechSynthesis", synthDescriptor); else delete window.speechSynthesis;
      if (utteranceDescriptor) Object.defineProperty(window, "SpeechSynthesisUtterance", utteranceDescriptor); else delete window.SpeechSynthesisUtterance;
    }
  });
  assert.deepEqual(result.beforeCandidateClose, { activeText: "An existing authored voice reply.", pendingTexts: stage === "before" ? ["bank"] : [], existingActive: true, candidateActive: false, cancelCalls: 0 });
  assert.equal(result.afterCandidateClose.cancelCalls, stage === "before" ? 1 : 0);
  assert.equal(result.afterCandidateClose.activeText, stage === "before" ? null : "An existing authored voice reply.");
  assert.deepEqual(result.afterCandidateClose.pendingTexts, []);
  assert.equal(result.existingPlaybackInterrupted, stage === "before");
  if (stage === "after") assert.ok(result.receipts.some(item => item.owner === "candidate" && item.phase === "failed"));
  assert.equal(result.explicitlySelectedVoiceLanguage, "zh-CN");
  assert.equal(result.originalNotes, true);
  assert.equal(result.modelRequests, "0");
  assert.equal(result.sessionCreates, "0");
  assert.deepEqual(errors, []);
  assert.deepEqual(rejectedOrigins, []);
  const report = { stage, browser: browser.version(), sourceHashes, kind: "Isolated contract probe using the actual LearnGraph class and an authored mock Web Speech queue. No native audio or learning-quality measurement.", conclusion: stage === "before" ? "A second browser-native instance can cancel an existing instance." : "Competing native instances now fail without enqueueing or canceling the owner. Vocabulary integration still needs cross-engine/media coordination and voice eligibility; it is not enabled by this fix.", result, errors, rejectedOrigins };
  await writeFile(join(output, `${stage}.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { await browser.close(); }
