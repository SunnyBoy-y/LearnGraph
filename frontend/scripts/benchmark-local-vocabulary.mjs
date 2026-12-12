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
const stage = process.env.LEARNGRAPH_VOCABULARY_BENCH_STAGE || "after";
assert.ok(["before", "after"].includes(stage));
const output = join(process.cwd(), "..", "artifacts", "english-vocabulary-capacity");
await mkdir(output, { recursive: true });
if (stage === "before") {
  const exists = await readFile(join(output, "before.json")).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
  assert.equal(exists, false, "The measured baseline already exists and will not be overwritten.");
}
const hashes = {};
for (const path of ["src/features/resources/local-vocabulary.ts", "src/features/resources/reader-marks.ts", "src/features/resources/local-vocabulary-dialog.tsx", "scripts/fixtures/english-reading.html"]) {
  hashes[path] = createHash("sha256").update(await readFile(path)).digest("hex");
}
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5340";
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    page.setDefaultTimeout(60000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${origin}/scripts/fixtures/english-reading.html?vocabularyCapacity`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "本机词句", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "本机词句", exact: true });
    await dialog.getByRole("status").filter({ hasText: "1500 条词句" }).waitFor();
    const raw = await page.evaluate(() => Array.from({ length: 60 }, (_, index) => localStorage.getItem("lg:pdf-marks:" + JSON.stringify(["local", "preview", `vocabulary-capacity-${index}`]))));
    assert.ok(raw.every(Boolean));
    const datasetHash = createHash("sha256").update(JSON.stringify(raw)).digest("hex");
    const dataChars = raw.reduce((sum, value) => sum + value.length, 0);
    await page.evaluate(() => {
      window.capacityMetrics = { reads: 0, noteWrites: 0, snapshotCalls: 0, snapshotMs: 0 };
      const get = Storage.prototype.getItem;
      const set = Storage.prototype.setItem;
      const stringify = JSON.stringify;
      Storage.prototype.getItem = function (key) { if (key.startsWith("lg:pdf-marks:")) window.capacityMetrics.reads++; return get.call(this, key); };
      Storage.prototype.setItem = function (key, value) { if (key.startsWith("lg:pdf-marks:")) window.capacityMetrics.noteWrites++; return set.call(this, key, value); };
      JSON.stringify = function (value, ...args) {
        const snapshot = value && typeof value === "object" && Array.isArray(value.scope) && Array.isArray(value.items) && value.items.length === 60;
        if (!snapshot) return stringify.call(JSON, value, ...args);
        const started = performance.now();
        const result = stringify.call(JSON, value, ...args);
        window.capacityMetrics.snapshotCalls++;
        window.capacityMetrics.snapshotMs += performance.now() - started;
        return result;
      };
    });
    const input = dialog.getByRole("searchbox", { name: "搜索本机词句", exact: true });
    const list = dialog.getByRole("list", { name: "本机词句列表", exact: true });
    const trials = [];
    for (let run = 0; run < 3; run++) {
      await input.fill("");
      assert.equal(await list.getByRole("listitem").count(), 20);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.evaluate(() => { window.capacityMetrics = { reads: 0, noteWrites: 0, snapshotCalls: 0, snapshotMs: 0 }; });
      const query = "term-59-24";
      const started = performance.now();
      for (let index = 1; index <= query.length; index++) await input.fill(query.slice(0, index));
      await list.getByText(query, { exact: true }).waitFor();
      assert.equal(await list.getByRole("listitem").count(), 1);
      const elapsedMs = performance.now() - started;
      const metrics = await page.evaluate(() => window.capacityMetrics);
      assert.equal(metrics.noteWrites, 0);
      if (stage === "after") { assert.equal(metrics.reads, 0); assert.equal(metrics.snapshotCalls, 0); }
      trials.push({ run: run + 1, prefixEdits: query.length, automationWallMs: Math.round(elapsedMs * 100) / 100, ...metrics, snapshotMs: Math.round(metrics.snapshotMs * 100) / 100 });
    }
    const finalRaw = await page.evaluate(() => Array.from({ length: 60 }, (_, index) => localStorage.getItem("lg:pdf-marks:" + JSON.stringify(["local", "preview", `vocabulary-capacity-${index}`]))));
    assert.deepEqual(finalRaw, raw);
    assert.deepEqual(errors, []);
    await page.screenshot({ path: join(output, `${stage}-${width}.png`), animations: "disabled" });
    const result = { stage, width, files: 60, notes: 1500, dataChars, datasetHash, trials, errors };
    results.push(result);
    console.log(JSON.stringify(result));
    await page.close();
  }
  if (stage === "after") {
    const before = JSON.parse(await readFile(join(output, "before.json"), "utf8"));
    assert.equal(hashes["scripts/fixtures/english-reading.html"], before.hashes["scripts/fixtures/english-reading.html"]);
    for (const result of results) {
      const prior = before.results.find(item => item.width === result.width);
      assert.equal(result.datasetHash, prior?.datasetHash);
      assert.equal(result.dataChars, prior?.dataChars);
    }
  }
  await writeFile(join(output, `${stage}.json`), JSON.stringify({ stage, hashes, results, caveat: "Wall time includes browser automation. Snapshot timing instruments only the aggregate JSON serializer; no spreadsheet, model or learning-quality claim." }, null, 2));
} finally { await browser.close(); }
