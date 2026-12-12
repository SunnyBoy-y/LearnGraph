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
const stage = process.env.LEARNGRAPH_PRONUNCIATION_STAGE || "after";
assert.ok(["before", "after"].includes(stage));
const output = join(process.cwd(), "..", "artifacts", "english-local-pronunciation");
await mkdir(output, { recursive: true });
if (stage === "before") {
  const exists = await readFile(join(output, "before.json")).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
  assert.equal(exists, false, "The actual before capture already exists.");
}
const sourceHash = createHash("sha256").update(await readFile("src/features/resources/reader-vocabulary-review.tsx")).digest("hex");
const hashes = {};
for (const path of ["src/features/resources/reader-vocabulary-review.tsx", "src/features/resources/reader-pronunciation.ts", "src/features/resources/reader-pronunciation-control.tsx", "src/lib/audio-playback-activity.ts", "src/features/voice/voice-browser-tts.ts", "src/features/voice/voice-session-controller.tsx", "scripts/fixtures/english-reading.tsx", "scripts/fixtures/reader-pronunciation-mock.mjs"]) {
  hashes[path] = createHash("sha256").update(await readFile(path)).digest("hex");
}
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5340";
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
let activePage;
try {
  for (const width of [1440, 390, 320]) {
    for (const dark of [false, true]) {
      const page = await browser.newPage({ viewport: { width, height: 1000 } });
      activePage = page;
      page.setDefaultTimeout(45000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      const open = async (english = false) => {
        await page.goto(`${origin}/scripts/fixtures/english-reading.html?localVocabulary&pronunciationFixture${dark ? "&dark" : ""}${english ? "&en&noProviders" : ""}`, { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: english ? "Local vocabulary" : "本机词句", exact: true }).click();
        await page.getByRole("dialog", { name: english ? "Local vocabulary" : "本机词句", exact: true }).getByRole("button", { name: english ? "Vocabulary self-review" : "词句自测", exact: true }).click();
        const review = page.getByRole("dialog", { name: english ? "Vocabulary self-review" : "词句自测", exact: true });
        await review.waitFor();
        await page.evaluate(() => document.fonts.ready);
        return review;
      };
      let review = await open();
      const stored = () => page.evaluate(() => ["english-reading", "english-reading-second"].map(id => localStorage.getItem("lg:pdf-marks:" + JSON.stringify(["local", "preview", id]))));
      const original = await stored();
      const datasetHash = createHash("sha256").update(JSON.stringify(original)).digest("hex");
      const suffix = `${width}-${dark ? "dark" : "light"}`;
      if (stage === "before") {
        assert.equal(await review.getByRole("button", { name: "本机英语朗读", exact: true }).count(), 0);
        await page.screenshot({ path: join(output, `before-${suffix}.png`), animations: "disabled" });
        results.push({ width, dark, datasetHash });
        await page.close(); continue;
      }
      const before = JSON.parse(await readFile(join(output, "before.json"), "utf8"));
      assert.equal(datasetHash, before.results.find(item => item.width === width && item.dark === dark).datasetHash);
      const speech = () => review.getByRole("button", { name: "本机英语朗读", exact: true });
      const stop = () => review.getByRole("button", { name: "停止本机朗读", exact: true });
      const state = () => page.evaluate(() => window.readerPronunciationFixture.state());
      assert.deepEqual((await state()).calls, []);
      await page.screenshot({ path: join(output, `after-${suffix}.png`), animations: "disabled" });
      await speech().click();
      assert.deepEqual((await state()).calls[0], { text: "bank", voice: "fixture-en-local", lang: "en-US", rate: 0.9 });
      await stop().click();
      await speech().click();
      await page.evaluate(async () => {
        const { BrowserTTSPlayback } = await import("/src/features/voice/voice-browser-tts.ts");
        const { defaultVoiceTTS } = await import("/src/features/voice/voice-tts-settings.ts");
        window.otherPronunciationPlayer = new BrowserTTSPlayback({ ...defaultVoiceTTS, engine: "browser-native" }, () => {});
        window.otherPronunciationPlayer.accept({ action: "speak", generation_id: 0, turn_id: "higher-priority", sentence_seq: 1, text: "Other fixture speech" });
      });
      assert.equal((await state()).active, "Other fixture speech");
      assert.equal(await speech().isDisabled(), true);
      const callsBeforeRelease = (await state()).calls.length;
      await page.evaluate(() => window.otherPronunciationPlayer.close());
      assert.equal((await state()).calls.length, callsBeforeRelease);
      await speech().click();
      await page.evaluate(async () => {
        const bytes = new ArrayBuffer(44 + 8000 * 4 * 2);
        const view = new DataView(bytes);
        const word = (offset, value) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
        word(0, "RIFF"); view.setUint32(4, bytes.byteLength - 8, true); word(8, "WAVEfmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); word(36, "data"); view.setUint32(40, bytes.byteLength - 44, true);
        const audio = document.createElement("audio");
        audio.id = "pronunciation-media-probe"; audio.src = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
        audio.volume = 0.4; audio.playbackRate = 1.25; audio.loop = true;
        document.body.append(audio);
        await audio.play();
      });
      await page.waitForFunction(() => document.getElementById("pronunciation-media-probe").currentTime > 0.05);
      assert.equal((await state()).active, null);
      assert.deepEqual(await page.evaluate(() => { const audio = document.getElementById("pronunciation-media-probe"); return { paused: audio.paused, loop: audio.loop, rate: audio.playbackRate, volume: audio.volume }; }), { paused: false, loop: true, rate: 1.25, volume: 0.4 });
      await page.evaluate(() => { const audio = document.getElementById("pronunciation-media-probe"); audio.pause(); URL.revokeObjectURL(audio.src); audio.remove(); });
      await speech().click();
      await review.getByRole("tab", { name: "拼写回忆", exact: true }).click();
      assert.equal((await state()).active, null);
      assert.equal(await speech().count(), 0);
      await review.getByRole("tab", { name: "语境填空", exact: true }).click();
      assert.equal(await speech().count(), 0);
      await review.getByRole("tab", { name: "词义回忆", exact: true }).click();
      await page.evaluate(() => window.readerPronunciationFixture.unavailable());
      assert.equal(await speech().isDisabled(), true);
      await page.evaluate(() => window.readerPronunciationFixture.restore());
      await speech().click();
      await review.getByRole("button", { name: "下一条词句", exact: true }).click();
      assert.equal((await state()).active, null);
      await speech().click();
      assert.equal((await state()).calls.at(-1).text, "kept walking");
      await page.keyboard.press("Escape");
      assert.equal((await state()).active, null);
      assert.deepEqual(await stored(), original);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingModelRequests), "0");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingSessionCreates), "0");
      review = await open(true);
      await review.getByRole("button", { name: "Read with a local English voice", exact: true }).click();
      await review.getByRole("button", { name: "Stop local reading", exact: true }).click();
      const fit = await review.evaluate(element => { const bounds = element.getBoundingClientRect(); return { overflowX: document.documentElement.scrollWidth > innerWidth, inside: bounds.left >= 0 && bounds.right <= innerWidth + 1 && bounds.top >= 0 && bounds.bottom <= innerHeight + 1, contentFits: element.scrollWidth <= element.clientWidth + 1 }; });
      assert.deepEqual(fit, { overflowX: false, inside: true, contentFits: true });
      await page.setViewportSize({ width, height: 520 });
      await review.locator("[data-reader-pronunciation]").scrollIntoViewIfNeeded();
      assert.equal(await review.evaluate(element => { const bounds = element.getBoundingClientRect(); return bounds.top >= 0 && bounds.bottom <= innerHeight + 1 && element.scrollWidth <= element.clientWidth + 1; }), true);
      assert.deepEqual(errors, []);
      const result = { width, dark, datasetHash, clickOnlyLocalEnglish: true, higherPrioritySpeechPreemptsOnlyLocalReading: true, realSilentHtmlMediaPreserved: true, noAutomaticResume: true, hiddenRecallModesSilent: true, voiceEligibilityRequired: true, navigationAndCloseStop: true, notesUnchanged: true, noModelOrSessionCalls: true, englishControls: true, compactViewportFits: true, fit, errors };
      results.push(result);
      console.log(JSON.stringify(result));
      await page.close();
    }
  }
  let nativeDevice;
  if (stage === "after") {
    const page = await browser.newPage();
    await page.goto(`${origin}/scripts/fixtures/english-reading.html?localVocabulary`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "本机词句", exact: true }).click();
    await page.getByRole("dialog", { name: "本机词句", exact: true }).getByRole("button", { name: "词句自测", exact: true }).click();
    nativeDevice = await page.evaluate(async () => {
      const api = typeof SpeechSynthesisUtterance === "function" && Boolean(window.speechSynthesis);
      const synth = api ? window.speechSynthesis : null;
      if (synth && !synth.getVoices().length) await new Promise(resolve => {
        const done = () => { clearTimeout(timer); synth.removeEventListener("voiceschanged", done); resolve(); };
        const timer = setTimeout(done, 1000);
        synth.addEventListener("voiceschanged", done);
      });
      return { apiReported: api, localEnglishVoicesReported: synth?.getVoices().filter(voice => voice.localService && /^en(?:-|$)/i.test(voice.lang)).length ?? 0, buttonDisabled: document.querySelector('[aria-label="本机英语朗读"]').disabled, speechAttempted: false };
    });
    if (!nativeDevice.localEnglishVoicesReported) assert.equal(nativeDevice.buttonDisabled, true);
    console.log(JSON.stringify({ nativeDevice }));
    await page.close();
  }
  await writeFile(join(output, `${stage}.json`), JSON.stringify({ stage, sourceHash, hashes, nativeDevice, results }, null, 2));
} catch (error) {
  if (activePage && !activePage.isClosed()) { console.error(await activePage.locator("body").innerText()); await activePage.screenshot({ path: join(output, "failure.png") }); }
  throw error;
} finally { await browser.close(); }
