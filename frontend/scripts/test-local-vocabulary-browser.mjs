import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-local-vocabulary");
await mkdir(output, { recursive: true });
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5340";
const url = `${origin}/scripts/fixtures/english-reading.html?localVocabulary`;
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
    const seed = (outsidePage = false) => page.evaluate(async outsidePage => {
      const { readerVocabularyNotes } = await import("/src/test/fixtures/reader-vocabulary.ts");
      const first = structuredClone(readerVocabularyNotes[0]);
      const second = { ...structuredClone(readerVocabularyNotes[1]), id: first.id, page: outsidePage ? 99 : 2,
        vocabulary: { ...readerVocabularyNotes[1].vocabulary, source_title: "Second reading.pdf", document_revision_id: "second-reading-revision", chunk_id: "second-reading-chunk-2" } };
      localStorage.setItem('lg:pdf-marks:["local","preview","english-reading"]', JSON.stringify([first, { id: "legacy-bookmark", kind: "bookmark", page: 1, text: "Keep bookmark", rects: [], unknown_metadata: "keep" }]));
      localStorage.setItem('lg:pdf-marks:["local","preview","english-reading-second"]', JSON.stringify([second]));
      for (const tuple of [["another-account", "preview", "english-reading"], ["local", "another-workspace", "english-reading"], ["local", "preview", "unavailable-file"]]) {
        localStorage.setItem("lg:pdf-marks:" + JSON.stringify(tuple), JSON.stringify([{ ...first, text: "outside-scope-secret" }]));
      }
      dispatchEvent(new StorageEvent("storage", { key: null }));
    }, outsidePage);
    const open = async query => {
      await page.goto(`${url}&${query}`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: /^(资料库|Sources|Library)$/ }).waitFor();
    };
    const collection = async (english = false) => {
      await page.getByRole("button", { name: english ? "Local vocabulary" : "本机词句", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: english ? "Local vocabulary" : "本机词句", exact: true });
      await dialog.waitFor();
      return dialog;
    };
    const stored = () => page.evaluate(() => ["english-reading", "english-reading-second"].map(id => localStorage.getItem("lg:pdf-marks:" + JSON.stringify(["local", "preview", id]))));
    for (const dark of [false, true]) {
      const theme = dark ? "dark&" : "";
      const suffix = `${width}-${dark ? "dark" : "light"}`;
      await open(`${theme}beforeCollection`);
      await seed();
      await page.screenshot({ path: join(output, `before-${suffix}.png`), animations: "disabled" });
      await open(theme);
      await seed();
      const original = await stored();
      await page.screenshot({ path: join(output, `after-${suffix}.png`), animations: "disabled" });
      await page.evaluate(() => {
        window.localVocabularyReads = [];
        window.localVocabularyWrites = [];
        window.localVocabularyKeyScans = 0;
        const get = Storage.prototype.getItem;
        const set = Storage.prototype.setItem;
        const key = Storage.prototype.key;
        Storage.prototype.getItem = function (name) { if (name.startsWith("lg:pdf-marks:")) window.localVocabularyReads.push(name); return get.call(this, name); };
        Storage.prototype.setItem = function (name, value) { if (name.startsWith("lg:pdf-marks:")) window.localVocabularyWrites.push(name); return set.call(this, name, value); };
        Storage.prototype.key = function (index) { window.localVocabularyKeyScans++; return key.call(this, index); };
      });
      let dialog = await collection();
      assert.equal(await dialog.getByRole("button", { name: "重新读取本机词句", exact: true }).isVisible(), true);
      const list = dialog.getByRole("list", { name: "本机词句列表", exact: true });
      assert.equal(await list.getByRole("listitem").count(), 2);
      assert.equal((await dialog.innerText()).includes("outside-scope-secret"), false);
      await dialog.getByRole("searchbox", { name: "搜索本机词句", exact: true }).fill("loan");
      assert.equal(await list.getByRole("listitem").count(), 1);
      await dialog.getByRole("combobox", { name: "按来源资料筛选", exact: true }).selectOption("english-reading-second");
      assert.equal(await list.getByRole("listitem").count(), 0);
      await dialog.getByRole("searchbox", { name: "搜索本机词句", exact: true }).fill("");
      assert.equal(await list.getByRole("listitem").count(), 1);
      await dialog.getByRole("combobox", { name: "按来源资料筛选", exact: true }).selectOption("all");
      await dialog.getByRole("button", { name: "词句自测", exact: true }).click();
      const review = page.getByRole("dialog", { name: "词句自测", exact: true });
      await review.getByRole("button", { name: "查看释义", exact: true }).click();
      await review.getByRole("button", { name: "下一条词句", exact: true }).click();
      await review.getByRole("heading", { name: "kept walking", exact: true }).waitFor();
      assert.equal(await review.getByText("继续走下去。", { exact: true }).count(), 0, "duplicate raw IDs must not carry a revealed answer across files");
      await page.keyboard.press("Escape");
      await review.waitFor({ state: "hidden" });
      assert.equal(await dialog.isVisible(), true);
      const fit = await dialog.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return { overflowX: document.documentElement.scrollWidth > innerWidth, dialogInside: rect.left >= 0 && rect.right <= innerWidth + 1 && rect.top >= 0 && rect.bottom <= innerHeight + 1, contentFits: element.scrollWidth <= element.clientWidth + 1 };
      });
      assert.deepEqual(fit, { overflowX: false, dialogInside: true, contentFits: true });
      await page.screenshot({ path: join(output, `collection-${suffix}.png`), animations: "disabled" });
      await list.getByRole("button", { name: "打开原文：Second reading.pdf · 第 2 页", exact: true }).click();
      await page.getByRole("heading", { name: "Second reading.pdf", exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector('input[aria-label="跳转到指定页码"]')?.value === "2");
      assert.equal(await page.locator("[data-reader-mark-notice]").count(), 0);
      await page.screenshot({ path: join(output, `source-${suffix}.png`), animations: "disabled" });
      assert.deepEqual(await stored(), original);
      const evidence = await page.evaluate(() => ({ reads: [...new Set(window.localVocabularyReads)], writes: window.localVocabularyWrites, scans: window.localVocabularyKeyScans }));
      assert.deepEqual(evidence.reads.toSorted(), ['lg:pdf-marks:["local","preview","english-reading"]', 'lg:pdf-marks:["local","preview","english-reading-second"]'].toSorted());
      assert.deepEqual(evidence.writes, []);
      assert.equal(evidence.scans, 0);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingModelRequests), "0");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingSessionCreates), "0");
      assert.deepEqual(errors, []);
      const result = { width, dark, actualLibraryEntry: true, exactScopedReadsNoEnumeration: true, sourceAndContextFilter: true, duplicateIdsIsolatedInReview: true, correctOriginalFileAndPage: true, notesUnchanged: true, noModelOrSessionCreation: true, fit, errors: [...errors] };
      results.push(result);
      console.log(JSON.stringify(result));
    }
    for (const stale of [true, false]) {
      await open(stale ? "staleLocalSource" : "");
      await seed(!stale);
      const original = await stored();
      const dialog = await collection();
      await dialog.getByRole("button", { name: stale ? "打开原文：Second reading.pdf · 第 2 页" : "打开原文：Second reading.pdf · 第 99 页", exact: true }).click();
      await page.locator("[data-reader-mark-notice]").filter({ hasText: stale ? "词句来源版本暂不可核对" : "词句页码超出当前原文范围" }).waitFor();
      assert.equal(await page.getByRole("textbox", { name: "跳转到指定页码", exact: true }).inputValue(), "1");
      assert.deepEqual(await stored(), original);
    }
    await open("en&noProviders");
    await seed();
    const english = await collection(true);
    assert.equal(await english.getByRole("button", { name: "Reload local vocabulary", exact: true }).isVisible(), true);
    assert.equal(await english.evaluate(element => element.scrollWidth <= element.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth), true);
    await english.getByRole("searchbox", { name: "Search local vocabulary", exact: true }).fill("loan");
    assert.equal(await english.getByRole("list", { name: "Local vocabulary list", exact: true }).getByRole("listitem").count(), 1);
    await english.getByRole("button", { name: "Vocabulary self-review", exact: true }).click();
    await page.getByRole("dialog", { name: "Vocabulary self-review", exact: true }).getByRole("button", { name: "Reveal meaning", exact: true }).click();
    assert.deepEqual(errors, []);
    results.push({ width, staleRevisionNotGuessed: true, outOfRangeNotClamped: true, englishControls: true, noProviderRequired: true });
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
