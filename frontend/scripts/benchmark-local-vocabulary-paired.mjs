import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-vocabulary-capacity");
const baseline = JSON.parse(await readFile(join(output, "before.json"), "utf8"));
const currentHashes = {};
for (const path of Object.keys(baseline.hashes)) currentHashes[path] = createHash("sha256").update(await readFile(path)).digest("hex");
assert.equal(currentHashes["scripts/fixtures/english-reading.html"], baseline.hashes["scripts/fixtures/english-reading.html"]);
const stages = [{ name: "before", origin: "http://127.0.0.1:5342" }, { name: "after", origin: "http://127.0.0.1:5340" }];
const cpuNames = ["ScriptDuration", "TaskDuration", "LayoutDuration", "RecalcStyleDuration"];
const metricsOf = async session => Object.fromEntries((await session.send("Performance.getMetrics")).metrics.map(item => [item.name, item.value]));
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
try {
  for (const width of [1440, 390]) {
    const clients = [];
    for (const stage of stages) {
      const context = await browser.newContext({ viewport: { width, height: 1000 } });
      const page = await context.newPage();
      page.setDefaultTimeout(60000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${stage.origin}/scripts/fixtures/english-reading.html?vocabularyCapacity`, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "本机词句", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "本机词句", exact: true });
      await dialog.getByRole("status").filter({ hasText: "1500 条词句" }).waitFor();
      const raw = await page.evaluate(() => Array.from({ length: 60 }, (_, index) => localStorage.getItem("lg:pdf-marks:" + JSON.stringify(["local", "preview", `vocabulary-capacity-${index}`]))));
      const datasetHash = createHash("sha256").update(JSON.stringify(raw)).digest("hex");
      assert.equal(datasetHash, baseline.results.find(item => item.width === width).datasetHash);
      if (stage.name === "before") {
        const manifest = await page.evaluate(async () => (await fetch("/__vocabulary_baseline")).json());
        for (const [path, hash] of Object.entries(manifest.hashes)) {
          assert.equal(hash, baseline.hashes[path]);
          assert.ok(manifest.loaded.includes(path), `Captured baseline module was not loaded: ${path}`);
        }
      }
      await page.evaluate(() => {
        window.capacityMetrics = { reads: 0, noteWrites: 0, snapshotCalls: 0 };
        const get = Storage.prototype.getItem;
        const set = Storage.prototype.setItem;
        const stringify = JSON.stringify;
        Storage.prototype.getItem = function (key) { if (key.startsWith("lg:pdf-marks:")) window.capacityMetrics.reads++; return get.call(this, key); };
        Storage.prototype.setItem = function (key, value) { if (key.startsWith("lg:pdf-marks:")) window.capacityMetrics.noteWrites++; return set.call(this, key, value); };
        JSON.stringify = function (value, ...args) {
          if (value && typeof value === "object" && Array.isArray(value.scope) && Array.isArray(value.items) && value.items.length === 60) window.capacityMetrics.snapshotCalls++;
          return stringify.call(JSON, value, ...args);
        };
      });
      const session = await context.newCDPSession(page);
      await session.send("Performance.enable");
      const measured = await metricsOf(session);
      for (const name of cpuNames) assert.equal(typeof measured[name], "number", `Missing CDP metric ${name}`);
      clients.push({ ...stage, page, context, session, raw, datasetHash, errors, input: dialog.getByRole("searchbox", { name: "搜索本机词句", exact: true }), list: dialog.getByRole("list", { name: "本机词句列表", exact: true }) });
    }
    const query = "term-59-24";
    const run = async (client, round, warmup) => {
      await client.page.bringToFront();
      await client.input.fill("");
      assert.equal(await client.list.getByRole("listitem").count(), 20);
      await settle(client.page);
      await client.page.evaluate(() => { window.capacityMetrics = { reads: 0, noteWrites: 0, snapshotCalls: 0 }; });
      const before = await metricsOf(client.session);
      const started = performance.now();
      for (let length = 1; length <= query.length; length++) await client.input.fill(query.slice(0, length));
      await client.list.getByText(query, { exact: true }).waitFor();
      assert.equal(await client.list.getByRole("listitem").count(), 1);
      await settle(client.page);
      const automationWallMs = performance.now() - started;
      const after = await metricsOf(client.session);
      const counters = await client.page.evaluate(() => window.capacityMetrics);
      assert.equal(counters.noteWrites, 0);
      assert.equal(counters.reads, client.name === "after" ? 0 : 1200);
      assert.equal(counters.snapshotCalls, client.name === "after" ? 0 : 20);
      const result = { width, stage: client.name, round, warmup, prefixEdits: query.length, automationWallMs, ...counters, ...Object.fromEntries(cpuNames.map(name => [`${name}Ms`, (after[name] - before[name]) * 1000])) };
      if (!warmup) results.push(result);
    };
    for (let round = 0; round < 10; round++) {
      const order = round % 2 ? clients.toReversed() : clients;
      for (const client of order) await run(client, round, round < 2);
    }
    for (const client of clients) {
      const finalRaw = await client.page.evaluate(() => Array.from({ length: 60 }, (_, index) => localStorage.getItem("lg:pdf-marks:" + JSON.stringify(["local", "preview", `vocabulary-capacity-${index}`]))));
      assert.deepEqual(finalRaw, client.raw);
      assert.deepEqual(client.errors, []);
      await client.page.screenshot({ path: join(output, `paired-${client.name}-${width}.png`), animations: "disabled" });
      await client.context.close();
    }
  }
  const median = numbers => { const sorted = numbers.toSorted((a, b) => a - b); return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2; };
  const summary = [1440, 390].flatMap(width => stages.map(stage => {
    const trials = results.filter(result => result.width === width && result.stage === stage.name);
    return { width, stage: stage.name, trials: trials.length, ...Object.fromEntries(["automationWallMs", ...cpuNames.map(name => `${name}Ms`)].map(name => [name, median(trials.map(result => result[name]))])) };
  }));
  const report = { browser: browser.version(), files: 60, notes: 1500, datasetHash: baseline.results[0].datasetHash, baselineHashes: baseline.hashes, currentHashes, protocol: "Single browser; separate contexts; two warmup rounds; eight alternating paired rounds per viewport; renderer cumulative CDP metric deltas in milliseconds; wall includes automation and two animation frames.", results, summary, caveat: "Synthetic local fixture only. Renderer task metrics include all renderer work in the interval, not storage alone. Not a universal speed or learning-quality claim." };
  await writeFile(join(output, "paired-cpu.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ browser: report.browser, summary }, null, 2));
} finally { await browser.close(); }
