import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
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
const base = process.env.LEARNGRAPH_CHANNEL_ORIGIN || "http://127.0.0.1:15281";
const out =
  process.env.LEARNGRAPH_AVATAR_QA_OUT ||
  path.resolve("../artifacts/channel-avatar");
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  channel: "msedge",
  headless: true,
  args: ["--enable-unsafe-swiftshader"],
});
const errors = [];
function observe(page) {
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text().slice(0, 300));
  });
}
async function ready(page) {
  const canvas = page.locator(".channel-avatar-notch canvas[data-ready=true]");
  await canvas.waitFor();
  assert.ok(
    await canvas.evaluate((element) => {
      const gl = element.getContext("webgl2");
      if (!gl) return false;
      const pixels = new Uint8Array(element.width * element.height * 4);
      gl.readPixels(
        0,
        0,
        element.width,
        element.height,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        pixels,
      );
      const solid = pixels.filter((v, i) => i % 4 === 3 && v > 128).length;
      return (
        solid > 0.2 * element.width * element.height &&
        solid < 0.85 * element.width * element.height
      );
    }),
    "the transparent canvas must contain a visible character",
  );
  return canvas;
}
async function menu(page, label) {
  await page.locator(".channel-avatar-notch__menu").click();
  await page.getByRole("menuitem", { name: label, exact: true }).click();
}
async function state(page, value) {
  await page.waitForFunction(
    (value) =>
      document.querySelector(".channel-avatar-notch")?.dataset.avatarState ===
      value,
    value,
  );
}
async function overflow(page) {
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth + 1,
    ),
    false,
  );
}

async function checkTransparentTop(page) {
  const layout = await page.evaluate(() => {
    const notch = document.querySelector(".channel-avatar-notch");
    const timeline = document.querySelector(
      ".channel-im-timeline, .channel-workbench-scroll.is-chat",
    );
    const style = getComputedStyle(timeline);
    const clear = [
      notch,
      timeline,
      ...document.querySelectorAll(".channel-corner"),
    ].every((el) => {
      const css = getComputedStyle(el);
      return css.backdropFilter === "none" && css.filter === "none";
    });
    return {
      clear,
      fade: style.maskImage,
      halo: getComputedStyle(notch).backgroundImage,
      notchFill: getComputedStyle(notch).backgroundColor,
      offset:
        timeline.getBoundingClientRect().top -
        notch.getBoundingClientRect().top,
      topPadding: parseFloat(style.paddingTop),
      height: notch.clientHeight,
    };
  });
  assert.ok(layout.clear, "no blur on scrolling content, avatar or controls");
  assert.match(
    layout.fade,
    /linear-gradient.*rgba\(0, 0, 0, 0\).*rgb\(0, 0, 0\)/,
  );
  assert.match(layout.halo, /radial-gradient.*rgba\(0, 0, 0, 0\)/);
  assert.equal(layout.notchFill, "rgba(0, 0, 0, 0)");
  assert.ok(
    Math.abs(layout.offset) < 2 && layout.topPadding > layout.height,
    "no separate row, first message clears the fading edge",
  );
}

