import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const output = join(process.cwd(), "..", "artifacts", "english-close-reading");
await mkdir(output, { recursive: true });
const origin = process.env.LEARNGRAPH_ENGLISH_READING_URL || "http://127.0.0.1:5338";
const url = `${origin}/scripts/fixtures/english-reading.html`;
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
const ownQuestion = "Keep my existing question.";
const sentence = "The bank approved the loan after reviewing the plan.";
let activePage;
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    activePage = page;
    page.setDefaultTimeout(60000);
    const errors = [];
    page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
    const input = page.getByRole("textbox", { name: "询问当前文档", exact: true });
    const reader = async () => {
      await page.getByRole("heading", { name: "English reading.pdf", exact: true }).waitFor();
      const tabs = page.locator(".document-pane-tabs");
      if (await tabs.isVisible()) await tabs.getByRole("tab", { name: /^(原文|Original text)$/ }).click();
      await page.locator(".document-pdf-text-layer span").filter({ hasText: sentence }).first().waitFor();
    };
    const select = async text => {
      await reader();
      // Select real PDF.js text-layer nodes and let the reader derive its
      // own locator/geometry through the production selectionchange handler.
      await page.evaluate(async () => {
        getSelection()?.removeAllRanges();
        document.dispatchEvent(new Event("selectionchange"));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      await page.locator(".document-pdf-text-layer").first().evaluate((layer, target) => {
        const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const index = node.textContent.indexOf(target);
          if (index < 0) continue;
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + target.length);
          const selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          document.dispatchEvent(new Event("selectionchange"));
          return;
        }
        throw new Error(`PDF selection target missing: ${target}`);
      }, text);
      await page.getByRole("toolbar", { name: /划词操作|Selected text actions/ }).waitFor();
    };
    const geometry = () => page.evaluate(() => {
      const inViewport = element => {
        const box = element.getBoundingClientRect();
        return box.left >= -1 && box.top >= -1 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1;
      };
      const toolbar = document.querySelector(".document-reader-selection-toolbar");
      const menu = document.querySelector("[data-reader-english-menu]");
      return { overflowX: document.documentElement.scrollWidth > innerWidth, toolbarInside: !toolbar || inViewport(toolbar), menuInside: !menu || inViewport(menu) };
    });
    for (const dark of [false, true]) {
      const open = async query => {
        await page.goto(`${url}?${dark ? "dark&" : ""}${query}`, { waitUntil: "domcontentloaded" });
        await page.getByRole("heading", { name: "English reading.pdf", exact: true }).waitFor();
        await input.waitFor();
        await input.fill(ownQuestion);
      };
      await open("before");
      await select("bank");
      await page.screenshot({ path: join(output, `before-${width}-${dark ? "dark" : "light"}.png`) });
      await open("");
      await select("loan");
      await page.getByRole("button", { name: "询问 AI", exact: true }).click();
      assert.equal(await input.inputValue(), ownQuestion);
      await select("bank");
      await page.screenshot({ path: join(output, `after-${width}-${dark ? "dark" : "light"}-toolbar.png`) });
      await page.getByRole("button", { name: "英语精读", exact: true }).click();
      await page.getByRole("menuitem", { name: "语境释义", exact: true }).waitFor();
      assert.deepEqual(await geometry(), { overflowX: false, toolbarInside: true, menuInside: true });
      await page.screenshot({ path: join(output, `after-${width}-${dark ? "dark" : "light"}-menu.png`) });
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-reader-english-trigger") === "true");
      assert.equal(await page.getByRole("toolbar", { name: "划词操作", exact: true }).count(), 1, "menu Escape must not discard the selection toolbar");
      await page.getByRole("button", { name: "英语精读", exact: true }).click();
      await page.getByRole("menuitem", { name: "语境释义", exact: true }).click();
      await input.waitFor();
      const draft = await input.inputValue();
      assert.ok(draft.startsWith(`${ownQuestion}\n\n`));
      assert.ok(draft.includes('"bank"') && draft.includes(sentence));
      assert.ok(draft.includes("本句最贴切的含义"));
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingModelRequests), "0");
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingSessionCreates), "0");
      const edited = `${draft}\nMy extra note.`;
      await input.fill(edited);
      await page.getByRole("button", { name: "选择响应模式、思考力度和模型", exact: true }).click();
      await page.getByRole("menuitem", { name: /^模型/ }).click();
      await page.getByRole("menuitemradio", { name: /demo-model-b/ }).click();
      assert.equal(await input.inputValue(), edited, "provider changes must not reapply or replace the seed");
      await page.screenshot({ path: join(output, `after-${width}-${dark ? "dark" : "light"}-draft.png`) });
      await page.getByRole("button", { name: "发送文档问题", exact: true }).click();
      await page.getByText("预览返回（非模型答复）。", { exact: true }).waitFor();
      const request = await page.evaluate(() => JSON.parse(document.documentElement.dataset.lastReadingRequest));
      const selection = request.document_selection;
      assert.equal(selection.file_id, "english-reading");
      assert.equal(selection.document_revision_id, "english-reading-revision");
      assert.equal(selection.chunk_id, "english-reading-chunk-1");
      assert.equal(selection.locator.page, 1);
      assert.equal(selection.selected_text, "bank");
      assert.equal(selection.selected_text_hash, createHash("sha256").update("bank").digest("hex"));
      assert.ok(request.content.includes(ownQuestion) && request.content.includes("My extra note.") && request.content.includes("原文片段 2"));
      assert.equal(request.provider_id, "preview-provider-B");
      assert.ok(request.file_ids.includes("english-reading"));
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingModelRequests), "1");
      await page.screenshot({ path: join(output, `after-${width}-${dark ? "dark" : "light"}-sent.png`) });
      await select(sentence);
      await page.getByRole("button", { name: "英语精读", exact: true }).click();
      await page.getByRole("menuitem", { name: "句子结构", exact: true }).click();
      await input.waitFor();
      assert.ok((await input.inputValue()).includes("先提取主语"));
      assert.equal(await page.evaluate(() => document.documentElement.dataset.readingModelRequests), "1", "grammar action must also require explicit send");
      assert.equal((await geometry()).overflowX, false);
      await page.screenshot({ path: join(output, `after-${width}-${dark ? "dark" : "light"}-sentence.png`) });
      const result = { width, dark, actualPdfSelection: true, promptAppendAndProviderChange: true, preservedPriorReference: true, validatedRequestIdentityAndHash: true, automaticModelRequests: 0, explicitModelRequests: 1, ...await geometry(), errors: [...errors] };
      results.push(result);
      console.log(JSON.stringify(result));
    }
    await page.goto(`${url}?unindexed`);
    await select("bank");
    assert.equal(await page.getByRole("button", { name: "英语精读", exact: true }).isDisabled(), true);
    results.push({ width, unindexedActionDisabled: true });
    await page.goto(`${url}?en`);
    await select("bank");
    await page.getByRole("button", { name: "English close reading", exact: true }).click();
    await page.getByRole("menuitem", { name: "Meaning in context", exact: true }).click();
    assert.ok((await input.inputValue()).includes("most appropriate meaning here first"));
    assert.deepEqual(errors, []);
    await page.close();
  }
  await writeFile(join(output, "verification.json"), JSON.stringify(results, null, 2));
} catch (error) {
  if (activePage && !activePage.isClosed()) {
    await activePage.screenshot({ path: join(output, "failure.png") });
    console.error(await activePage.locator("body").innerText());
  }
  throw error;
} finally {
  await browser.close();
}
