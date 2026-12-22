import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { chromium } = require(
  `${process.env.APPDATA}/npm/node_modules/@playwright/cli/node_modules/playwright`,
);
const output =
  process.env.LEARNGRAPH_QA_OUT ||
  fileURLToPath(new URL("../previews/channel-delivery/", import.meta.url));
const origin =
  process.env.LEARNGRAPH_CHANNEL_ORIGIN || "http://127.0.0.1:15281";
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
  for (const platform of ["wechat", "feishu"]) {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(
      origin + "/scripts/fixtures/channel-workbench.html?send-delay=2000",
      { waitUntil: "load" },
    );
    await page.getByTestId(`channel-item-${platform}`).click();
    const timeline = page.getByTestId("channel-ledger-timeline");
    const failed = timeline.locator("[data-delivery-state=failed]");
    await failed.getByRole("button", { name: "重试", exact: true }).click();
    await failed.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "助手信息", exact: true }).click();
    await page.getByRole("button", { name: "渠道设置", exact: true }).click();
    const settings = page.getByRole("dialog", {
      name: "渠道设置",
      exact: true,
    });
    await settings.waitFor();
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    await page.getByTestId("channel-mode-trigger").click();
    await page.getByTestId("channel-mode-direct").click();
    const composer = page.getByTestId("channel-composer");
    const input = composer.locator("textarea");
    const group = composer.locator("[data-slot=input-group]");
    const initialHeight = (await group.boundingBox()).height;
    const text = `${platform} 即时显示验证`;
    await input.fill(text);
    await input.press("Shift+Enter");
    assert.equal(await input.inputValue(), text + "\n");
    await input.pressSequentially("second line");
    await composer.locator("form.is-expanded").waitFor();
    assert.ok((await group.boundingBox()).height > initialHeight);
    await page.screenshot({ path: `${output}/${platform}-expanded.png` });
    await input.fill(text);
    for (const kind of ["paste", "drop"]) {
      await input.evaluate((el, type) => {
        const transfer = new DataTransfer();
        transfer.items.add(
          new File(["test"], type + ".txt", { type: "text/plain" }),
        );
        const options = { bubbles: true, cancelable: true };
        el.dispatchEvent(
          type === "drop"
            ? new DragEvent(type, { ...options, dataTransfer: transfer })
            : new ClipboardEvent(type, { ...options, clipboardData: transfer }),
        );
      }, kind);
      await composer
        .getByRole("button", { name: "移除 " + kind + ".txt" })
        .waitFor();
    }
    assert.equal(
      await composer.getByRole("button", { name: /^移除 / }).count(),
      2,
    );
    await composer.getByRole("button", { name: "移除 paste.txt" }).click();
    if (platform === "wechat") await input.press("Enter");
    else await page.getByRole("button", { name: "发送", exact: true }).click();
    await timeline.getByText(text, { exact: true }).waitFor({ timeout: 1000 });
    await timeline.getByText("排队中", { exact: true }).waitFor();
    await page.screenshot({ path: `${output}/${platform}-pending.png` });
    await page.waitForFunction(
      () => document.querySelector("textarea")?.value === "",
    );
    assert.equal(await timeline.getByText(text, { exact: true }).count(), 1);
    await timeline
      .locator("[data-delivery-state=accepted]")
      .getByText("drop.txt", { exact: true })
      .waitFor();
    assert.equal(
      await timeline.getByText("paste.txt", { exact: true }).count(),
      0,
    );
    await page.screenshot({ path: `${output}/${platform}-accepted.png` });
    assert.deepEqual(errors, []);
    console.log(
      `${platform}: settings, retry, multiline, paste, drop, remove, queued and accepted once`,
    );
    await page.close();
  }
} finally {
  await browser.close();
}
