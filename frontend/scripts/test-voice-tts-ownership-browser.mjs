import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5340";
const output = join(process.cwd(), "..", "artifacts", "english-pronunciation-audit");
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
let activePage;
try {
  for (const width of [1440, 390, 320]) {
    for (const dark of [false, true]) {
      const page = await browser.newPage({ viewport: { width, height: 1000 } });
      activePage = page;
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      for (const english of [false, true]) {
        await page.goto(`${origin}/scripts/fixtures/voice-tts-ownership.html?${dark ? "dark&" : ""}${english ? "en" : ""}`, { waitUntil: "domcontentloaded" });
        const sample = page.getByRole("button", { name: english ? "Play sample" : "试听", exact: true });
        await sample.waitFor();
        await page.getByRole("button", { name: "Start existing playback", exact: true }).click();
        assert.equal(await page.locator("[data-tts-owner-phase]").innerText(), "started");
        await sample.click();
        await page.getByRole("status").filter({ hasText: english ? "Unable to play audio" : "无法播放" }).waitFor();
        assert.equal(await page.locator("[data-tts-active]").innerText(), "An existing authored voice reply.");
        assert.equal(await page.locator("[data-tts-owner-phase]").innerText(), "started");
        assert.equal(await page.locator("[data-tts-canceled]").innerText(), "0");
        assert.equal(await page.locator("[data-tts-pending]").innerText(), "0");
        await page.getByRole("button", { name: "Finish existing playback", exact: true }).click();
        await sample.click();
        await page.getByRole("status").filter({ hasText: english ? "Playing sample" : "正在试听" }).waitFor();
        assert.equal(await page.locator("[data-tts-owner-phase]").innerText(), "ended");
        await page.getByRole("button", { name: english ? "Stop" : "停止", exact: true }).click();
        assert.equal(await page.locator("[data-tts-active]").innerText(), "none");
        assert.equal(await page.locator("[data-tts-canceled]").innerText(), "1");
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.deepEqual(errors, []);
        if (!english) await page.screenshot({ path: join(output, `settings-${width}-${dark ? "dark" : "light"}.png`), animations: "disabled" });
      }
      const result = { width, dark, actualSettingsComponent: true, competingSampleDoesNotCancelOwner: true, ownerReleaseAllowsSample: true, stopCancelsOnlyOwnedSample: true, englishAndChinese: true, realSpeechOrProviderCalls: false, errors };
      results.push(result);
      console.log(JSON.stringify(result));
      await page.close();
    }
  }
  await writeFile(join(output, "settings-verification.json"), JSON.stringify(results, null, 2));
} catch (error) {
  if (activePage && !activePage.isClosed()) {
    console.error(await activePage.locator("body").innerText());
    await activePage.screenshot({ path: join(output, "settings-failure.png") });
  }
  throw error;
} finally { await browser.close(); }
