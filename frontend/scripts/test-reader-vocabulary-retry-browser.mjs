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
const stage = process.env.LEARNGRAPH_VOCABULARY_RETRY_STAGE || "after";
assert.ok(["before", "after"].includes(stage));
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5340";
const output = join(process.cwd(), "..", "artifacts", "english-vocabulary-retry");
await mkdir(output, { recursive: true });
if (stage === "before") {
  const exists = await readFile(join(output, "before.json")).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
  assert.equal(exists, false, "The actual before capture already exists and will not be overwritten.");
}
const sourceHash = createHash("sha256").update(await readFile("src/features/resources/reader-vocabulary-review.tsx")).digest("hex");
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
        await page.goto(`${origin}/scripts/fixtures/english-reading.html?localVocabulary${dark ? "&dark" : ""}${english ? "&en&noProviders" : ""}`, { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: english ? "Local vocabulary" : "本机词句", exact: true }).click();
        const collection = page.getByRole("dialog", { name: english ? "Local vocabulary" : "本机词句", exact: true });
        await collection.getByRole("button", { name: english ? "Vocabulary self-review" : "词句自测", exact: true }).click();
        const review = page.getByRole("dialog", { name: english ? "Vocabulary self-review" : "词句自测", exact: true });
        await review.waitFor();
        await page.evaluate(() => document.fonts.ready);
        return { collection, review };
      };
      let { collection, review } = await open();
      const stored = () => page.evaluate(() => ["english-reading", "english-reading-second"].map(id => localStorage.getItem("lg:pdf-marks:" + JSON.stringify(["local", "preview", id]))));
      const original = await stored();
      const datasetHash = createHash("sha256").update(JSON.stringify(original)).digest("hex");
      const suffix = `${width}-${dark ? "dark" : "light"}`;
      if (stage === "before") {
        assert.equal(await review.getByRole("button", { name: "本轮再练", exact: true }).count(), 0);
        await page.screenshot({ path: join(output, `before-${suffix}.png`), animations: "disabled" });
        results.push({ width, dark, datasetHash, errors });
        await page.close();
        continue;
      }
      const prior = JSON.parse(await readFile(join(output, "before.json"), "utf8"));
      assert.equal(datasetHash, prior.results.find(item => item.width === width && item.dark === dark).datasetHash);
      assert.notEqual(sourceHash, prior.sourceHash);
      assert.equal(await review.getByRole("tab", { name: "词义回忆", exact: true }).evaluate(element => element === document.activeElement), true);
      await page.screenshot({ path: join(output, `after-${suffix}.png`), animations: "disabled" });
      await page.evaluate(() => {
        window.retryNoteWrites = [];
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) { if (key.startsWith("lg:pdf-marks:")) window.retryNoteWrites.push(key); return set.call(this, key, value); };
      });
      const toggle = () => review.getByRole("button", { name: "本轮再练", exact: true });
      const start = () => review.getByRole("button", { name: "重练已选（1）", exact: true });
      await review.getByRole("heading", { name: "bank", exact: true }).waitFor();
      assert.equal(await toggle().getAttribute("aria-pressed"), "false");
      await toggle().click();
      await review.getByRole("button", { name: "下一条词句", exact: true }).click();
      await review.getByRole("heading", { name: "kept walking", exact: true }).waitFor();
      await toggle().click();
      await review.getByRole("button", { name: "查看释义", exact: true }).click();
      await review.getByText("继续走下去。", { exact: true }).waitFor();
      await review.getByRole("button", { name: "重练已选（2）", exact: true }).click();
      await review.getByRole("heading", { name: "bank", exact: true }).waitFor();
      assert.equal(await review.getByText("本句指银行，而非河岸。", { exact: true }).count(), 0);
      await toggle().click();
      await review.getByRole("button", { name: "下一条词句", exact: true }).click();
      await start().click();
      await review.getByText("重练 · 1 / 1", { exact: true }).waitFor();
      await review.getByRole("heading", { name: "kept walking", exact: true }).waitFor();
      await review.getByRole("tab", { name: "拼写回忆", exact: true }).click();
      let input = review.getByRole("textbox", { name: "写出原文词句", exact: true });
      await input.fill("retained until restart");
      await start().click();
      assert.equal(await input.inputValue(), "");
      await review.getByRole("tab", { name: "语境填空", exact: true }).click();
      input = review.getByRole("textbox", { name: "填写原选区", exact: true });
      await input.fill("wrong");
      await review.getByRole("button", { name: "查看原选区", exact: true }).click();
      await start().click();
      assert.equal(await input.inputValue(), "");
      assert.equal(await review.getByText("kept walking", { exact: true }).count(), 0);
      const fit = await review.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return { overflowX: document.documentElement.scrollWidth > innerWidth, dialogInside: rect.left >= 0 && rect.right <= innerWidth + 1 && rect.top >= 0 && rect.bottom <= innerHeight + 1, contentFits: element.scrollWidth <= element.clientWidth + 1, buttonsFit: [...element.querySelectorAll("[data-reader-retry-controls] button")].every(button => button.scrollWidth <= button.clientWidth + 1) };
      });
      assert.deepEqual(fit, { overflowX: false, dialogInside: true, contentFits: true, buttonsFit: true });
      await page.screenshot({ path: join(output, `retry-${suffix}.png`), animations: "disabled" });
      await page.setViewportSize({ width, height: 520 });
      await input.focus();
      await input.scrollIntoViewIfNeeded();
      assert.equal(await review.evaluate(element => { const rect = element.getBoundingClientRect(); return rect.top >= 0 && rect.bottom <= innerHeight + 1 && element.scrollWidth <= element.clientWidth + 1; }), true);
      await page.setViewportSize({ width, height: 1000 });
      await review.getByRole("button", { name: "返回全部词句", exact: true }).click();
      await review.getByRole("tab", { name: "词义回忆", exact: true }).click();
      await review.getByText("2 / 2", { exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await review.waitFor({ state: "hidden" });
      assert.equal(await collection.isVisible(), true);
      await collection.getByRole("button", { name: "词句自测", exact: true }).click();
      assert.equal(await toggle().getAttribute("aria-pressed"), "false");
      assert.equal(await review.getByRole("button", { name: "重练已选（1）", exact: true }).count(), 0);
      await review.getByRole("button", { name: "下一条词句", exact: true }).click();
      await toggle().click();
      await start().click();
      assert.deepEqual(await stored(), original);
      assert.deepEqual(await page.evaluate(() => window.retryNoteWrites), []);
      await review.getByRole("button", { name: "定位原文", exact: true }).click();
      await page.getByRole("heading", { name: "Second reading.pdf", exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector('input[aria-label="跳转到指定页码"]')?.value === "2");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingModelRequests), "0");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingSessionCreates), "0");
      assert.deepEqual(await stored(), original);
      ({ collection, review } = await open(true));
      await review.getByRole("button", { name: "Retry this round", exact: true }).click();
      await review.getByRole("button", { name: "Retry selected (1)", exact: true }).click();
      await review.getByRole("button", { name: "Return to all notes", exact: true }).click();
      assert.equal(await review.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true);
      await review.getByRole("button", { name: "Retry selected (1)", exact: true }).click();
      await page.evaluate(() => {
        const key = 'lg:pdf-marks:["local","preview","english-reading"]';
        const marks = JSON.parse(localStorage.getItem(key));
        marks[0].note = "Explicit external fixture edit";
        localStorage.setItem(key, JSON.stringify(marks));
        dispatchEvent(new StorageEvent("storage", { key }));
      });
      await review.getByText("Selected notes changed or are unavailable", { exact: true }).waitFor();
      assert.equal(await review.getByText("bank", { exact: true }).count(), 0);
      await page.evaluate(raw => {
        const key = 'lg:pdf-marks:["local","preview","english-reading"]';
        localStorage.setItem(key, raw);
        dispatchEvent(new StorageEvent("storage", { key }));
      }, original[0]);
      assert.equal(await review.getByText("bank", { exact: true }).count(), 0);
      await review.getByRole("button", { name: "Return to all notes", exact: true }).click();
      assert.equal(await review.getByRole("button", { name: "Retry this round", exact: true }).getAttribute("aria-pressed"), "false");
      assert.deepEqual(await stored(), original);
      assert.deepEqual(errors, []);
      const result = { width, dark, datasetHash, explicitSelectionAndOriginalOrder: true, duplicateRawIdsSeparate: true, onlySelectedNotesRetried: true, noAutomaticAdvance: true, hintsAndDraftsReset: true, reopenClearsSelection: true, correctOriginalSourceAndPage: true, notesUnchanged: true, externalEditInvalidatesWithoutResurrection: true, noModelOrSessionCreation: true, englishAndNoProvider: true, fit, errors };
      results.push(result);
      console.log(JSON.stringify(result));
      await page.close();
    }
  }
  await writeFile(join(output, `${stage}.json`), JSON.stringify({ stage, sourceHash, results }, null, 2));
} catch (error) {
  if (activePage && !activePage.isClosed()) await activePage.screenshot({ path: join(output, "failure.png") });
  throw error;
} finally { await browser.close(); }
