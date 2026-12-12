import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-segment-dictation");
await mkdir(output, { recursive: true });
const origin = process.env.LEARNGRAPH_TRANSCRIPT_STUDY_URL || "http://127.0.0.1:5339";
const url = `${origin}/scripts/fixtures/audio-transcript-study.html`;
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
let activePage;
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    activePage = page;
    page.setDefaultTimeout(45000);
    const errors = [];
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    const audio = page.locator("audio");
    const panel = page.getByRole("region", { name: "音频文稿", exact: true });
    const practice = panel.getByRole("region", { name: "逐段听写", exact: true });
    const draft = practice.getByRole("textbox", { name: "本段听写", exact: true });
    const open = async query => {
      await page.goto(`${url}?${query}`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Listening practice.wav", exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector("audio")?.duration === 12);
    };
    const enter = () => panel.getByRole("tab", { name: "逐段听写", exact: true }).click();
    const repeat = () => practice.getByRole("button", { name: "复听本段", exact: true }).click();
    const next = () => practice.getByRole("button", { name: "下一段听写", exact: true }).click();
    const previous = () => practice.getByRole("button", { name: "上一段听写", exact: true }).click();
    for (const dark of [false, true]) {
      const theme = dark ? "dark&" : "";
      await open(`${theme}timed&segmentDictation&beforeDictation`);
      await page.screenshot({ path: join(output, `before-${width}-${dark ? "dark" : "light"}.png`), animations: "disabled" });
      await open(`${theme}timed&segmentDictation`);
      await page.screenshot({ path: join(output, `after-${width}-${dark ? "dark" : "light"}.png`), animations: "disabled" });
      assert.equal(await audio.evaluate(element => element.paused), true);
      await panel.getByRole("tab", { name: "盲听", exact: true }).click();
      await panel.getByRole("textbox", { name: "我的听写", exact: true }).fill("Whole-audio independent draft.");
      await enter();
      assert.equal(await audio.evaluate(element => element.paused), true, "entering must not autoplay");
      assert.equal(await practice.getByText("The library opens at nine.", { exact: true }).count(), 0);
      assert.equal(await panel.locator("[data-audio-timeline]").count(), 0);
      await draft.fill("My first segment answer.");
      await page.getByRole("combobox", { name: "播放速度", exact: true }).click();
      await page.getByRole("option", { name: "1.5x", exact: true }).click();
      await repeat();
      await page.waitForFunction(() => { const media = document.querySelector("audio"); return media && !media.paused && !media.seeking && media.currentTime > 0.7; });
      assert.equal(await audio.evaluate(element => element.playbackRate), 1.5);
      await practice.getByRole("button", { name: "查看本段参考", exact: true }).click();
      await practice.getByRole("region", { name: "本段 ASR 参考", exact: true }).getByText("The library opens at nine.", { exact: true }).waitFor();
      await next();
      assert.equal(await audio.evaluate(element => element.paused), true, "changing segments must stop only the owned repeat");
      assert.equal(await draft.inputValue(), "");
      assert.equal(await practice.getByRole("region", { name: "本段 ASR 参考", exact: true }).count(), 0);
      await practice.getByRole("button", { name: "定位本段", exact: true }).click();
      assert.ok(Math.abs(await audio.evaluate(element => element.currentTime) - 2.2) < 0.03);
      assert.equal(await audio.evaluate(element => element.paused), true);
      await draft.fill("My second segment answer.");
      await previous();
      assert.equal(await draft.inputValue(), "My first segment answer.");
      await next();
      assert.equal(await draft.inputValue(), "My second segment answer.");
      await repeat();
      await page.getByRole("button", { name: "Pause previews", exact: true }).click();
      assert.equal(await practice.getByRole("button", { name: "复听本段", exact: true }).isDisabled(), true);
      await practice.getByRole("button", { name: "停止本段复听", exact: true }).click();
      await page.getByRole("button", { name: "Resume previews", exact: true }).click();
      assert.equal(await audio.evaluate(element => element.paused), true, "global resume must not resurrect explicitly stopped media");
      await repeat();
      await next();
      assert.equal(await practice.getByRole("button", { name: "复听本段", exact: true }).isDisabled(), true);
      assert.equal(await practice.getByRole("button", { name: "定位本段", exact: true }).isEnabled(), true);
      await previous(); await previous();
      await repeat();
      await page.getByRole("button", { name: "区间循环", exact: true }).click();
      await page.getByRole("button", { name: "区间循环", exact: true }).click();
      await panel.getByRole("tab", { name: "文稿", exact: true }).click();
      assert.equal(await audio.evaluate(element => element.paused), false, "exiting must not stop a manually reclaimed range");
      await page.getByRole("button", { name: "暂停", exact: true }).click();
      await panel.getByRole("tab", { name: "盲听", exact: true }).click();
      assert.equal(await panel.getByRole("textbox", { name: "我的听写", exact: true }).inputValue(), "Whole-audio independent draft.");
      await enter();
      assert.equal(await draft.inputValue(), "My first segment answer.");
      const fit = await practice.evaluate(element => ({ overflowX: document.documentElement.scrollWidth > innerWidth, contentFits: element.scrollWidth <= element.clientWidth + 1, controlsInside: [...element.querySelectorAll("button,textarea")].every(control => { const rect = control.getBoundingClientRect(); return rect.left >= 0 && rect.right <= innerWidth + 1; }) }));
      assert.deepEqual(fit, { overflowX: false, contentFits: true, controlsInside: true });
      await page.screenshot({ path: join(output, `dictation-${width}-${dark ? "dark" : "light"}.png`), animations: "disabled" });
      await page.getByRole("link", { name: "Other audio", exact: true }).click();
      await page.getByRole("heading", { name: "Second listening.wav", exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector("audio")?.duration === 12);
      await enter();
      assert.equal(await draft.inputValue(), "");
      assert.equal(await audio.evaluate(element => element.paused), true);
      await repeat();
      await page.waitForFunction(() => { const media = document.querySelector("audio"); return media && !media.paused && media.currentTime > 1.1; });
      await practice.getByRole("button", { name: "停止本段复听", exact: true }).click();
      assert.equal(await audio.evaluate(element => element.paused), true);
      await repeat();
      await page.waitForFunction(() => { const media = document.querySelector("audio"); return media && !media.paused && !media.seeking; });
      await audio.evaluate(element => { window.lastDictationAudio = element; });
      await page.getByRole("link", { name: "Close audio preview", exact: true }).click();
      await page.getByTestId("audio-preview-closed").waitFor();
      assert.equal(await page.evaluate(() => window.lastDictationAudio.paused), true, "unmount must stop the exact previous media element");
      assert.deepEqual(await page.evaluate(() => [document.documentElement.dataset.transcriptionWrites, document.documentElement.dataset.otherWrites]), ["0", "0"]);
      assert.deepEqual(errors, []);
      const result = { width, dark, explicitNativePlayback: true, locateWithoutAutoplay: true, separateDraftsRetained: true, referenceHiddenUntilRevealed: true, scopedRepeatRelease: true, manualTakeoverPreserved: true, stoppedMediaNotGloballyResumed: true, sourceBoundary: true, unmountStopsExactMedia: true, shortSegmentsNotStretched: true, apiWrites: 0, fit, errors: [...errors] };
      results.push(result);
      console.log(JSON.stringify(result));
    }
    await open("timed&segmentDictation&en&provider=missing");
    const english = page.getByRole("region", { name: "Audio transcript", exact: true });
    await english.getByRole("tab", { name: "Segment dictation", exact: true }).click();
    await english.getByRole("textbox", { name: "My segment dictation", exact: true }).fill("No provider needed for cached material.");
    await english.getByRole("button", { name: "Repeat this segment", exact: true }).click();
    assert.equal(await audio.evaluate(element => element.paused), false);
    await page.screenshot({ path: join(output, `english-${width}.png`), animations: "disabled" });
    await open("timed&badRange");
    await enter();
    assert.equal(await practice.getByRole("button", { name: "定位本段", exact: true }).isDisabled(), true);
    for (const query of ["", "timed&badTimeline"]) {
      await open(query);
      assert.equal(await panel.getByRole("tab", { name: "逐段听写", exact: true }).count(), 0);
    }
    assert.deepEqual(errors, []);
    results.push({ width, englishControls: true, noProviderRequiredForSavedSegments: true, invalidRangeDisabled: true, legacyAndUnknownTimingNotInvented: true });
    await page.close();
  }
  await writeFile(join(output, "verification.json"), JSON.stringify(results, null, 2));
} catch (error) {
  if (activePage && !activePage.isClosed()) {
    await activePage.screenshot({ path: join(output, "failure.png") });
    console.error(await activePage.locator("body").innerText());
  }
  throw error;
} finally { await browser.close(); }
