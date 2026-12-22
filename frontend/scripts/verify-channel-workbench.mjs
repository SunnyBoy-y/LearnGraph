import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  ({ chromium } = require(
    path.join(
      process.env.APPDATA,
      "npm/node_modules/@playwright/cli/node_modules/playwright",
    ),
  ));
}
const out =
  process.env.LEARNGRAPH_QA_OUT || path.resolve("artifacts/channel-workbench");
mkdirSync(out, { recursive: true });
const url =
  process.env.LEARNGRAPH_CHANNEL_PREVIEW ||
  "http://127.0.0.1:15281/scripts/fixtures/channel-workbench.html";
const browser = await chromium.launch({ channel: "msedge", headless: true });
const errors = [];
const ready = async (page) => {
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url, { waitUntil: "load" });
  await page.getByTestId("channel-companion-entry").waitFor();
};
const noOverflow = async (page) =>
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth + 1,
    ),
    false,
    "horizontal overflow",
  );
const switchView = async (page, view) => {
  if (view === "小愣")
    return page.getByTestId("channel-companion-entry").click();
  await page
    .getByTestId("channel-list-pane")
    .getByRole("button", { name: view, exact: true })
    .click();
};

try {
  const desktop = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
  });
  await ready(desktop);
  await desktop.getByTestId("channel-conversation-avatar").waitFor();
  const avatar = await desktop
    .getByTestId("channel-conversation-avatar")
    .boundingBox();
  assert.ok(
    avatar &&
      avatar.y >= 0 &&
      avatar.y < 8 &&
      avatar.height > 40 &&
      avatar.width <= 96,
    "IM avatar must be a tiny top-center notch, not a full-width row",
  );
  await desktop.screenshot({ path: path.join(out, "after-im.png") });
  await desktop.getByTestId("channel-companion-entry").click();
  await desktop.getByText("你好，我是小愣。", { exact: true }).waitFor();
  await noOverflow(desktop);
  await desktop.screenshot({ path: path.join(out, "after-companion.png") });
  await desktop
    .getByRole("button", { name: "用交互卡片帮我制定本周学习计划" })
    .click();
  await desktop
    .getByRole("button", { name: "发送给小愣", exact: true })
    .click();
  await desktop.getByText("一周学习，从容开始", { exact: true }).waitFor();
  await desktop.getByText("稳步推进", { exact: true }).click();
  await desktop.getByPlaceholder("例如：理解数据库事务").fill("理解事务与隔离");
  await desktop.screenshot({ path: path.join(out, "after-cards.png") });
  await desktop
    .getByRole("button", { name: "确认学习计划", exact: true })
    .click();
  await desktop
    .getByText("已收到你的选择。我们就按这个节奏，从第一个概念开始。", {
      exact: true,
    })
    .waitFor();
  await switchView(desktop, "记账");
  await desktop.getByPlaceholder("0.00").fill("18.20");
  await desktop.getByLabel("日期", { exact: true }).fill("2026-12-21");
  await desktop.getByText("请选择", { exact: true }).click();
  await desktop.getByText("学习", { exact: true }).last().click();
  await desktop.getByPlaceholder("例如：买了一本新书").fill("一本新书");
  await desktop.getByRole("button", { name: "确认记账", exact: true }).click();
  await desktop.getByRole("cell", { name: "− 18.20", exact: true }).waitFor();
  await noOverflow(desktop);
  await desktop.screenshot({ path: path.join(out, "after-ledger.png") });
  const downloadEvent = desktop.waitForEvent("download");
  await desktop.getByRole("button", { name: "导出 CSV", exact: true }).click();
  const download = await downloadEvent;
  const csvFile = path.join(out, "ledger.csv");
  await download.saveAs(csvFile);
  const csv = readFileSync(csvFile, "utf8");
  assert.ok(
    csv.includes("18.20") && csv.includes("一本新书") && csv.includes("\r\n"),
    "CSV must contain saved data and native line breaks",
  );
  await switchView(desktop, "小愣");
  await desktop.getByText("一周学习，从容开始", { exact: true }).waitFor();
  assert.equal(
    await desktop
      .getByRole("button", { name: "确认学习计划", exact: true })
      .isEnabled(),
    false,
    "submitted card remains frozen after changing views",
  );
  await switchView(desktop, "动态");
  await desktop.locator(".channel-feed-card").first().waitFor();
  await desktop
    .locator(".channel-feed-card")
    .first()
    .getByRole("button", { name: "收藏", exact: true })
    .click();
  await desktop
    .locator(".channel-feed-card")
    .first()
    .getByRole("button", { name: "已收藏", exact: true })
    .waitFor();
  await desktop.screenshot({ path: path.join(out, "after-feed.png") });
  await switchView(desktop, "连接器");
  const connector = desktop.locator(".channel-connector").first();
  await connector.locator("summary").click();
  await connector
    .getByRole("button", { name: "notes.create", exact: true })
    .click();
  await desktop
    .getByRole("textbox", { name: "连接器调用参数" })
    .fill('{"title":"学习笔记"}');
  await desktop.getByRole("button", { name: "执行工具", exact: true }).click();
  await desktop.getByText(/模拟工具执行完成/).waitFor();
  await desktop.getByRole("button", { name: "Close", exact: true }).click();
  await desktop.screenshot({ path: path.join(out, "after-connectors.png") });
  await noOverflow(desktop);

  for (const dark of [false, true]) {
    const phone = await browser.newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    phone.on("pageerror", (error) => errors.push(error.message));
    await phone.goto(url + (dark ? "?dark" : ""));
    await phone.getByTestId("channel-companion-entry").click();
    await phone.getByText("你好，我是小愣。", { exact: true }).waitFor();
    assert.equal(
      await phone.locator(".channel-assistant-info").count(),
      0,
      "phone should not be covered by the inspector",
    );
    await noOverflow(phone);
    const box = await phone.getByTestId("channel-composer").boundingBox();
    assert.ok(
      box && box.y + box.height <= 845,
      "composer stays in the viewport",
    );
    await phone.screenshot({
      path: path.join(out, dark ? "mobile-dark.png" : "mobile-light.png"),
    });
    await phone
      .getByRole("button", { name: "返回渠道列表", exact: true })
      .click();
    await phone
      .getByRole("button", { name: "记账", exact: true })
      .first()
      .click();
    await phone.getByTestId("channel-ledger").waitFor();
    await noOverflow(phone);
    await phone.screenshot({
      path: path.join(
        out,
        dark ? "mobile-ledger-dark.png" : "mobile-ledger-light.png",
      ),
    });
    await phone.close();
  }
  assert.deepEqual(errors, [], "browser runtime errors");
  console.log(
    JSON.stringify({
      status: "passed",
      evidence: "synthetic API fixture using production channel components",
      viewport: [1440, 900],
      phone: [390, 844],
      checks: [
        "avatar",
        "independent companion",
        "SIU submit and restore",
        "ledger save",
        "CSV download bytes",
        "feed favorite",
        "connector invoke",
        "mobile",
        "dark mode",
        "no overflow",
        "no page errors",
      ],
      output: out,
    }),
  );
} finally {
  await browser.close();
}