try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  observe(page);
  await page.goto(base + "/scripts/fixtures/channel-workbench.html", {
    waitUntil: "load",
  });
  const canvas = await ready(page);
  assert.equal(await canvas.getAttribute("data-model"), "feishu");
  await page
    .locator(".channel-platform-avatar img")
    .evaluateAll((imgs) => Promise.all(imgs.map((img) => img.decode())));
  const geometry = await page.evaluate(() => {
    const notch = document.querySelector(".channel-avatar-notch");
    const pane = document
      .querySelector("[data-testid=channel-detail-pane]")
      .getBoundingClientRect();
    const timeline = document
      .querySelector("[data-testid=channel-ledger-timeline]")
      .getBoundingClientRect();
    const n = notch.getBoundingClientRect();
    return {
      position: getComputedStyle(notch).position,
      width: n.width,
      height: n.height,
      top: n.top - pane.top,
      centered: Math.abs(n.x + n.width / 2 - pane.x - pane.width / 2) < 2,
      timelineOffset: timeline.top - pane.top,
      oldRows: document.querySelectorAll(
        ".channel-conversation-identity, .channel-workbench-header, [data-testid=channel-detail-header]",
      ).length,
    };
  });
  assert.equal(geometry.position, "absolute");
  assert.equal(geometry.oldRows, 0);
  assert.ok(
    geometry.width <= 96 &&
      geometry.height <= 60 &&
      geometry.centered &&
      Math.abs(geometry.top) < 2,
  );
  await checkTransparentTop(page);
  const firstFrame = await canvas.evaluate((c) => c.toDataURL());
  await page.waitForTimeout(350);
  assert.notEqual(
    await canvas.evaluate((c) => c.toDataURL()),
    firstFrame,
    "idle must be live 3D motion",
  );
  await page.screenshot({ path: path.join(out, "after-desktop.png") });
  await page.locator(".channel-avatar-notch__character").click();
  await state(page, "greeting");
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, "greeting-desktop.png") });
  await menu(page, "摸会儿鱼");
  await state(page, "loafing");
  await page.waitForTimeout(1000);
  await page.screenshot({ path: path.join(out, "loafing-desktop.png") });
  await menu(page, "回到待机");
  await state(page, "idle");
  const character = await page
    .locator(".channel-avatar-notch__character")
    .boundingBox();
  await page.mouse.move(
    character.x + character.width / 2,
    character.y + character.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    character.x + character.width - 8,
    character.y + character.height / 2,
    { steps: 5 },
  );
  await page.mouse.up();
  assert.equal(
    await page
      .locator(".channel-avatar-notch")
      .getAttribute("data-avatar-state"),
    "idle",
    "dragging must not trigger a greeting",
  );
  await page.locator(".channel-avatar-notch__character").focus();
  await page.keyboard.press("Enter");
  await state(page, "greeting");
  await page.getByTestId("channel-companion-entry").click();
  await ready(page);
  assert.equal(
    await page.locator("canvas[data-renderer=three-webgl]").count(),
    1,
  );
  await page.getByText("你好，我是小愣。").waitFor();
  assert.equal(
    await page.locator("canvas[data-ready=true]").getAttribute("data-model"),
    "companion",
  );
  await checkTransparentTop(page);
  await page.screenshot({ path: path.join(out, "after-companion.png") });
  await page.getByRole("button", { name: "助手信息", exact: true }).click();
  const panel = page.getByTestId("channel-assistant-info");
  await panel.getByRole("tab", { name: "资料" }).click();
  await panel.getByRole("tab", { name: "应用" }).click();
  await panel.getByText("个人账本").waitFor();
  await panel.evaluate((el) =>
    Promise.all(el.getAnimations().map((a) => a.finished)),
  );
  await page.screenshot({ path: path.join(out, "tools.png") });
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  for (let i = 0; i < 2; i++) {
    await page.getByTestId("channel-item-feishu").click();
    await ready(page);
    assert.equal(
      await page.locator("canvas[data-ready=true]").getAttribute("data-model"),
      "feishu",
    );
    await page.getByTestId("channel-companion-entry").click();
    await ready(page);
    assert.equal(
      await page.locator("canvas[data-renderer=three-webgl]").count(),
      1,
      "switching conversations must not accumulate WebGL canvases",
    );
  }

  for (const dark of [false, true]) {
    const phone = await browser.newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    observe(phone);
    await phone.goto(
      base + "/scripts/fixtures/channel-workbench.html" + (dark ? "?dark" : ""),
    );
    await phone.getByTestId("channel-item-wechat").click();
    await ready(phone);
    assert.equal(
      await phone.locator("canvas[data-ready=true]").getAttribute("data-model"),
      "wechat",
    );
    await checkTransparentTop(phone);
    await overflow(phone);
    const corners = phone.locator(".channel-corner");
    assert.equal(await corners.count(), 2);
    for (const button of await corners.all()) {
      await button.click({ trial: true });
    }
    const input = phone.getByTestId("channel-composer");
    assert.ok(
      await input
        .locator("[data-slot=input-group]")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    await phone.getByRole("button", { name: "助手信息", exact: true }).click();
    await phone.getByRole("button", { name: "后台任务", exact: true }).click();
    await phone.getByRole("dialog", { name: "后台任务" }).waitFor();
    await phone.keyboard.press("Escape");
    await phone.getByRole("button", { name: "关闭助手信息" }).click();
    await phone
      .getByTestId("channel-assistant-info")
      .waitFor({ state: "hidden" });
    await phone.screenshot({
      path: path.join(out, dark ? "mobile-dark.png" : "mobile-light.png"),
    });
    await phone.close();
  }

  const studio = await browser.newPage({
    viewport: { width: 1100, height: 760 },
  });
  observe(studio);
  await studio.goto(base + "/scripts/fixtures/channel-avatar.html");
  await ready(studio);
  for (const label of ["微信", "飞书"]) {
    await studio.getByRole("button", { name: label, exact: true }).click();
    await ready(studio);
    await studio.getByRole("button", { name: "放大检查建模细节" }).click();
    await ready(studio);
    await studio.locator(".channel-avatar-notch").screenshot({
      path: path.join(
        out,
        label === "微信" ? "wechat-detail.png" : "feishu-detail.png",
      ),
    });
    await studio.getByRole("button", { name: "收回水滴尺寸" }).click();
  }
  await studio.getByRole("button", { name: "小愣", exact: true }).click();
  await ready(studio);
  await studio.getByRole("button", { name: "放大检查建模细节" }).click();
  await ready(studio);
  const cases = [
    ["正在思考", "thinking"],
    ["正在处理任务", "working"],
    ["等你确认", "waiting"],
    ["摸会儿鱼", "loafing"],
    ["遇到一点问题", "error"],
    ["待机中", "idle"],
  ];
  const poses = new Set();
  for (const [label, mode] of cases) {
    await studio.getByRole("button", { name: label, exact: true }).click();
    await state(studio, mode);
    await studio.waitForTimeout(mode === "loafing" ? 1000 : 350);
    poses.add(
      await studio
        .locator(".channel-avatar-notch canvas")
        .evaluate((c) => c.toDataURL()),
    );
    await studio
      .locator(".channel-avatar-notch")
      .screenshot({ path: path.join(out, mode + "-detail.png") });
  }
  assert.equal(poses.size, cases.length);
  await studio.goto(base + "/scripts/fixtures/channel-avatar.html?fast-idle");
  await ready(studio);
  await state(studio, "loafing");
  await studio.getByRole("button", { name: "正在思考", exact: true }).click();
  await state(studio, "thinking");
  await studio.waitForTimeout(1400);
  assert.equal(
    await studio
      .locator(".channel-avatar-notch")
      .getAttribute("data-avatar-state"),
    "thinking",
    "real work must preempt idle loafing",
  );
  await studio.close();

  const reduced = await browser.newPage({
    reducedMotion: "reduce",
    viewport: { width: 1100, height: 760 },
  });
  observe(reduced);
  await reduced.goto(base + "/scripts/fixtures/channel-avatar.html");
  const staticCanvas = await ready(reduced);
  await reduced.waitForTimeout(150);
  const left = await staticCanvas.evaluate((c) => c.toDataURL());
  await reduced.waitForTimeout(500);
  assert.equal(
    await staticCanvas.evaluate((c) => c.toDataURL()),
    left,
    "reduced motion freezes idle pixels",
  );
  await reduced.mouse.move(1050, 650);
  await reduced.waitForTimeout(100);
  assert.notEqual(
    await staticCanvas.evaluate((c) => c.toDataURL()),
    left,
    "pointer gaze must affect model pixels",
  );
  await reduced.close();
  assert.deepEqual(errors, []);
  const result = {
    status: "passed",
    model: "LearnGraph procedural 3D capybara",
    evidence:
      "production notch and production WebGL renderer; application APIs are fixtures",
    geometry,
    checks: [
      "live WebGL pixels",
      "six distinct rendered poses",
      "idle motion",
      "click and keyboard greeting",
      "loaf and return",
      "actual task priority",
      "pointer gaze",
      "single canvas on navigation",
      "platform-specific real 3D badges and decoded local portraits",
      "transparent gradient without header or backdrop blur",
      "phone control hit testing",
      "light/dark",
      "reduced motion",
      "no page errors",
    ],
  };
  writeFileSync(
    path.join(out, "verification.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
