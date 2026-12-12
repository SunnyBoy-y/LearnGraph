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
const stage = process.env.LEARNGRAPH_CONTEXT_EMPHASIS_STAGE || "after";
assert.ok(["before", "after"].includes(stage));
const output = join(process.cwd(), "..", "artifacts", "english-context-emphasis");
await mkdir(output, { recursive: true });
if (stage === "before") {
  const exists = await readFile(join(output, "before.json")).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
  assert.equal(exists, false, "The actual before capture is preserved.");
}
const hashes = {};
for (const path of ["src/features/resources/reader-saved-context.tsx", "src/features/resources/reader-vocabulary-review.tsx", "src/features/resources/reader-spelling-recall.tsx", "src/features/resources/reader-vocabulary-contexts-dialog.tsx"]) hashes[path] = createHash("sha256").update(await readFile(path)).digest("hex");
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
        await page.goto(`${origin}/scripts/fixtures/english-reading.html?localVocabulary&compareVocabulary${dark ? "&dark" : ""}${english ? "&en&noProviders" : ""}`, { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: english ? "Local vocabulary" : "本机词句", exact: true }).click();
        return page.getByRole("dialog", { name: english ? "Local vocabulary" : "本机词句", exact: true });
      };
      let collection = await open();
      const stored = () => page.evaluate(() => ["comparison-financial", "comparison-river"].map(id => localStorage.getItem("lg:pdf-marks:" + JSON.stringify(["local", "preview", id]))));
      const original = await stored();
      const contexts = original.map(raw => JSON.parse(raw)[0].vocabulary.context);
      const datasetHash = createHash("sha256").update(JSON.stringify(original)).digest("hex");
      const suffix = `${width}-${dark ? "dark" : "light"}`;
      await collection.getByRole("button", { name: "词句自测", exact: true }).click();
      const review = page.getByRole("dialog", { name: "词句自测", exact: true });
      await review.getByRole("heading", { name: "bank", exact: true }).waitFor();
      await page.evaluate(() => document.fonts.ready);
      const quote = review.locator("blockquote").first();
      assert.equal(await quote.textContent(), contexts[0]);
      assert.equal(await quote.locator("[data-reader-context-match]").count(), stage === "before" ? 0 : 1);
      await page.screenshot({ path: join(output, `${stage}-review-${suffix}.png`), animations: "disabled" });
      if (stage === "after") {
        const before = JSON.parse(await readFile(join(output, "before.json"), "utf8"));
        assert.equal(datasetHash, before.results.find(item => item.width === width && item.dark === dark).datasetHash);
        assert.equal(await quote.locator("mark").textContent(), "bank");
        const copied = await quote.evaluate(element => { const range = document.createRange(); range.selectNodeContents(element); const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range); const text = selection.toString(); selection.removeAllRanges(); return text; });
        assert.equal(copied, contexts[0]);
        await review.getByRole("tab", { name: "拼写回忆", exact: true }).click();
        const draft = review.getByRole("textbox", { name: "写出原文词句", exact: true });
        await draft.fill("unfinished");
        assert.equal(await review.locator("mark").count(), 0);
        assert.equal(await review.getByRole("heading", { name: "bank", exact: true }).count(), 0);
        await review.getByRole("button", { name: "查看原词", exact: true }).click();
        assert.equal(await draft.inputValue(), "unfinished");
        assert.equal(await review.locator("blockquote mark").textContent(), "bank");
        await review.getByRole("tab", { name: "语境填空", exact: true }).click();
        assert.equal(await review.locator("mark").count(), 0);
        assert.equal(await review.getByRole("heading", { name: "bank", exact: true }).count(), 0);
        await review.getByRole("button", { name: "查看原选区", exact: true }).click();
        const revealed = review.locator("blockquote").filter({ has: page.locator("[data-reader-context-match]") });
        assert.equal(await revealed.textContent(), contexts[0]);
      }
      await page.keyboard.press("Escape");
      await review.waitFor({ state: "hidden" });
      await collection.getByRole("button", { name: "对照语境：bank", exact: true }).first().click();
      let comparison = page.getByRole("dialog", { name: "语境对照", exact: true });
      let rows = comparison.locator("[data-vocabulary-context-row]");
      assert.equal(await rows.nth(0).locator("blockquote").textContent(), contexts[0]);
      assert.equal(await rows.nth(1).locator("blockquote").textContent(), contexts[1]);
      assert.equal(await rows.nth(0).locator("blockquote mark").count(), stage === "before" ? 0 : 1);
      assert.equal(await rows.nth(1).locator("blockquote mark").count(), 0, "Repeated literal matches, including bank/banks, must not pick one implicitly");
      await page.screenshot({ path: join(output, `${stage}-comparison-${suffix}.png`), animations: "disabled" });
      if (stage === "before") { results.push({ width, dark, datasetHash }); await page.close(); continue; }
      await rows.nth(0).locator("mark").click();
      assert.equal(await comparison.isVisible(), true);
      await comparison.getByRole("checkbox", { name: "包含大小写变体", exact: true }).check();
      assert.equal(await rows.count(), 3);
      assert.equal(await comparison.locator("blockquote mark").count(), 2);
      assert.equal(await rows.nth(2).locator("blockquote mark").textContent(), "BANK");
      await comparison.getByRole("checkbox", { name: "包含大小写变体", exact: true }).uncheck();
      await page.evaluate(() => {
        const key = 'lg:pdf-marks:["local","preview","comparison-financial"]';
        const marks = JSON.parse(localStorage.getItem(key));
        marks[0].vocabulary.context = "A bank near another bank.";
        localStorage.setItem(key, JSON.stringify(marks));
        dispatchEvent(new StorageEvent("storage", { key }));
      });
      await rows.nth(0).getByText("A bank near another bank.", { exact: true }).waitFor();
      assert.equal(await comparison.locator("blockquote mark").count(), 0);
      await page.evaluate(raw => { const key = 'lg:pdf-marks:["local","preview","comparison-financial"]'; localStorage.setItem(key, raw); dispatchEvent(new StorageEvent("storage", { key })); }, original[0]);
      await rows.nth(0).locator("blockquote mark").waitFor();
      const fit = await comparison.evaluate(element => { const bounds = element.getBoundingClientRect(); return { overflowX: document.documentElement.scrollWidth > innerWidth, inside: bounds.left >= 0 && bounds.right <= innerWidth + 1 && bounds.top >= 0 && bounds.bottom <= innerHeight + 1, contentFits: element.scrollWidth <= element.clientWidth + 1 }; });
      assert.deepEqual(fit, { overflowX: false, inside: true, contentFits: true });
      await page.setViewportSize({ width, height: 520 });
      assert.equal(await comparison.evaluate(element => { const bounds = element.getBoundingClientRect(); return bounds.top >= 0 && bounds.bottom <= innerHeight + 1 && element.scrollWidth <= element.clientWidth + 1; }), true);
      assert.deepEqual(await stored(), original);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingModelRequests), "0");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingSessionCreates), "0");
      await page.setViewportSize({ width, height: 1000 });
      collection = await open(true);
      await collection.getByRole("button", { name: "Compare contexts: bank", exact: true }).first().click();
      comparison = page.getByRole("dialog", { name: "Compare contexts", exact: true });
      assert.equal(await comparison.locator("mark").first().getAttribute("title"), "Unique text match for the saved selection");
      assert.deepEqual(errors, []);
      const result = { width, dark, datasetHash, unchangedSourceTextAndSelectionCopy: true, reviewAndExplicitRevealOnly: true, ambiguousMatchesNotGuessed: true, perRecordCapitalization: true, staleEmphasisRemoved: true, markClickHasNoAction: true, notesRestoredExactly: true, noModelOrSessionCalls: true, englishControls: true, compactViewportFits: true, fit, errors };
      results.push(result);
      console.log(JSON.stringify(result));
      await page.close();
    }
  }
  await writeFile(join(output, `${stage}.json`), JSON.stringify({ stage, hashes, results }, null, 2));
} catch (error) {
  if (activePage && !activePage.isClosed()) { console.error(await activePage.locator("body").innerText()); await activePage.screenshot({ path: join(output, "failure.png") }); }
  throw error;
} finally { await browser.close(); }
