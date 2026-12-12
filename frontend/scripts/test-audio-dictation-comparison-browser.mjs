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
const stage = process.env.LEARNGRAPH_DICTATION_COMPARISON_STAGE || "after";
assert.ok(["before", "after"].includes(stage));
const output = join(process.cwd(), "..", "artifacts", "english-dictation-comparison");
await mkdir(output, { recursive: true });
if (stage === "before") {
  const exists = await readFile(join(output, "before.json")).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
  assert.equal(exists, false, "The actual before capture is preserved.");
}
const hashes = {};
for (const path of ["src/lib/audio-dictation-comparison.ts", "src/components/resources/audio-dictation-comparison-view.tsx", "src/components/resources/audio-segment-dictation.tsx", "package.json", "package-lock.json"]) hashes[path] = createHash("sha256").update(await readFile(path)).digest("hex");
const origin = process.env.LEARNGRAPH_TRANSCRIPT_STUDY_URL || "http://127.0.0.1:5339";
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
        await page.goto(`${origin}/scripts/fixtures/audio-transcript-study.html?timed&segmentDictation&provider=missing${dark ? "&dark" : ""}${english ? "&en" : ""}`, { waitUntil: "domcontentloaded" });
        await page.getByRole("heading", { name: "Listening practice.wav", exact: true }).waitFor();
        await page.waitForFunction(() => document.querySelector("audio")?.duration === 12);
        const panel = page.getByRole("region", { name: english ? "Audio transcript" : "音频文稿", exact: true });
        await panel.getByRole("tab", { name: english ? "Segment dictation" : "逐段听写", exact: true }).click();
        return panel.getByRole("region", { name: english ? "Segment dictation" : "逐段听写", exact: true });
      };
      let practice = await open();
      let draft = practice.getByRole("textbox", { name: "本段听写", exact: true });
      const source = "The library opens at nine.";
      const writing = "The library open at nine";
      await draft.fill(writing);
      const suffix = `${width}-${dark ? "dark" : "light"}`;
      if (stage === "before") {
        assert.equal(await practice.getByRole("button", { name: "对照草稿", exact: true }).count(), 0);
        await practice.getByRole("button", { name: "查看本段参考", exact: true }).click();
        await practice.scrollIntoViewIfNeeded();
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: join(output, `before-${suffix}.png`), animations: "disabled" });
        results.push({ width, dark, draft: writing, reference: source });
        await page.close(); continue;
      }
      const before = JSON.parse(await readFile(join(output, "before.json"), "utf8"));
      assert.equal(before.results.find(item => item.width === width && item.dark === dark).draft, writing);
      const compare = () => practice.getByRole("button", { name: "对照草稿", exact: true });
      const comparison = () => practice.getByRole("region", { name: "听写文本对照", exact: true });
      assert.equal(await comparison().count(), 0);
      await compare().click();
      assert.equal(await practice.getByRole("region", { name: "本次对照草稿", exact: true }).textContent(), writing);
      const reference = practice.getByRole("region", { name: "本段 ASR 参考", exact: true });
      assert.equal(await reference.textContent(), source);
      assert.equal(await reference.evaluate(element => { const range = document.createRange(); range.selectNodeContents(element); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); const text = selection.toString(); selection.removeAllRanges(); return text; }), source);
      assert.equal(await draft.inputValue(), writing);
      assert.equal(await page.locator("audio").evaluate(element => element.paused), true);
      await comparison().scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `after-${suffix}.png`), animations: "disabled" });
      await draft.fill("Edited writing");
      assert.equal(await comparison().count(), 0);
      await draft.fill(writing);
      assert.equal(await comparison().count(), 0, "Returning to old input must not restore an old comparison");
      await page.getByRole("combobox", { name: "播放速度", exact: true }).click();
      await page.getByRole("option", { name: "1.5x", exact: true }).click();
      await practice.getByRole("button", { name: "复听本段", exact: true }).click();
      await page.waitForFunction(() => { const audio = document.querySelector("audio"); return audio && !audio.paused && audio.currentTime > 0.7; });
      const volume = await page.locator("audio").evaluate(element => element.volume);
      await compare().click();
      assert.equal(await page.locator("audio").evaluate(element => element.paused), false);
      assert.equal(await page.locator("audio").evaluate(element => element.playbackRate), 1.5);
      assert.equal(await page.locator("audio").evaluate(element => element.volume), volume);
      assert.equal(await page.getByRole("button", { name: "区间循环", exact: true }).getAttribute("aria-pressed"), "true");
      await practice.getByRole("button", { name: "隐藏本段参考", exact: true }).click();
      assert.equal(await comparison().count(), 0);
      assert.equal(await reference.count(), 0);
      await practice.getByRole("button", { name: "下一段听写", exact: true }).click();
      assert.equal(await page.locator("audio").evaluate(element => element.paused), true);
      assert.equal(await draft.inputValue(), "");
      await practice.getByRole("button", { name: "上一段听写", exact: true }).click();
      assert.equal(await draft.inputValue(), writing);
      assert.equal(await comparison().count(), 0);
      await draft.fill("x".repeat(4001));
      assert.equal(await compare().isDisabled(), true);
      assert.equal((await draft.inputValue()).length, 4001);
      await practice.getByRole("button", { name: "查看本段参考", exact: true }).click();
      assert.equal(await reference.textContent(), source);
      await draft.fill(source);
      await compare().click();
      assert.equal(await comparison().locator("[data-dictation-difference]").count(), 0);
      const fit = await practice.evaluate(element => ({ overflowX: document.documentElement.scrollWidth > innerWidth, contentFits: element.scrollWidth <= element.clientWidth + 1, controlsFit: [...element.querySelectorAll("button,textarea")].every(control => { const bounds = control.getBoundingClientRect(); return bounds.left >= 0 && bounds.right <= innerWidth + 1; }) }));
      assert.deepEqual(fit, { overflowX: false, contentFits: true, controlsFit: true });
      await page.setViewportSize({ width, height: 520 });
      await comparison().scrollIntoViewIfNeeded();
      assert.equal(await comparison().evaluate(element => element.scrollWidth <= element.clientWidth + 1), true);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.transcriptionWrites), "0");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.otherWrites), "0");
      await page.setViewportSize({ width, height: 1000 });
      await page.getByRole("link", { name: "Other audio", exact: true }).click();
      await page.getByRole("heading", { name: "Second listening.wav", exact: true }).waitFor();
      await page.getByRole("region", { name: "音频文稿", exact: true }).getByRole("tab", { name: "逐段听写", exact: true }).click();
      await practice.waitFor();
      assert.equal(await draft.inputValue(), "");
      assert.equal(await comparison().count(), 0);
      practice = await open(true);
      draft = practice.getByRole("textbox", { name: "My segment dictation", exact: true });
      await draft.fill("Independent English draft");
      await practice.getByRole("button", { name: "Compare draft", exact: true }).click();
      assert.equal(await practice.getByRole("region", { name: "Compared draft", exact: true }).textContent(), "Independent English draft");
      assert.deepEqual(errors, []);
      const result = { width, dark, explicitRevealOnly: true, bothRawTextsAndSelectionCopyPreserved: true, editsInvalidateWithoutResurrection: true, realRepeatRateVolumePreserved: true, navigationHidesReference: true, longDraftNotTruncated: true, equalityNotGraded: true, differentFileIsolated: true, noProviderRequiredOrWrites: true, englishControls: true, compactFits: true, fit, errors };
      results.push(result); console.log(JSON.stringify(result));
      await page.close();
    }
  }
  await writeFile(join(output, `${stage}.json`), JSON.stringify({ stage, hashes, results }, null, 2));
} catch (error) {
  if (activePage && !activePage.isClosed()) { console.error(await activePage.locator("body").innerText()); await activePage.screenshot({ path: join(output, "failure.png") }); }
  throw error;
} finally { await browser.close(); }
