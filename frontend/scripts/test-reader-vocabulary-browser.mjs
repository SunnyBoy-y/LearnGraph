import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-vocabulary-notes");
await mkdir(output, { recursive: true });
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5338";
const url = `${origin}/scripts/fixtures/english-reading.html`;
const key = 'lg:pdf-marks:["local","preview","english-reading"]';
const sentence = "The bank approved the loan after reviewing the plan.";
const legacy = { id: "legacy-bookmark", page: 2, kind: "bookmark", text: "Keep this existing bookmark", rects: [], custom_metadata: "preserve" };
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
    const stored = () => page.evaluate(storageKey => JSON.parse(localStorage.getItem(storageKey) ?? "[]"), key);
    const reset = () => page.evaluate(({ storageKey, mark }) => {
      localStorage.setItem(storageKey, JSON.stringify([mark]));
      dispatchEvent(new StorageEvent("storage", { key: storageKey }));
    }, { storageKey: key, mark: legacy });
    const reader = async () => {
      await page.getByRole("heading", { name: "English reading.pdf", exact: true }).waitFor();
      const tabs = page.locator(".document-pane-tabs");
      if (await tabs.isVisible()) await tabs.getByRole("tab", { name: /^(原文|Original text)$/ }).click();
      await page.locator(".document-pdf-text-layer span").filter({ hasText: sentence }).first().waitFor();
    };
    const select = async target => {
      await reader();
      await page.evaluate(async () => {
        getSelection()?.removeAllRanges();
        document.dispatchEvent(new Event("selectionchange"));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      await page.locator(".document-pdf-text-layer").first().evaluate((layer, text) => {
        const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const start = node.textContent.indexOf(text);
          if (start < 0) continue;
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, start + text.length);
          getSelection().addRange(range);
          document.dispatchEvent(new Event("selectionchange"));
          return;
        }
        throw new Error(`Missing source text: ${text}`);
      }, target);
      await page.getByRole("button", { name: /^(英语精读|English close reading)$/ }).click();
    };
    const openEditor = async (target = "bank", english = false) => {
      await select(target);
      await page.getByRole("menuitem", { name: english ? "Save vocabulary note" : "记词句笔记", exact: true }).click();
      const editor = page.getByRole("dialog", { name: english ? "Add vocabulary note" : "添加词句笔记", exact: true });
      await editor.waitFor();
      return editor;
    };
    const openMarks = async (english = false) => {
      const panel = page.getByRole("region", { name: english ? "Reading marks" : "阅读标记", exact: true });
      if (!(await panel.isVisible())) {
        const tabs = page.locator(".document-pane-tabs");
        if (await tabs.isVisible()) await tabs.getByRole("tab", { name: /^(定位|Outline|Locate)$/ }).click();
        else await page.locator(".doc-outline-toggle").click();
      }
      await panel.waitFor();
      return panel;
    };
    const open = async query => {
      await page.goto(`${url}?vocabulary&${query}`, { waitUntil: "domcontentloaded" });
      await reader();
    };
    for (const dark of [false, true]) {
      const theme = dark ? "dark&" : "";
      await open(`${theme}beforeVocabulary`);
      await reset();
      await select("bank");
      await page.getByRole("menuitem", { name: "语境释义", exact: true }).waitFor();
      await page.screenshot({ path: join(output, `before-${width}-${dark ? "dark" : "light"}.png`) });
      await open(theme);
      await reset();
      let editor = await openEditor();
      assert.equal(await editor.getByRole("button", { name: "保存词句", exact: true }).isDisabled(), true);
      assert.deepEqual(await stored(), [legacy], "opening must not save a placeholder");
      await editor.getByRole("button", { name: "取消", exact: true }).click();
      await editor.waitFor({ state: "hidden" });
      assert.deepEqual(await stored(), [legacy], "cancel must not create a note");
      editor = await openEditor();
      await editor.getByRole("textbox", { name: "本句释义", exact: true }).fill("本句中的银行，而非河岸。");
      await page.screenshot({ path: join(output, `editor-${width}-${dark ? "dark" : "light"}.png`) });
      await editor.getByRole("button", { name: "保存词句", exact: true }).click();
      await editor.waitFor({ state: "hidden" });
      const saved = await stored();
      assert.equal(saved.length, 2);
      assert.deepEqual(saved[0], legacy);
      assert.equal(saved[1].kind, "note");
      assert.equal(saved[1].text, "bank");
      assert.equal(saved[1].vocabulary.context, sentence);
      assert.equal(saved[1].vocabulary.document_revision_id, "english-reading-revision");
      assert.equal(saved[1].vocabulary.chunk_id, "english-reading-chunk-1");
      assert.ok(saved[1].rects.length && saved[1].rects.every(rect => Object.values(rect).every(Number.isFinite)));
      let panel = await openMarks();
      await page.screenshot({ path: join(output, `saved-${width}-${dark ? "dark" : "light"}.png`) });
      const beforeReview = JSON.stringify(await stored());
      await panel.getByRole("button", { name: "词句自测", exact: true }).click();
      let review = page.getByRole("dialog", { name: "词句自测", exact: true });
      await review.getByRole("heading", { name: "bank", exact: true }).waitFor();
      assert.equal(await review.getByText(saved[1].note, { exact: true }).count(), 0);
      await page.screenshot({ path: join(output, `recall-${width}-${dark ? "dark" : "light"}.png`) });
      await review.getByRole("button", { name: "查看释义", exact: true }).click();
      await review.getByText(saved[1].note, { exact: true }).waitFor();
      assert.equal(JSON.stringify(await stored()), beforeReview, "revealing a meaning must not grade or rewrite notes");
      const geometry = await review.evaluate(element => {
        const box = element.getBoundingClientRect();
        return { overflowX: document.documentElement.scrollWidth > innerWidth, dialogInside: box.left >= 0 && box.right <= innerWidth + 1 && box.top >= 0 && box.bottom <= innerHeight + 1, contentFits: element.scrollWidth <= element.clientWidth + 1 };
      });
      assert.deepEqual(geometry, { overflowX: false, dialogInside: true, contentFits: true });
      await page.screenshot({ path: join(output, `meaning-${width}-${dark ? "dark" : "light"}.png`) });
      await review.getByRole("button", { name: "定位原文", exact: true }).click();
      await review.waitFor({ state: "hidden" });
      await page.locator('.document-learning-main[data-pane-active="true"]').waitFor();
      await page.getByRole("textbox", { name: "跳转到指定页码", exact: true }).waitFor();
      assert.equal(await page.getByRole("textbox", { name: "跳转到指定页码", exact: true }).inputValue(), "1");
      panel = await openMarks();
      await panel.getByRole("button", { name: "编辑第 1 页词句", exact: true }).click();
      editor = page.getByRole("dialog", { name: "编辑词句笔记", exact: true });
      await editor.getByRole("textbox", { name: "本句释义", exact: true }).fill("修订：本句指金融机构。");
      await editor.getByRole("button", { name: "保存词句", exact: true }).click();
      await editor.waitFor({ state: "hidden" });
      let revised = await stored();
      assert.equal(revised[1].id, saved[1].id);
      assert.equal(revised[1].note, "修订：本句指金融机构。");
      assert.deepEqual(revised[1].vocabulary, saved[1].vocabulary);
      assert.deepEqual(revised[1].rects, saved[1].rects);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "English reading.pdf", exact: true }).waitFor();
      panel = await openMarks();
      await panel.getByText("修订：本句指金融机构。", { exact: true }).waitFor();
      assert.deepEqual(await stored(), revised, "reload must preserve source and meaning");
      editor = await openEditor("loan");
      await editor.getByRole("textbox", { name: "本句释义", exact: true }).fill("贷款。");
      await editor.getByRole("button", { name: "保存词句", exact: true }).click();
      await editor.waitFor({ state: "hidden" });
      panel = await openMarks();
      await panel.getByRole("button", { name: "词句自测", exact: true }).click();
      review = page.getByRole("dialog", { name: "词句自测", exact: true });
      await review.getByRole("button", { name: "下一条词句", exact: true }).click();
      await review.getByRole("heading", { name: "loan", exact: true }).waitFor();
      assert.equal(await review.getByText("贷款。", { exact: true }).count(), 0);
      await page.keyboard.press("Escape");
      await review.waitFor({ state: "hidden" });
      revised = await stored();
      editor = await openEditor("approved");
      await editor.getByRole("textbox", { name: "本句释义", exact: true }).fill("保存失败时应保留的草稿");
      await page.evaluate(storageKey => {
        const original = Storage.prototype.setItem;
        window.restoreVocabularyStorage = () => { Storage.prototype.setItem = original; };
        Storage.prototype.setItem = function (name, value) {
          if (name === storageKey) throw new DOMException("Injected quota failure", "QuotaExceededError");
          return original.call(this, name, value);
        };
      }, key);
      await editor.getByRole("button", { name: "保存词句", exact: true }).click();
      assert.equal(await editor.isVisible(), true);
      assert.equal(await editor.getByRole("textbox", { name: "本句释义", exact: true }).inputValue(), "保存失败时应保留的草稿");
      assert.deepEqual(await stored(), revised, "a failed write must not replace existing records");
      await page.evaluate(() => window.restoreVocabularyStorage());
      await editor.getByRole("button", { name: "取消", exact: true }).click();
      await editor.waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingModelRequests), "0");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingSessionCreates), "0");
      assert.deepEqual(errors, []);
      const result = { width, dark, nativePdfSource: true, explicitLocalSave: true, legacyPreserved: true, editAndReload: true, selfReviewNoWrites: true, sourceNavigation: true, quotaFailureRetainsDraft: true, modelRequests: 0, ...geometry, errors: [...errors] };
      results.push(result);
      console.log(JSON.stringify(result));
    }
    await open("en");
    await reset();
    const englishEditor = await openEditor("bank", true);
    await englishEditor.getByRole("textbox", { name: "Meaning in this context", exact: true }).fill("A financial institution in this sentence.");
    await englishEditor.getByRole("button", { name: "Save vocabulary note", exact: true }).click();
    await englishEditor.waitFor({ state: "hidden" });
    const englishPanel = await openMarks(true);
    await englishPanel.getByRole("button", { name: "Vocabulary self-review", exact: true }).click();
    await page.getByRole("dialog", { name: "Vocabulary self-review", exact: true }).getByRole("button", { name: "Reveal meaning", exact: true }).click();
    await open("noProviders");
    await reset();
    const withoutProvider = await openEditor();
    await withoutProvider.getByRole("textbox", { name: "本句释义", exact: true }).fill("无需模型的个人释义");
    await withoutProvider.getByRole("button", { name: "保存词句", exact: true }).click();
    await withoutProvider.waitFor({ state: "hidden" });
    assert.equal((await stored())[1].note, "无需模型的个人释义");
    results.push({ width, englishControls: true, noProviderRequired: true });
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
