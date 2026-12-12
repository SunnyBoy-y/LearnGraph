import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-audio-timeline");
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
    const panel = page.getByRole("region", { name: "音频文稿", exact: true });
    const audio = page.locator("audio");
    const open = async query => {
      await page.goto(`${url}?${query}`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Listening practice.wav", exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector("audio")?.duration === 12);
    };
    const expand = () => panel.locator("[data-audio-timeline] > summary").click();
    for (const dark of [false, true]) {
      const theme = dark ? "dark&" : "";
      await open(`${theme}timed&beforeTimeline`);
      await page.screenshot({ path: join(output, `before-${width}-${dark ? "dark" : "light"}.png`) });
      await open(`${theme}timed`);
      await expand();
      assert.equal(await panel.getByRole("button", { name: "复听第 3 段", exact: true }).isDisabled(), true, "short segments must not be stretched");
      await panel.getByRole("button", { name: "定位第 1 段", exact: true }).click();
      assert.equal(await audio.evaluate(element => element.paused), true, "locating must not autoplay");
      assert.ok(Math.abs(await audio.evaluate(element => element.currentTime) - 0.5) < 0.03);
      await page.getByRole("combobox", { name: "播放速度", exact: true }).click();
      await page.getByRole("option", { name: "1.5x", exact: true }).click();
      await audio.evaluate(element => {
        element.dataset.rewinds = "0";
        element.addEventListener("seeking", () => {
          if (Math.abs(element.currentTime - 0.5) < 0.08) element.dataset.rewinds = String(Number(element.dataset.rewinds) + 1);
        });
      });
      await panel.getByRole("button", { name: "复听第 1 段", exact: true }).click();
      await page.waitForFunction(() => Number(document.querySelector("audio")?.dataset.rewinds) >= 3);
      assert.equal(await audio.evaluate(element => element.playbackRate), 1.5);
      assert.equal(await page.getByRole("button", { name: "区间循环", exact: true }).getAttribute("aria-pressed"), "true");
      await page.waitForFunction(() => document.querySelector('[data-audio-segment="1"]')?.getAttribute("aria-current") === "true");
      const geometry = await panel.locator("[data-audio-timeline]").evaluate(element => {
        const box = element.getBoundingClientRect();
        return { overflowX: document.documentElement.scrollWidth > innerWidth, contentsFit: element.scrollWidth <= element.clientWidth + 1, controlsInside: [...element.querySelectorAll("button")].every(control => { const rect = control.getBoundingClientRect(); return rect.left >= box.left - 1 && rect.right <= box.right + 1; }) };
      });
      assert.deepEqual(geometry, { overflowX: false, contentsFit: true, controlsInside: true });
      await page.screenshot({ path: join(output, `repeat-${width}-${dark ? "dark" : "light"}.png`) });
      await page.getByRole("button", { name: "Pause previews", exact: true }).click();
      assert.equal(await audio.evaluate(element => element.paused), true);
      assert.equal(await panel.getByRole("button", { name: "复听第 2 段", exact: true }).isDisabled(), true);
      const held = await audio.evaluate(element => element.currentTime);
      await page.waitForTimeout(250);
      assert.equal(await audio.evaluate(element => element.currentTime), held, "global pause must hold the current segment");
      await page.getByRole("button", { name: "Resume previews", exact: true }).click();
      await panel.getByRole("button", { name: "定位第 2 段", exact: true }).click();
      assert.equal(await page.getByRole("button", { name: "区间循环", exact: true }).getAttribute("aria-pressed"), "false", "an outside locate exits the prior range");
      await panel.getByRole("button", { name: "复听第 2 段", exact: true }).click();
      assert.ok((await page.getByRole("button", { name: "设为起点 A", exact: true }).textContent()).includes("0:02.2"));
      assert.ok((await page.getByRole("button", { name: "设为终点 B", exact: true }).textContent()).includes("0:04.3"));
      await panel.getByRole("tab", { name: "盲听", exact: true }).click();
      assert.equal(await panel.locator("[data-audio-timeline]").count(), 0, "blind mode must remove timeline text");
      assert.equal(await audio.evaluate(element => element.paused), false, "switching to blind listening keeps the requested audio playing");
      const draft = panel.getByRole("textbox", { name: "我的听写", exact: true });
      await draft.fill("My own listening answer.");
      await panel.getByRole("button", { name: "核对文稿", exact: true }).click();
      await expand();
      assert.equal(await draft.inputValue(), "My own listening answer.");
      await page.screenshot({ path: join(output, `checked-${width}-${dark ? "dark" : "light"}.png`) });
      await panel.getByRole("button", { name: "继续盲听", exact: true }).click();
      assert.equal(await panel.locator("[data-audio-timeline]").count(), 0);
      await page.getByRole("link", { name: "Other audio", exact: true }).click();
      await page.getByRole("heading", { name: "Second listening.wav", exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector("audio")?.duration === 12);
      assert.equal(await audio.evaluate(element => element.paused), true, "a different source must not inherit playback");
      assert.equal(await page.getByRole("button", { name: "区间循环", exact: true }).isDisabled(), true);
      await expand();
      await panel.getByRole("button", { name: "复听第 1 段", exact: true }).click();
      await page.waitForFunction(() => {
        const element = document.querySelector("audio");
        return element && !element.paused && !element.seeking && element.currentTime > 1.1;
      });
      const writes = await page.evaluate(() => [document.documentElement.dataset.transcriptionWrites, document.documentElement.dataset.otherWrites]);
      assert.deepEqual(writes, ["0", "0"]);
      const result = { width, dark, nativeRepeatAt1_5x: true, locateWithoutAutoplay: true, respectsGlobalPause: true, blindReferenceBoundary: true, sourceBoundary: true, shortSegmentsNotStretched: true, apiWrites: 0, ...geometry, errors: [...errors] };
      results.push(result);
      console.log(JSON.stringify(result));
    }
    await open("timed&en");
    const english = page.getByRole("region", { name: "Audio transcript", exact: true });
    await english.locator("[data-audio-timeline] > summary").click();
    await english.getByRole("button", { name: "Locate segment 1", exact: true }).click();
    assert.equal(await audio.evaluate(element => element.paused), true);
    await open("timed&provider=missing");
    await expand();
    await panel.getByRole("button", { name: "复听第 1 段", exact: true }).click();
    assert.equal(await audio.evaluate(element => element.paused), false);
    await open("timed&badRange");
    await expand();
    assert.equal(await panel.getByRole("button", { name: "定位第 1 段", exact: true }).isDisabled(), true);
    await panel.getByText("部分句段时间超出当前音频范围", { exact: true }).waitFor();
    for (const query of ["", "timed&badTimeline"]) {
      await open(query);
      assert.equal(await panel.locator("[data-audio-timeline]").count(), 0);
      assert.ok((await panel.locator(".audio-transcript__text").textContent()).includes("The library opens at nine."));
    }
    assert.deepEqual(errors, []);
    results.push({ width, englishControls: true, noProviderRequiredForSavedTimeline: true, invalidRangeDisabled: true, legacyAndUnknownVersionFallback: true });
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
