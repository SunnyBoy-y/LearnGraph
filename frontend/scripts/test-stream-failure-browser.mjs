import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  ({ chromium } = require(join(process.env.APPDATA, "npm/node_modules/@playwright/cli/node_modules/playwright")));
}
const browser = await chromium.launch({ channel: "msedge", headless: true });
const output = join(process.cwd(), "..", "artifacts", "stream-failure");
await mkdir(output, { recursive: true });
try {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${process.env.STREAM_FAILURE_URL || "http://127.0.0.1:5287"}/scripts/fixtures/stream-failure.html`);
    const input = page.getByRole("combobox", { name: "输入消息", exact: true });
    await input.waitFor({ timeout: 60000 });
    await input.fill("你有自己的个性吗");
    await input.press("Enter");
    await page.locator("[data-turn-error-kind]").waitFor();
    await page.waitForFunction(() => document.querySelector(".chat-composer__submit")?.getAttribute("aria-busy") !== "true");
    assert.equal(await page.locator("[data-turn-error-kind]").count(), 1);
    assert.equal(await page.locator(".message-part-error").count(), 0);
    assert.equal(await page.locator(".chat-stream-connection").count(), 0);
    assert.equal(await page.locator("html").getAttribute("data-preview-sends"), "1");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({ path: join(output, `after-${viewport.width}.png`) });
    await page.getByText("查看技术详情", { exact: true }).click();
    await page.getByText(/stream_setup_failed/).waitFor();
    await page.screenshot({ path: join(output, `details-${viewport.width}.png`) });
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ viewport, failureNotices: 1, rawErrorParts: 0, errors }));
    await page.close();
  }
} finally { await browser.close(); }
