import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-audio-study");
await mkdir(output, { recursive: true });
const base = process.env.LEARNGRAPH_AUDIO_STUDY_URL || "http://127.0.0.1:5338";
const url = `${base}/scripts/fixtures/audio-study.html`;
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(30000);
    const errors = [];
    page.on("pageerror", (error) => {
      errors.push(error.message);
      console.error(`Page error (${width}): ${error.message}`);
    });
    for (const dark of [false, true]) {
      const open = async (before = false, english = false) => {
        await page.goto(`${url}?${dark ? "dark&" : ""}${before ? "before&" : ""}${english ? "en" : ""}`);
        await page.waitForFunction(() => document.querySelector("audio")?.duration === 12);
        await page.locator(".audio-waveform i").first().waitFor();
      };
      await open(true);
      await page.screenshot({ path: join(output, `before-${width}-${dark ? "dark" : "light"}.png`) });
      await open();
      const audio = page.locator("audio");
      const at = async (time) => audio.evaluate((element, value) => {
        element.currentTime = value;
        element.dispatchEvent(new Event("timeupdate"));
      }, time);
      const repeat = page.getByRole("button", { name: "区间循环", exact: true });
      await at(2);
      await page.getByRole("button", { name: "设为起点 A", exact: true }).click();
      await at(3);
      await page.getByRole("button", { name: "设为终点 B", exact: true }).click();
      assert.equal(await audio.evaluate(element => element.paused), true, "marking must not autoplay");
      assert.equal(await repeat.getAttribute("aria-pressed"), "true");
      await page.screenshot({ path: join(output, `after-${width}-${dark ? "dark" : "light"}.png`) });
      const geometry = await page.evaluate(() => {
        const buttons = [...document.querySelectorAll(".audio-learning-player__loop button")].map(element => element.getBoundingClientRect().toJSON());
        const player = document.querySelector(".audio-learning-player").getBoundingClientRect().toJSON();
        return { overflowX: document.documentElement.scrollWidth > innerWidth, buttons, player };
      });
      assert.equal(geometry.overflowX, false, JSON.stringify(geometry));
      for (const button of geometry.buttons) assert.ok(button.right <= geometry.player.right && button.left >= geometry.player.left, "controls stay inside player");
      await page.getByRole("combobox", { name: "播放速度" }).click();
      await page.getByRole("option", { name: "1.5x", exact: true }).click();
      assert.equal(await audio.evaluate(element => element.playbackRate), 1.5);
      await audio.evaluate(element => {
        element.dataset.rewinds = "0";
        element.addEventListener("seeking", () => {
          if (Math.abs(element.currentTime - 2) < 0.1) element.dataset.rewinds = String(Number(element.dataset.rewinds) + 1);
        });
      });
      await page.getByRole("button", { name: "播放", exact: true }).click();
      await page.waitForFunction(() => Number(document.querySelector("audio")?.dataset.rewinds) >= 2);
      await page.getByRole("button", { name: "Pause previews", exact: true }).click();
      assert.equal(await audio.evaluate(element => element.paused), true);
      const held = await audio.evaluate(element => element.currentTime);
      await page.waitForTimeout(250);
      assert.equal(await audio.evaluate(element => element.currentTime), held, "global pause must hold the loop");
      await page.getByRole("button", { name: "Resume previews", exact: true }).click();
      await page.getByRole("button", { name: "暂停", exact: true }).click();
      await page.getByRole("button", { name: "回到开头", exact: true }).click();
      assert.equal(await repeat.getAttribute("aria-pressed"), "false");
      assert.equal(await audio.evaluate(element => element.currentTime), 0);
      await repeat.click();
      assert.equal(await audio.evaluate(element => element.currentTime), 2);
      await page.locator(".audio-waveform").click({ position: { x: 1, y: 20 } });
      assert.equal(await repeat.getAttribute("aria-pressed"), "false", "waveform seeking outside must exit repeat");
      await page.getByRole("button", { name: "清除复听区间", exact: true }).click();
      assert.equal(await repeat.isDisabled(), true);
      await at(1);
      await page.getByRole("button", { name: "设为起点 A", exact: true }).click();
      await at(2);
      await page.getByRole("button", { name: "设为终点 B", exact: true }).click();
      const oldSource = await audio.getAttribute("src");
      const bytes = await audio.evaluate(async element => Array.from(new Uint8Array(await (await fetch(element.src)).arrayBuffer())));
      await page.getByLabel("Local audio", { exact: true }).setInputFiles({ name: "Second sample.wav", mimeType: "audio/wav", buffer: Buffer.from(bytes) });
      await page.waitForFunction(source => {
        const element = document.querySelector("audio");
        return element?.duration === 12 && element.getAttribute("src") !== source;
      }, oldSource);
      assert.equal(await repeat.isDisabled(), true, "source changes clear the range");
      assert.equal(await audio.evaluate(element => element.paused), true, "source changes must not autoplay");
      assert.equal(await audio.evaluate(element => element.playbackRate), 1.5, "selected speed survives source changes");
      await open(false, true);
      assert.equal(await page.getByRole("button", { name: "Set start A", exact: true }).isEnabled(), true);
      await page.screenshot({ path: join(output, `after-${width}-${dark ? "dark" : "light"}-en.png`) });
      results.push({ width, dark, realPlayback: true, rewinds: 2, overflowX: geometry.overflowX, errors: [...errors] });
      console.log(JSON.stringify(results.at(-1)));
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  await writeFile(join(output, "verification.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
} finally {
  await browser.close();
}
