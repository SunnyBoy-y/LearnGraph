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
const output = join(process.cwd(), "..", "artifacts", "english-vocabulary-capacity");
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
try {
  for (const width of [1440, 390, 320]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 } });
    const page = await context.newPage();
    page.setDefaultTimeout(60000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${origin}/scripts/fixtures/english-reading.html?localVocabulary`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "资料库", exact: true }).waitFor();
    const original = await page.evaluate(() => ["english-reading", "english-reading-second"].map(id => localStorage.getItem("lg:pdf-marks:" + JSON.stringify(["local", "preview", id]))));
    assert.ok(original.every(Boolean));
    await page.getByRole("button", { name: "本机词句", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "本机词句", exact: true });
    const search = dialog.getByRole("searchbox", { name: "搜索本机词句", exact: true });
    const source = dialog.getByRole("combobox", { name: "按来源资料筛选", exact: true });
    const list = dialog.getByRole("list", { name: "本机词句列表", exact: true });
    const reload = dialog.getByRole("button", { name: "重新读取本机词句", exact: true });
    await search.fill("bank");
    await source.selectOption("english-reading");
    assert.equal(await list.getByRole("listitem").count(), 1);
    await page.evaluate(() => {
      const get = Storage.prototype.getItem;
      const set = Storage.prototype.setItem;
      window.localSync = { reads: 0, writes: 0, blocked: false };
      Storage.prototype.getItem = function (key) {
        if (key.startsWith("lg:pdf-marks:")) {
          window.localSync.reads++;
          if (window.localSync.blocked) throw new DOMException("Fixture blocked storage", "SecurityError");
        }
        return get.call(this, key);
      };
      Storage.prototype.setItem = function (key, value) { if (key.startsWith("lg:pdf-marks:")) window.localSync.writes++; return set.call(this, key, value); };
      const key = 'lg:pdf-marks:["local","preview","english-reading"]';
      const marks = JSON.parse(get.call(localStorage, key));
      marks[0].note = "Direct edit awaiting explicit reload";
      set.call(localStorage, key, JSON.stringify(marks));
    });
    assert.equal(await list.getByText("Direct edit awaiting explicit reload", { exact: true }).count(), 0);
    await reload.click();
    await list.getByText("Direct edit awaiting explicit reload", { exact: true }).waitFor();
    assert.equal(await search.inputValue(), "bank");
    assert.equal(await source.inputValue(), "english-reading");
    await page.evaluate(() => { window.localSync.reads = 0; dispatchEvent(new CustomEvent("lg:pdf-marks:changed", { detail: { key: 'lg:pdf-marks:["other-account","preview","english-reading"]' } })); });
    await search.fill("bank ");
    assert.equal(await page.evaluate(() => window.localSync.reads), 0);

    // A separate same-origin tab exercises the browser's real storage event.
    const peer = await context.newPage();
    await peer.route("**/local-vocabulary-storage-peer", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Isolated storage peer</title>" }));
    await peer.goto(`${origin}/local-vocabulary-storage-peer`);
    await peer.evaluate(() => {
      const key = 'lg:pdf-marks:["local","preview","english-reading"]';
      const marks = JSON.parse(localStorage.getItem(key));
      marks[0].note = "Native cross-tab update";
      localStorage.setItem(key, JSON.stringify(marks));
    });
    await list.getByText("Native cross-tab update", { exact: true }).waitFor();
    await peer.evaluate(() => localStorage.removeItem('lg:pdf-marks:["local","preview","english-reading"]'));
    await dialog.getByText("没有匹配的本机词句", { exact: true }).waitFor();
    await peer.evaluate(raw => localStorage.setItem('lg:pdf-marks:["local","preview","english-reading"]', raw), original[0]);
    assert.equal(await list.getByRole("listitem").count(), 1);
    await peer.close();
    await page.bringToFront();
    await page.evaluate(() => { window.localSync.blocked = true; });
    await reload.click();
    await dialog.getByRole("alert").filter({ hasText: "未能完整读取" }).waitFor();
    await page.evaluate(() => { window.localSync.blocked = false; });
    await reload.click();
    await dialog.getByRole("alert").waitFor({ state: "hidden" });
    assert.equal(await list.getByRole("listitem").count(), 1);
    assert.equal(await search.inputValue(), "bank ");
    assert.equal(await source.inputValue(), "english-reading");
    const final = await page.evaluate(() => ({ writes: window.localSync.writes, raw: ["english-reading", "english-reading-second"].map(id => localStorage.getItem("lg:pdf-marks:" + JSON.stringify(["local", "preview", id]))), model: document.documentElement.dataset.readingModelRequests, sessions: document.documentElement.dataset.readingSessionCreates }));
    assert.equal(final.writes, 0);
    assert.deepEqual(final.raw, original);
    assert.equal(final.model, "0");
    assert.equal(final.sessions, "0");
    assert.deepEqual(errors, []);
    await page.screenshot({ path: join(output, `sync-${width}.png`), animations: "disabled" });
    const result = { width, explicitReloadPreservesFilters: true, foreignNotificationIgnored: true, nativeCrossTabUpdateAndRemoval: true, blockedStorageRecovery: true, uiNoteWrites: 0, originalNotesRestored: true, modelOrSessionCalls: 0, errors };
    results.push(result);
    console.log(JSON.stringify(result));
    await context.close();
  }
  await writeFile(join(output, "sync-verification.json"), JSON.stringify(results, null, 2));
} finally { await browser.close(); }
