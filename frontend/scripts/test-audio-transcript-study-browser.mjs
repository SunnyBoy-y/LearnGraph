import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-blind-listening");
await mkdir(output, { recursive: true });
const origin = process.env.LEARNGRAPH_TRANSCRIPT_STUDY_URL || "http://127.0.0.1:5339";
const base = `${origin}/scripts/fixtures/audio-transcript-study.html`;
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
const reference = "The library opens at nine.";
const draft = "The library opens at night. My own answer.";
let activePage;
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    activePage = page;
    page.setDefaultTimeout(45000);
    const errors = [];
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    for (const dark of [false, true]) {
      const open = async (query = "") => {
        await page.goto(`${base}?${dark ? "dark&" : ""}${query}`, { waitUntil: "domcontentloaded" });
        await page.getByRole("heading", { name: "Listening practice.wav", exact: true }).waitFor();
        await page.waitForFunction(() => document.querySelector("audio")?.duration === 12);
      };
      const panel = page.getByRole("region", { name: "音频文稿", exact: true });
      await open("before");
      await panel.getByText(reference, { exact: false }).waitFor();
      await page.screenshot({ path: join(output, `before-${width}-${dark ? "dark" : "light"}.png`) });
      await open();
      await panel.getByText(reference, { exact: false }).waitFor();
      assert.equal(await panel.getByRole("tab", { name: "文稿", exact: true }).getAttribute("aria-selected"), "true");
      await page.screenshot({ path: join(output, `read-${width}-${dark ? "dark" : "light"}.png`) });
      const audio = page.locator("audio");
      const at = async time => {
        await audio.evaluate((element, value) => { element.currentTime = value; }, time);
        await page.waitForFunction(() => {
          const element = document.querySelector("audio");
          return element && !element.seeking && element.readyState >= 2;
        });
      };
      await at(1);
      await page.getByRole("button", { name: "设为起点 A", exact: true }).click();
      await at(2);
      await page.getByRole("button", { name: "设为终点 B", exact: true }).click();
      await page.waitForFunction(() => {
        const element = document.querySelector("audio");
        return element && !element.seeking && element.readyState >= 2;
      });
      await audio.evaluate(element => {
        element.dataset.rewinds = "0";
        element.addEventListener("seeking", () => {
          if (Math.abs(element.currentTime - 1) < 0.1) element.dataset.rewinds = String(Number(element.dataset.rewinds) + 1);
        });
      });
      await page.getByRole("button", { name: "播放", exact: true }).click();
      await panel.getByRole("tab", { name: "盲听", exact: true }).click();
      await page.waitForFunction(() => Number(document.querySelector("audio")?.dataset.rewinds) >= 2);
      assert.equal(await panel.locator(".audio-transcript__text").count(), 0, "blind mode removes the reference from the DOM");
      assert.equal(await page.getByRole("button", { name: "区间循环", exact: true }).getAttribute("aria-pressed"), "true");
      await page.getByRole("button", { name: "暂停", exact: true }).click();
      const input = panel.getByRole("textbox", { name: "我的听写", exact: true });
      await input.fill(draft);
      await page.screenshot({ path: join(output, `blind-${width}-${dark ? "dark" : "light"}.png`) });
      const geometry = await panel.evaluate(element => {
        const box = element.getBoundingClientRect();
        return {
          overflowX: document.documentElement.scrollWidth > innerWidth,
          panelOverflow: element.scrollWidth > element.clientWidth + 1,
          controlsInside: [...element.querySelectorAll("button, textarea")].every(control => {
            const rect = control.getBoundingClientRect();
            return rect.left >= box.left - 1 && rect.right <= box.right + 1;
          }),
        };
      });
      assert.deepEqual(geometry, { overflowX: false, panelOverflow: false, controlsInside: true });
      await panel.getByRole("button", { name: "核对文稿", exact: true }).click();
      assert.ok((await panel.getByRole("region", { name: "ASR 参考文稿", exact: true }).textContent()).includes(reference));
      assert.equal(await input.inputValue(), draft);
      await page.screenshot({ path: join(output, `checked-${width}-${dark ? "dark" : "light"}.png`) });
      await panel.getByRole("button", { name: "继续盲听", exact: true }).click();
      assert.equal(await panel.locator(".audio-transcript__text").count(), 0);
      await panel.getByRole("tab", { name: "文稿", exact: true }).click();
      await panel.getByRole("tab", { name: "盲听", exact: true }).click();
      assert.equal(await input.inputValue(), draft);
      const switcher = page.locator(".document-pane-tabs");
      if (await switcher.isVisible()) {
        await switcher.getByRole("tab", { name: "对话", exact: true }).click();
        await switcher.getByRole("tab").first().click();
        assert.equal(await input.inputValue(), draft, "switching to chat preserves the dictation draft");
      }
      await page.getByRole("link", { name: "Other audio", exact: true }).click();
      await page.getByRole("heading", { name: "Second listening.wav", exact: true }).waitFor();
      await panel.getByText("The train leaves at ten.", { exact: true }).waitFor();
      await panel.getByRole("tab", { name: "盲听", exact: true }).click();
      assert.equal(await panel.getByRole("textbox", { name: "我的听写", exact: true }).inputValue(), "", "a different file must not inherit the draft");
      const writes = await page.evaluate(() => [document.documentElement.dataset.transcriptionWrites, document.documentElement.dataset.otherWrites]);
      assert.deepEqual(writes, ["0", "0"], "practice does not create ASR or other writes");
      await open("en");
      const english = page.getByRole("region", { name: "Audio transcript", exact: true });
      await english.getByRole("tab", { name: "Blind listening", exact: true }).click();
      assert.equal(await english.getByRole("textbox", { name: "My dictation", exact: true }).isVisible(), true);
      await page.screenshot({ path: join(output, `blind-${width}-${dark ? "dark" : "light"}-en.png`) });
      assert.deepEqual(errors, []);
      const result = { width, dark, realDocumentPage: true, nativeAudioLoops: 2, draftModesAndFileBoundary: true, apiWrites: 0, ...geometry, errors: [...errors] };
      results.push(result);
      console.log(JSON.stringify(result));
    }
    await page.close();
  }
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  activePage = page;
  page.setDefaultTimeout(30000);
  for (const provider of ["missing", "realtime"]) {
    await page.goto(`${base}?provider=${provider}`);
    await page.getByText(reference, { exact: false }).waitFor();
    assert.equal(await page.getByRole("button", { name: "重新转写", exact: true }).isDisabled(), true);
    await page.getByRole("tab", { name: "盲听", exact: true }).click();
    assert.equal(await page.getByRole("textbox", { name: "我的听写", exact: true }).isEnabled(), true);
    results.push({ provider, savedTranscriptAccessible: true });
  }
  await page.goto(`${base}?status=queued`);
  await page.getByText(reference, { exact: false }).waitFor();
  assert.ok(await page.evaluate(() => Number(document.documentElement.dataset.transcriptionReads) >= 2), "queued work must continue polling");
  results.push({ status: "queued", pollingReachedCompleted: true });
  await page.goto(`${base}?status=load-error`);
  await page.getByRole("alert").filter({ hasText: "Temporary read failure" }).waitFor();
  await page.getByRole("button", { name: "重新读取", exact: true }).click();
  await page.getByText(reference, { exact: false }).waitFor();
  results.push({ status: "load-error", reloadReachedCompleted: true });
  for (const status of ["empty", "failed"]) {
    await page.goto(`${base}?status=${status}`);
    await page.getByRole("region", { name: "音频文稿", exact: true }).waitFor();
    await page.getByText(status === "empty" ? "尚无转写文稿。" : "Preview provider unavailable", { exact: true }).waitFor();
    assert.equal(await page.getByRole("tab", { name: "盲听", exact: true }).count(), 0);
    results.push({ status, noInventedReference: true });
  }
  await writeFile(join(output, "verification.json"), JSON.stringify(results, null, 2));
  console.log(`Verified ${results.length} scenarios.`);
} catch (error) {
  if (activePage && !activePage.isClosed()) {
    await activePage.screenshot({ path: join(output, "failure.png") });
    console.error(await activePage.locator("body").innerText());
  }
  throw error;
} finally {
  await browser.close();
}
