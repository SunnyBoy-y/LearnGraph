import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-source-practice");
await mkdir(output, { recursive: true });
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5340";
const url = `${origin}/scripts/fixtures/english-reading.html?practiceHandoff`;
const browser = await chromium.launch({ channel: "msedge", headless: true });
const key = 'lg:pdf-marks:["local","preview","english-reading"]';
const results = [];
let activePage;
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    activePage = page;
    page.setDefaultTimeout(45000);
    const errors = [];
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    const calls = () => page.evaluate(() => window.sourcePracticeCalls);
    const stored = () => page.evaluate(storageKey => localStorage.getItem(storageKey), key);
    const openLink = async (english = false) => {
      await page.getByRole("heading", { name: "English reading.pdf", exact: true }).waitFor();
      const panel = page.getByRole("region", { name: english ? "Reading marks" : "阅读标记", exact: true });
      if (!(await panel.isVisible())) {
        const tabs = page.locator(".document-pane-tabs");
        if (await tabs.isVisible()) await tabs.getByRole("tab", { name: /^(原文|Original text)$/ }).click();
        await page.locator(".document-pdf-text-layer span").filter({ hasText: "The bank approved" }).first().waitFor();
        if (await tabs.isVisible()) await tabs.getByRole("tab", { name: /^(定位|Locate|Outline)$/ }).click();
        else await page.locator(".doc-outline-toggle").click();
      }
      await panel.getByRole("button", { name: english ? "Link note to learning graph" : "关联批注到学习图谱" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("combobox").nth(0).selectOption("english-graph");
      await dialog.getByRole("combobox").nth(1).selectOption("english-node");
      return dialog;
    };
    const geometry = async locator => locator.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return { overflowX: document.documentElement.scrollWidth > innerWidth, contentFits: element.scrollWidth <= element.clientWidth + 1, inside: rect.left >= 0 && rect.right <= innerWidth + 1 };
    });
    for (const dark of [false, true]) {
      const theme = dark ? "&dark" : "";
      await page.goto(`${url}&beforeHandoff${theme}`, { waitUntil: "domcontentloaded" });
      let dialog = await openLink();
      assert.equal(await dialog.getByRole("button", { name: "关联并去原文练习" }).isVisible(), false);
      await page.screenshot({ path: join(output, `before-${width}-${dark ? "dark" : "light"}.png`) });
      await page.goto(`${url}${theme}`, { waitUntil: "domcontentloaded" });
      const original = await stored();
      dialog = await openLink();
      assert.deepEqual(await calls(), { links: [], generations: [], sessions: [] });
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await stored(), original);
      assert.equal((await calls()).links.length, 0);
      dialog = await openLink();
      await page.screenshot({ path: join(output, `after-${width}-${dark ? "dark" : "light"}.png`) });
      assert.deepEqual(await geometry(dialog), { overflowX: false, contentFits: true, inside: true });
      await dialog.getByRole("button", { name: "确认关联", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      await page.getByRole("heading", { name: "English reading.pdf", exact: true }).waitFor();
      assert.equal((await calls()).links.length, 1);
      assert.equal((await calls()).generations.length, 0);
      dialog = await openLink();
      await dialog.getByRole("button", { name: "关联并去原文练习", exact: true }).click();
      await page.getByRole("heading", { name: "复习与练习中心", exact: true }).waitFor();
      await page.getByRole("button", { name: "移除资料：English reading.pdf", exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "开始练习", exact: true }).isDisabled(), true);
      assert.equal((await calls()).generations.length, 0);
      assert.equal((await calls()).sessions.length, 0);
      assert.equal(await stored(), original);
      await page.getByRole("checkbox", { name: /选择知识点：Sentence structure/ }).click();
      await page.getByRole("button", { name: "只生成题目", exact: true }).click();
      await page.getByText("已生成 5 道题目，可开始练习。", { exact: true }).waitFor();
      let observed = await calls();
      assert.deepEqual(observed.generations.map(request => request.count), [3, 2]);
      assert.ok(observed.generations.every(request => JSON.stringify(request.file_ids) === '["english-reading"]'));
      assert.equal(observed.sessions.length, 0);
      await page.getByRole("button", { name: "10 题", exact: true }).click();
      assert.equal(await page.getByRole("button", { name: "开始练习", exact: true }).isDisabled(), true);
      await page.getByRole("button", { name: "5 题", exact: true }).click();
      await page.getByRole("button", { name: "添加参考资料", exact: true }).click();
      const picker = page.getByRole("dialog", { name: "添加参考资料", exact: true });
      await picker.getByRole("checkbox", { name: "Another reference.txt", exact: true }).click();
      await picker.getByRole("button", { name: "完成", exact: true }).click();
      assert.equal(await page.getByRole("button", { name: "开始练习", exact: true }).isDisabled(), true);
      await page.getByRole("button", { name: "移除资料：English reading.pdf", exact: true }).click();
      await page.getByRole("button", { name: "只生成题目", exact: true }).click();
      await page.getByText("已生成 5 道题目，可开始练习。", { exact: true }).waitFor();
      await page.getByRole("button", { name: "开始练习", exact: true }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `practice-${width}-${dark ? "dark" : "light"}.png`) });
      const fit = await geometry(page.locator(".practice-split"));
      assert.deepEqual(fit, { overflowX: false, contentFits: true, inside: true });
      await page.getByRole("button", { name: "开始练习", exact: true }).click();
      await page.getByTestId("fixture-practice-created").waitFor();
      observed = await calls();
      assert.equal(observed.generations.length, 4);
      assert.equal(observed.sessions.length, 1);
      assert.deepEqual(observed.sessions[0].generation_batch_ids, ["fixture-batch-english-node", "fixture-batch-english-sentence"]);
      assert.deepEqual(observed.sessions[0].file_ids, ["second-reference"]);
      assert.equal(observed.sessions[0].mode, "material");
      assert.equal(await stored(), original);
      assert.deepEqual(errors, []);
      const result = { width, dark, cancelNoWrites: true, legacyLinkPreserved: true, explicitHandoff: true, explicitGenerationAndStart: true, everyBatchReused: true, sourceChangeInvalidates: true, notesUnchanged: true, fit, errors: [...errors] };
      results.push(result);
      console.log(JSON.stringify(result));
    }
    await page.goto(`${url}&en`, { waitUntil: "domcontentloaded" });
    const englishDialog = await openLink(true);
    await englishDialog.getByRole("button", { name: "Link and practice with source", exact: true }).click();
    await page.getByText("No questions generated for the current reference materials.", { exact: true }).waitFor();
    assert.equal((await calls()).generations.length, 0);
    assert.equal((await calls()).sessions.length, 0);
    await page.goto(`${url}&linkFailure`, { waitUntil: "domcontentloaded" });
    const original = await stored();
    let dialog = await openLink();
    await dialog.getByRole("button", { name: "关联并去原文练习", exact: true }).click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await stored(), original);
    assert.equal((await calls()).sessions.length, 0);
    await page.goto(`${url}&practiceOnly&missingSource`, { waitUntil: "domcontentloaded" });
    await page.getByRole("alert").waitFor();
    assert.equal(await page.getByRole("button", { name: "只生成题目", exact: true }).isDisabled(), true);
    await page.getByRole("button", { name: "忽略原文预设", exact: true }).click();
    assert.equal(await page.getByRole("button", { name: "开始练习", exact: true }).isEnabled(), true);
    assert.deepEqual(await calls(), { links: [], generations: [], sessions: [] });
    await page.goto(`${url}&practiceOnly&generationFailure`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "移除资料：English reading.pdf", exact: true }).waitFor();
    await page.getByRole("button", { name: "只生成题目", exact: true }).click();
    await page.waitForFunction(() => window.sourcePracticeCalls.generations.length === 1);
    await page.getByRole("button", { name: "只生成题目", exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "开始练习", exact: true }).isDisabled(), true);
    assert.equal((await calls()).sessions.length, 0);
    assert.deepEqual(errors, []);
    results.push({ width, englishControls: true, linkFailureRetainsDialog: true, unavailableSourceRequiresChoice: true, generationFailureNoSession: true });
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
