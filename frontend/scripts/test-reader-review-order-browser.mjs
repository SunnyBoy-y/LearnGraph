import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5344";
const output = process.env.LEARNGRAPH_REVIEW_ORDER_OUTPUT || join(process.cwd(), "test-results", "ci-review-order");
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    page.setDefaultTimeout(30000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${origin}/scripts/fixtures/english-reading.html?localVocabulary&compareVocabulary`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "本机词句", exact: true }).click();
    await page.getByRole("dialog", { name: "本机词句", exact: true }).getByRole("button", { name: "词句自测", exact: true }).click();
    const review = page.getByRole("dialog", { name: "词句自测", exact: true });
    await review.getByRole("heading", { name: "bank", exact: true }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    const stored = () => page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.startsWith("lg:pdf-marks:"))));
    const original = await stored();
    const shuffle = review.getByRole("button", { name: "打乱后续词句", exact: true });
    assert.equal(await shuffle.isEnabled(), true);
    // Only the missing button is reconstructed; the page and data stay identical.
    const beforeStyle = await page.addStyleTag({ content: '[aria-label="打乱后续词句"] { display: none !important; }' });
    await page.screenshot({ path: join(output, `before-reconstructed-${width}.png`), animations: "disabled" });
    await beforeStyle.evaluate(element => element.remove());
    await page.screenshot({ path: join(output, `after-${width}.png`), animations: "disabled" });
    await review.getByRole("button", { name: "查看释义", exact: true }).click();
    await shuffle.click();
    assert.equal(await review.getByRole("heading", { name: "bank", exact: true }).isVisible(), true);
    assert.equal(await review.getByRole("button", { name: "隐藏释义", exact: true }).isVisible(), true);
    await review.getByRole("button", { name: "本轮再练", exact: true }).click();
    await shuffle.click();
    assert.equal(await review.getByRole("button", { name: "本轮再练", exact: true }).getAttribute("aria-pressed"), "true");
    await review.getByRole("tab", { name: "拼写回忆", exact: true }).click();
    const input = review.getByRole("textbox");
    await input.fill("unfinished spelling");
    await shuffle.click();
    assert.equal(await input.inputValue(), "unfinished spelling");
    await review.getByRole("tab", { name: "词义回忆", exact: true }).click();
    const actual = ["bank"];
    for (let index = 0; index < 3; index++) {
      await review.getByRole("button", { name: "下一条词句", exact: true }).click();
      const headings = await review.getByRole("heading").allTextContents();
      actual.push(headings.find(text => text !== "词句自测"));
    }
    assert.deepEqual(actual.sort(), ["BANK", "bank", "bank", "banks"].sort());
    assert.equal(await shuffle.isDisabled(), true);
    const fit = await review.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1;
    });
    assert.equal(fit, true);
    assert.deepEqual(await stored(), original);
    assert.deepEqual(errors, []);
    results.push({ width, fit, beforeIsReconstruction: true, preservesCurrentNote: true, preservesInput: true, preservesRetry: true, notesUnchanged: true, errors });
    await page.close();
  }
  await writeFile(join(output, "results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results));
} finally { await browser.close(); }
