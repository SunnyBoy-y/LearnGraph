import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-context-cloze");
await mkdir(output, { recursive: true });
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5340";
const url = `${origin}/scripts/fixtures/english-reading.html?clozeStudy`;
const key = 'lg:pdf-marks:["local","preview","cloze-reading"]';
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
    const stored = () => page.evaluate(storageKey => localStorage.getItem(storageKey), key);
    const seed = () => page.evaluate(async storageKey => {
      const { readerVocabularyNotes } = await import("/src/test/fixtures/reader-vocabulary.ts");
      const marks = structuredClone(readerVocabularyNotes).map((mark, index) => ({ ...mark, vocabulary: { ...mark.vocabulary, source_title: "Context cloze.pdf", document_revision_id: "cloze-reading-revision", chunk_id: `cloze-reading-chunk-${index + 1}` } }));
      marks[0].note = "bank 在本句指银行，而非河岸。";
      marks.push({ id: "legacy-bookmark", page: 2, kind: "bookmark", text: "Keep bookmark", rects: [], custom_metadata: "preserve" });
      localStorage.setItem(storageKey, JSON.stringify(marks));
      dispatchEvent(new StorageEvent("storage", { key: storageKey }));
    }, key);
    const openReview = async (english = false) => {
      await page.getByRole("heading", { name: "Context cloze.pdf", exact: true }).waitFor();
      const panel = page.getByRole("region", { name: english ? "Reading marks" : "阅读标记", exact: true });
      if (!(await panel.isVisible())) {
        const tabs = page.locator(".document-pane-tabs");
        if (await tabs.isVisible()) await tabs.getByRole("tab", { name: /^(原文|Original text)$/ }).click();
        await page.locator(".document-pdf-text-layer span").filter({ hasText: "The bank approved" }).first().waitFor();
        if (await tabs.isVisible()) await tabs.getByRole("tab", { name: /^(定位|Locate|Outline)$/ }).click();
        else await page.locator(".doc-outline-toggle").click();
      }
      await panel.getByRole("button", { name: english ? "Vocabulary self-review" : "词句自测", exact: true }).click();
      const review = page.getByRole("dialog", { name: english ? "Vocabulary self-review" : "词句自测", exact: true });
      await review.waitFor();
      await page.evaluate(() => document.fonts.ready);
      return review;
    };
    const geometry = review => review.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return { overflowX: document.documentElement.scrollWidth > innerWidth, dialogInside: rect.left >= 0 && rect.right <= innerWidth + 1 && rect.top >= 0 && rect.bottom <= innerHeight + 1, contentFits: element.scrollWidth <= element.clientWidth + 1, tabsFit: [...element.querySelectorAll('[role="tab"]')].every(tab => tab.scrollWidth <= tab.clientWidth + 1) };
    });
    for (const dark of [false, true]) {
      const theme = dark ? "&dark" : "";
      const suffix = `${width}-${dark ? "dark" : "light"}`;
      await page.goto(`${url}&beforeCloze${theme}`, { waitUntil: "domcontentloaded" });
      await seed();
      let review = await openReview();
      assert.equal(await review.getByRole("tab", { name: "语境填空", exact: true }).count(), 0);
      await page.screenshot({ path: join(output, `before-${suffix}.png`), animations: "disabled" });
      await page.goto(`${url}${theme}`, { waitUntil: "domcontentloaded" });
      await seed();
      const original = await stored();
      review = await openReview();
      assert.equal(await review.getByRole("tab", { name: "词义回忆", exact: true }).getAttribute("aria-selected"), "true");
      await page.screenshot({ path: join(output, `after-${suffix}.png`), animations: "disabled" });
      await page.evaluate(() => {
        window.clozeNoteWrites = [];
        window.clozeOriginalSetItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) { if (name.startsWith("lg:pdf-marks:")) window.clozeNoteWrites.push(name); return window.clozeOriginalSetItem.call(this, name, value); };
      });
      await review.getByRole("tab", { name: "语境填空", exact: true }).click();
      const input = review.getByRole("textbox", { name: "填写原选区", exact: true });
      const cue = review.getByLabel("填空语境", { exact: true });
      const status = review.getByRole("status");
      assert.equal(await cue.textContent(), "The ____ approved the loan after reviewing the plan.");
      assert.equal(await review.getByText("bank", { exact: true }).count(), 0);
      assert.equal(await review.getByText("bank 在本句指银行，而非河岸。", { exact: true }).count(), 0);
      await input.fill("ban"); await input.press("Enter");
      await status.filter({ hasText: "与保存的选区不同" }).waitFor();
      assert.equal(await input.inputValue(), "ban");
      await input.fill("bank");
      await input.evaluate(element => element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
      await input.press("Enter");
      assert.equal(await status.innerText(), "尚未核对");
      await input.evaluate(element => element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
      await input.press("Enter");
      await status.filter({ hasText: "与保存的选区一致" }).waitFor();
      await review.getByRole("button", { name: "查看个人释义提示", exact: true }).click();
      await review.getByText("____ 在本句指银行，而非河岸。", { exact: true }).waitFor();
      await review.getByRole("button", { name: "隐藏个人释义提示", exact: true }).click();
      await review.getByText("本条已查看释义提示", { exact: true }).waitFor();
      const fit = await geometry(review);
      assert.deepEqual(fit, { overflowX: false, dialogInside: true, contentFits: true, tabsFit: true });
      await page.screenshot({ path: join(output, `cloze-${suffix}.png`), animations: "disabled" });
      await page.setViewportSize({ width, height: 520 });
      await input.click();
      assert.deepEqual(await geometry(review), { overflowX: false, dialogInside: true, contentFits: true, tabsFit: true });
      assert.equal(await input.evaluate(element => { const rect = element.getBoundingClientRect(); return rect.top >= 0 && rect.bottom <= innerHeight + 1; }), true);
      await page.screenshot({ path: join(output, `compact-${suffix}.png`), animations: "disabled" });
      await page.setViewportSize({ width, height: 1000 });
      await review.getByRole("button", { name: "查看原选区", exact: true }).click();
      await review.getByText("The bank approved the loan after reviewing the plan.", { exact: true }).waitFor();
      await review.getByText("本条已查看原选区", { exact: true }).waitFor();
      await review.getByRole("button", { name: "下一条词句", exact: true }).click();
      assert.equal(await input.inputValue(), "");
      assert.equal(await review.getByText("本条已查看释义提示", { exact: true }).count(), 0);
      assert.equal(await review.getByText("kept walking", { exact: true }).count(), 0);
      await input.fill("kept  walking"); await input.press("Enter");
      await status.filter({ hasText: "与保存的选区一致" }).waitFor();
      await review.getByRole("button", { name: "定位原文", exact: true }).click();
      await review.waitFor({ state: "hidden" });
      assert.equal(await page.getByRole("textbox", { name: "跳转到指定页码", exact: true }).inputValue(), "2");
      assert.equal(await stored(), original);
      review = await openReview();
      await review.getByRole("tab", { name: "语境填空", exact: true }).click();
      await page.evaluate(storageKey => {
        const marks = JSON.parse(localStorage.getItem(storageKey));
        marks[0].vocabulary.context = "A bank near another bank.";
        window.clozeOriginalSetItem.call(localStorage, storageKey, JSON.stringify(marks));
        dispatchEvent(new StorageEvent("storage", { key: storageKey }));
      }, key);
      await review.getByRole("status").filter({ hasText: "无法唯一匹配" }).waitFor();
      assert.equal(await review.getByRole("tab", { name: "语境填空", exact: true }).getAttribute("aria-selected"), "true");
      assert.equal(await review.getByRole("textbox").count(), 0);
      assert.equal(await review.getByText("bank", { exact: true }).count(), 0);
      const expected = JSON.parse(original);
      expected[0].vocabulary.context = "A bank near another bank.";
      assert.deepEqual(JSON.parse(await stored()), expected);
      assert.deepEqual(await page.evaluate(() => window.clozeNoteWrites), []);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingModelRequests), "0");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingSessionCreates), "0");
      assert.deepEqual(errors, []);
      const result = { width, dark, defaultMeaningPreserved: true, safeContextBlankOnly: true, wrongDraftRetained: true, explicitMaskedHint: true, explicitSelectionReveal: true, imeSafe: true, phraseComparison: true, nextNoteReset: true, sourceNavigation: true, unsafeContextDoesNotRevealAnswer: true, noNoteWritesOrModelCalls: true, compactInputVisible: true, fit, errors: [...errors] };
      results.push(result);
      console.log(JSON.stringify(result));
    }
    await page.goto(`${url}&en&noProviders`, { waitUntil: "domcontentloaded" });
    await seed();
    const english = await openReview(true);
    await english.getByRole("tab", { name: "Context cloze", exact: true }).click();
    assert.deepEqual(await geometry(english), { overflowX: false, dialogInside: true, contentFits: true, tabsFit: true });
    await english.getByRole("textbox", { name: "Fill in the saved selection", exact: true }).fill("bank");
    await english.getByRole("button", { name: "Check cloze", exact: true }).click();
    await english.getByText("Matches the saved selection", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    results.push({ width, englishControls: true, threeTabsFit: true, noProviderRequired: true });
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
