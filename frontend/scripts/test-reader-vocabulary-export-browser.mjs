import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { csvParse } from "d3-dsv";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-vocabulary-export");
await mkdir(output, { recursive: true });
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5340";
const url = `${origin}/scripts/fixtures/english-reading.html?exportVocabulary`;
const key = 'lg:pdf-marks:["local","preview","english-reading"]';
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
let activePage;
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, acceptDownloads: true });
    activePage = page;
    page.setDefaultTimeout(45000);
    const errors = [];
    const downloads = [];
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    page.on("download", download => downloads.push(download));
    const stored = () => page.evaluate(storageKey => localStorage.getItem(storageKey), key);
    const seed = () => page.evaluate(async storageKey => {
      const { readerVocabularyNotes } = await import("/src/test/fixtures/reader-vocabulary.ts");
      const notes = structuredClone(readerVocabularyNotes);
      notes[0].note = '=1+1\nA "personal", meaning';
      notes[0].custom_secret = "unknown-field-must-not-export";
      notes[0].vocabulary.custom_secret = "unknown-context-field-must-not-export";
      notes.push({ id: "legacy-bookmark", page: 1, kind: "bookmark", text: "Keep bookmark", rects: [], custom_metadata: "preserve" },
        { id: "ordinary-note", page: 2, kind: "note", text: "ordinary", note: "loan ordinary note must not export", rects: [] });
      localStorage.setItem(storageKey, JSON.stringify(notes));
      for (const parts of [["other-account", "preview", "english-reading"], ["local", "another-workspace", "english-reading"], ["local", "preview", "another-file"]]) {
        localStorage.setItem("lg:pdf-marks:" + JSON.stringify(parts), JSON.stringify([{ ...notes[0], text: "outside-scope-secret" }]));
      }
      dispatchEvent(new StorageEvent("storage", { key: storageKey }));
    }, key);
    const openMarks = async (english = false) => {
      await page.getByRole("heading", { name: "English reading.pdf", exact: true }).waitFor();
      const panel = page.getByRole("region", { name: english ? "Reading marks" : "阅读标记", exact: true });
      if (!(await panel.isVisible())) {
        const tabs = page.locator(".document-pane-tabs");
        if (await tabs.isVisible()) await tabs.getByRole("tab", { name: /^(原文|Original text)$/ }).click();
        await page.locator(".document-pdf-text-layer span").filter({ hasText: "The bank approved" }).first().waitFor();
        if (await tabs.isVisible()) await tabs.getByRole("tab", { name: /^(定位|Locate|Outline)$/ }).click();
        else await page.locator(".doc-outline-toggle").click();
      }
      return panel;
    };
    const exportDialog = async (panel, english = false) => {
      await panel.getByRole("button", { name: english ? "Export vocabulary" : "导出词句", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: english ? "Export vocabulary" : "导出词句", exact: true });
      await dialog.waitFor();
      return dialog;
    };
    const save = async (dialog, filename, english = false) => {
      const event = page.waitForEvent("download");
      await dialog.getByRole("button", { name: english ? "Start export" : "开始导出", exact: true }).click();
      const download = await event;
      assert.equal(await download.failure(), null);
      const path = join(output, filename);
      await download.saveAs(path);
      await dialog.waitFor({ state: "hidden" });
      return { content: await readFile(path, "utf8"), name: download.suggestedFilename() };
    };
    for (const dark of [false, true]) {
      const theme = dark ? "&dark" : "";
      const suffix = `${width}-${dark ? "dark" : "light"}`;
      await page.goto(`${url}&beforeExport${theme}`, { waitUntil: "domcontentloaded" });
      await seed();
      await openMarks();
      await page.screenshot({ path: join(output, `before-${suffix}.png`), animations: "disabled" });
      await page.goto(`${url}${theme}`, { waitUntil: "domcontentloaded" });
      await seed();
      const original = await stored();
      const originalNotes = JSON.parse(original);
      const panel = await openMarks();
      await page.screenshot({ path: join(output, `after-${suffix}.png`), animations: "disabled" });
      await page.evaluate(() => {
        window.vocabularyExportWrites = [];
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (name.startsWith("lg:pdf-marks:")) window.vocabularyExportWrites.push(name);
          return setItem.call(this, name, value);
        };
      });
      const initialDownloads = downloads.length;
      let dialog = await exportDialog(panel);
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      assert.equal(downloads.length, initialDownloads);
      await panel.getByRole("searchbox").fill("loan");
      dialog = await exportDialog(panel);
      assert.equal(await dialog.locator("[data-vocabulary-export-preview] > li").count(), 1);
      const fit = await dialog.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return { overflowX: document.documentElement.scrollWidth > innerWidth, dialogInside: rect.left >= 0 && rect.right <= innerWidth + 1 && rect.top >= 0 && rect.bottom <= innerHeight + 1, contentFits: element.scrollWidth <= element.clientWidth + 1 };
      });
      assert.deepEqual(fit, { overflowX: false, dialogInside: true, contentFits: true });
      await page.screenshot({ path: join(output, `dialog-${suffix}.png`), animations: "disabled" });
      const csv = await save(dialog, `filtered-${suffix}.csv`);
      assert.ok(csv.content.startsWith("\uFEFF"));
      const rows = csvParse(csv.content.slice(1));
      assert.equal(rows.length, 1);
      assert.equal(rows[0]["词句"], "bank");
      assert.equal(rows[0]["个人释义"], "'" + originalNotes[0].note);
      assert.equal(rows[0]["原文语境"], originalNotes[0].vocabulary.context);
      assert.equal(rows[0]["文件 ID"], "english-reading");
      assert.match(csv.name, /^learngraph-vocabulary-.*\.csv$/);
      dialog = await exportDialog(panel);
      await dialog.getByRole("combobox", { name: "导出格式", exact: true }).click();
      await page.getByRole("option", { name: /^JSON/ }).click();
      const json = JSON.parse((await save(dialog, `filtered-${suffix}.json`)).content);
      assert.equal(json.schema, "learngraph.vocabulary-export");
      assert.equal(json.version, 1);
      assert.equal(json.notes.length, 1);
      assert.equal(json.notes[0].note, originalNotes[0].note);
      assert.deepEqual(json.notes[0].rects, originalNotes[0].rects);
      assert.equal(json.notes[0].vocabulary.document_revision_id, originalNotes[0].vocabulary.document_revision_id);
      assert.equal(json.source.file_id, "english-reading");
      assert.equal(json.source.workspace_id, "preview");
      assert.equal(JSON.stringify(json).includes("secret"), false);
      await panel.getByRole("searchbox").fill("");
      dialog = await exportDialog(panel);
      await dialog.getByRole("combobox", { name: "导出格式", exact: true }).click();
      await page.getByRole("option", { name: /^JSON/ }).click();
      const all = JSON.parse((await save(dialog, `all-${suffix}.json`)).content);
      assert.deepEqual(all.notes.map(note => note.text), ["bank", "kept walking"]);
      const beforeFailure = downloads.length;
      await page.evaluate(() => { window.__lgNativeSaveBlob = Object.assign(async () => { throw new Error("Injected native save failure"); }, { maxBytes: 2 * 1024 ** 3 }); });
      dialog = await exportDialog(panel);
      await dialog.getByRole("button", { name: "开始导出", exact: true }).click();
      await dialog.getByRole("alert").waitFor();
      assert.equal(downloads.length, beforeFailure);
      await page.evaluate(() => { delete window.__lgNativeSaveBlob; });
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await panel.getByRole("searchbox").fill("no-matching-vocabulary");
      assert.equal(await panel.getByRole("button", { name: "导出词句", exact: true }).isDisabled(), true);
      assert.equal(await stored(), original);
      assert.deepEqual(await page.evaluate(() => window.vocabularyExportWrites), []);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingModelRequests), "0");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingSessionCreates), "0");
      assert.deepEqual(errors, []);
      const result = { width, dark, explicitDownloadOnly: true, filteredCsvParsed: true, exactJsonValuesAndLocations: true, noOtherAccountWorkspaceOrFileData: true, unknownFieldsExcluded: true, legacyMarksUnchanged: true, nativeFailureNoFallbackDownload: true, noNoteWrites: true, fit, errors: [...errors] };
      results.push(result);
      console.log(JSON.stringify(result));
    }
    await page.goto(`${url}&en&noProviders`, { waitUntil: "domcontentloaded" });
    await seed();
    const panel = await openMarks(true);
    const dialog = await exportDialog(panel, true);
    await dialog.getByRole("combobox", { name: "Export format", exact: true }).click();
    await page.getByRole("option", { name: /^JSON/ }).click();
    const json = JSON.parse((await save(dialog, `english-${width}.json`, true)).content);
    assert.equal(json.notes.length, 2);
    assert.deepEqual(errors, []);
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
