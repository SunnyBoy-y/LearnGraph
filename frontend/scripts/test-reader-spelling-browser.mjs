import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-spelling-recall");
await mkdir(output, { recursive: true });
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5340";
const url = `${origin}/scripts/fixtures/english-reading.html?spellingRecall`;
const key = 'lg:pdf-marks:["local","preview","english-reading"]';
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
    const seed = async () => page.evaluate(async storageKey => {
      const { readerVocabularyNotes } = await import("/src/test/fixtures/reader-vocabulary.ts");
      const notes = structuredClone(readerVocabularyNotes);
      notes[0].note = "bank / BANK 在本句指银行，而非河岸。";
      notes.push({ id: "legacy-mark", kind: "bookmark", page: 2, text: "Keep existing bookmark", rects: [], custom_metadata: "keep" });
      localStorage.setItem(storageKey, JSON.stringify(notes));
      dispatchEvent(new StorageEvent("storage", { key: storageKey }));
    }, key);
    const openReview = async (english = false) => {
      await page.getByRole("heading", { name: "English reading.pdf", exact: true }).waitFor();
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
    const geometry = async review => review.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth > innerWidth,
        dialogInside: rect.left >= 0 && rect.right <= innerWidth + 1 && rect.top >= 0 && rect.bottom <= innerHeight + 1,
        contentFits: element.scrollWidth <= element.clientWidth + 1,
        tabsFit: [...element.querySelectorAll('[role="tab"]')].every(tab => tab.scrollWidth <= tab.clientWidth + 1),
      };
    });
    for (const dark of [false, true]) {
      const theme = dark ? "&dark" : "";
      await page.goto(`${url}&beforeSpelling${theme}`, { waitUntil: "domcontentloaded" });
      await seed();
      let review = await openReview();
      assert.equal(await review.getByRole("tablist").isVisible(), false);
      await page.screenshot({ path: join(output, `before-${width}-${dark ? "dark" : "light"}.png`), animations: "disabled" });
      await page.goto(`${url}${theme}`, { waitUntil: "domcontentloaded" });
      await seed();
      const original = await stored();
      review = await openReview();
      assert.equal(await review.getByRole("tab", { name: "词义回忆", exact: true }).getAttribute("aria-selected"), "true");
      await page.screenshot({ path: join(output, `after-${width}-${dark ? "dark" : "light"}.png`), animations: "disabled" });
      await page.evaluate(() => {
        window.spellingStorageWrites = [];
        window.spellingApiWrites = [];
        window.spellingOriginalSetItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (name.startsWith("lg:pdf-marks:")) window.spellingStorageWrites.push(name);
          return window.spellingOriginalSetItem.call(this, name, value);
        };
        const originalFetch = window.fetch;
        window.fetch = (input, init) => {
          const method = init?.method || (input instanceof Request ? input.method : "GET");
          const request = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const path = new URL(request, location.href).pathname;
          if (!["GET", "HEAD"].includes(method) && !path.endsWith("/reading-state")) window.spellingApiWrites.push({ method, path });
          return originalFetch(input, init);
        };
      });
      await review.getByRole("tab", { name: "拼写回忆", exact: true }).click();
      await page.keyboard.press("ArrowLeft");
      await page.waitForFunction(() => document.querySelector('[role="tab"][data-state="active"]')?.textContent === "词义回忆");
      await page.keyboard.press("ArrowRight");
      const input = review.getByRole("textbox", { name: "写出原文词句", exact: true });
      const status = review.getByRole("status");
      assert.equal(await review.getByRole("button", { name: "核对拼写", exact: true }).isDisabled(), true);
      assert.equal(await review.getByText("bank", { exact: true }).count(), 0);
      assert.equal(await review.getByText("The bank approved the loan after reviewing the plan.", { exact: true }).count(), 0);
      assert.equal(/bank/i.test(await review.innerText()), false, "personal meaning must not give away a literal answer");
      await input.fill("ban");
      await input.press("Enter");
      await status.filter({ hasText: "与原文拼写不同" }).waitFor();
      assert.equal(await input.inputValue(), "ban");
      await input.fill("Bank");
      await input.press("Enter");
      await status.filter({ hasText: "字母一致，请核对大小写" }).waitFor();
      await input.fill("bank");
      await input.evaluate(element => element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
      await input.press("Enter");
      assert.equal(await status.innerText(), "尚未核对");
      await input.evaluate(element => element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
      await input.press("Enter");
      await status.filter({ hasText: "与原文拼写一致" }).waitFor();
      await page.screenshot({ path: join(output, `checked-${width}-${dark ? "dark" : "light"}.png`), animations: "disabled" });
      await review.getByRole("button", { name: "查看原词", exact: true }).click();
      await review.getByText("The bank approved the loan after reviewing the plan.", { exact: true }).waitFor();
      await review.getByRole("button", { name: "隐藏原词", exact: true }).click();
      await review.getByText("本条已查看原词", { exact: true }).waitFor();
      assert.equal(await review.getByText("bank", { exact: true }).count(), 0);
      await page.evaluate(storageKey => {
        const notes = JSON.parse(localStorage.getItem(storageKey));
        notes[0].vocabulary.document_revision_id = "externally-updated-revision";
        window.spellingOriginalSetItem.call(localStorage, storageKey, JSON.stringify(notes));
        dispatchEvent(new StorageEvent("storage", { key: storageKey }));
      }, key);
      await page.waitForFunction(() => document.querySelector('input[autocomplete="off"][enterkeyhint="done"]')?.value === "");
      assert.equal(await status.innerText(), "尚未核对");
      assert.equal(await review.getByText("本条已查看原词", { exact: true }).count(), 0);
      const updated = await stored();
      const expected = JSON.parse(original);
      expected[0].vocabulary.document_revision_id = "externally-updated-revision";
      assert.deepEqual(JSON.parse(updated), expected);
      await review.getByRole("button", { name: "下一条词句", exact: true }).click();
      assert.equal(await input.inputValue(), "");
      await input.fill("kept  walking");
      await input.press("Enter");
      await status.filter({ hasText: "与原文拼写一致" }).waitFor();
      const fit = await geometry(review);
      assert.deepEqual(fit, { overflowX: false, dialogInside: true, contentFits: true, tabsFit: true });
      await page.setViewportSize({ width, height: 520 });
      await input.click();
      assert.deepEqual(await geometry(review), { overflowX: false, dialogInside: true, contentFits: true, tabsFit: true });
      const inputInside = await input.evaluate(element => { const rect = element.getBoundingClientRect(); return rect.top >= 0 && rect.bottom <= innerHeight + 1; });
      assert.equal(inputInside, true);
      await page.screenshot({ path: join(output, `compact-${width}-${dark ? "dark" : "light"}.png`), animations: "disabled" });
      await page.setViewportSize({ width, height: 1000 });
      await review.getByRole("button", { name: "定位原文", exact: true }).click();
      await review.waitFor({ state: "hidden" });
      assert.equal(await page.getByRole("textbox", { name: "跳转到指定页码", exact: true }).inputValue(), "2");
      review = await openReview();
      assert.equal(await review.getByRole("tab", { name: "词义回忆", exact: true }).getAttribute("aria-selected"), "true");
      await review.getByRole("tab", { name: "拼写回忆", exact: true }).click();
      assert.equal(await review.getByRole("textbox", { name: "写出原文词句", exact: true }).inputValue(), "");
      await page.keyboard.press("Escape");
      await review.waitFor({ state: "hidden" });
      assert.equal(await stored(), updated);
      assert.deepEqual(await page.evaluate(() => window.spellingStorageWrites), []);
      assert.deepEqual(await page.evaluate(() => window.spellingApiWrites), []);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingModelRequests), "0");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingSessionCreates), "0");
      assert.deepEqual(errors, []);
      const result = { width, dark, meaningDefaultPreserved: true, targetHidden: true, personalClueMasked: true, wrongDraftRetained: true, capitalizationSeparate: true, imeSafe: true, explicitReveal: true, sourceRevisionResetsDraft: true, phraseRecall: true, sourceNavigation: true, noStoredAnswersOrApiWrites: true, compactInputVisible: true, fit, errors: [...errors] };
      results.push(result);
      console.log(JSON.stringify(result));
    }
    await page.goto(`${url}&en&noProviders`, { waitUntil: "domcontentloaded" });
    await seed();
    const englishReview = await openReview(true);
    await englishReview.getByRole("tab", { name: "Spelling recall", exact: true }).click();
    assert.deepEqual(await geometry(englishReview), { overflowX: false, dialogInside: true, contentFits: true, tabsFit: true });
    await englishReview.getByRole("textbox", { name: "Recall the source word or phrase", exact: true }).fill("bank");
    await englishReview.getByRole("button", { name: "Check spelling", exact: true }).click();
    await englishReview.getByText("Spelling matches the source", { exact: true }).waitFor();
    await page.screenshot({ path: join(output, `english-${width}.png`), animations: "disabled" });
    assert.deepEqual(errors, []);
    results.push({ width, englishControls: true, englishTabsFit: true, noProviderRequired: true });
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
