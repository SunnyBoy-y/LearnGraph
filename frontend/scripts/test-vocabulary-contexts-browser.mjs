import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-context-comparison");
await mkdir(output, { recursive: true });
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5340";
const url = `${origin}/scripts/fixtures/english-reading.html?localVocabulary&compareVocabulary`;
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
    const stored = () => page.evaluate(() => ["comparison-financial", "comparison-river"].map(id => localStorage.getItem("lg:pdf-marks:" + JSON.stringify(["local", "preview", id]))));
    const open = async query => {
      await page.goto(`${url}&${query}`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: /^(资料库|Sources|Library)$/ }).waitFor();
    };
    const collection = async (english = false) => {
      await page.getByRole("button", { name: english ? "Local vocabulary" : "本机词句", exact: true }).click();
      return page.getByRole("dialog", { name: english ? "Local vocabulary" : "本机词句", exact: true });
    };
    const compare = async (dialog, english = false) => {
      const row = dialog.locator("[data-local-vocabulary-row]").filter({ hasText: "Financial reading.pdf" });
      await row.getByRole("button", { name: english ? "Compare contexts: bank" : "对照语境：bank", exact: true }).click();
      const result = page.getByRole("dialog", { name: english ? "Compare contexts" : "语境对照", exact: true });
      await result.waitFor();
      return result;
    };
    for (const dark of [false, true]) {
      const theme = dark ? "dark&" : "";
      const suffix = `${width}-${dark ? "dark" : "light"}`;
      await open(`${theme}beforeContexts`);
      await collection();
      await page.screenshot({ path: join(output, `before-${suffix}.png`), animations: "disabled" });
      await open(theme);
      const original = await stored();
      const dialog = await collection();
      await page.screenshot({ path: join(output, `after-${suffix}.png`), animations: "disabled" });
      await page.evaluate(() => {
        window.contextComparisonWrites = [];
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key.startsWith("lg:pdf-marks:")) window.contextComparisonWrites.push(key);
          return original.call(this, key, value);
        };
      });
      await dialog.getByRole("combobox", { name: "按来源资料筛选", exact: true }).selectOption("comparison-financial");
      const comparison = await compare(dialog);
      const list = comparison.getByRole("list", { name: "保存的词句语境", exact: true });
      assert.equal(await list.getByRole("listitem").count(), 2);
      await comparison.getByText("The bank approved the loan after reviewing the plan.", { exact: true }).waitFor();
      await comparison.getByText("The bank was quiet; both river banks were green.", { exact: true }).waitFor();
      await comparison.getByText("本句指银行，而非河岸。", { exact: true }).waitFor();
      await comparison.getByText("本句指河岸。", { exact: true }).waitFor();
      assert.equal(await list.getByText("BANK", { exact: true }).count(), 0);
      assert.equal(await list.getByText("banks", { exact: true }).count(), 0);
      const fit = await comparison.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return { overflowX: document.documentElement.scrollWidth > innerWidth, dialogInside: rect.left >= 0 && rect.right <= innerWidth + 1 && rect.top >= 0 && rect.bottom <= innerHeight + 1, contentFits: element.scrollWidth <= element.clientWidth + 1 };
      });
      assert.deepEqual(fit, { overflowX: false, dialogInside: true, contentFits: true });
      await page.screenshot({ path: join(output, `contexts-${suffix}.png`), animations: "disabled" });
      await comparison.getByRole("checkbox", { name: "包含大小写变体", exact: true }).click();
      assert.equal(await list.getByRole("listitem").count(), 3);
      await list.getByRole("heading", { name: "BANK", exact: true }).waitFor();
      assert.equal(await list.getByText("banks", { exact: true }).count(), 0);
      await page.screenshot({ path: join(output, `capitalization-${suffix}.png`), animations: "disabled" });
      await comparison.getByRole("button", { name: "打开原文：River reading.pdf · 第 2 页", exact: true }).click();
      await page.getByRole("heading", { name: "River reading.pdf", exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector('input[aria-label="跳转到指定页码"]')?.value === "2");
      await page.locator(".document-pdf-text-layer span").filter({ hasText: "The sign reads BANK." }).first().waitFor();
      assert.equal(await page.locator("[data-reader-mark-notice]").count(), 0);
      assert.deepEqual(await stored(), original);
      assert.deepEqual(await page.evaluate(() => window.contextComparisonWrites), []);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingModelRequests), "0");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingSessionCreates), "0");
      assert.deepEqual(errors, []);
      const result = { width, dark, actualCollectionEntry: true, twoDistinctAuthoredSourceContexts: true, meaningsNotMerged: true, caseVariantsExplicit: true, pluralNotGrouped: true, sourceFilterDoesNotHideComparisonSources: true, correctSourceAndPage: true, notesUnchanged: true, noModelOrSessionCreation: true, fit, errors: [...errors] };
      results.push(result);
      console.log(JSON.stringify(result));
    }
    await open("staleLocalSource");
    const staleCollection = await collection();
    const staleComparison = await compare(staleCollection);
    await staleComparison.getByRole("button", { name: "打开原文：River reading.pdf · 第 1 页", exact: true }).click();
    await page.locator("[data-reader-mark-notice]").filter({ hasText: "词句来源版本暂不可核对" }).waitFor();
    await open("en&noProviders");
    const englishCollection = await collection(true);
    const englishComparison = await compare(englishCollection, true);
    assert.equal(await englishComparison.getByRole("list", { name: "Saved vocabulary contexts", exact: true }).getByRole("listitem").count(), 2);
    assert.equal(await englishComparison.evaluate(element => element.scrollWidth <= element.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth), true);
    await englishComparison.getByRole("checkbox", { name: "Include capitalization variants", exact: true }).click();
    await englishComparison.getByRole("heading", { name: "BANK", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await englishComparison.waitFor({ state: "hidden" });
    assert.equal(await englishCollection.isVisible(), true);
    assert.deepEqual(errors, []);
    results.push({ width, staleSourceNotGuessed: true, englishControls: true, noProviderRequired: true, nestedEscapeReturnsToCollection: true });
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
