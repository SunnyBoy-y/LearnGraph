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
const origin =
  process.env.LEARNGRAPH_CHANNEL_ORIGIN || "http://127.0.0.1:15281";
const out = path.resolve("public/avatars/platforms");
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({
  channel: "msedge",
  headless: true,
  args: ["--enable-unsafe-swiftshader"],
});
try {
  const page = await browser.newPage({
    viewport: { width: 1100, height: 760 },
    reducedMotion: "reduce",
  });
  for (const kind of ["wechat", "feishu"]) {
    await page.goto(
      origin + "/scripts/fixtures/channel-avatar.html?kind=" + kind,
    );
    const canvas = page.locator(
      ".channel-avatar-notch canvas[data-ready=true]",
    );
    await canvas.waitFor();
    await page.locator(".channel-avatar-notch").evaluate((el) => {
      el.style.cssText = "width:144px;height:144px";
    });
    await page.waitForFunction(
      () =>
        document.querySelector(".channel-avatar-notch canvas")?.width === 288,
    );
    const png = await canvas.evaluate(
      (el) => el.toDataURL("image/png").split(",")[1],
    );
    writeFileSync(path.join(out, kind + ".png"), Buffer.from(png, "base64"));
    console.log(
      "Rendered " + kind + ": 288 x 288, transparent PNG from production model",
    );
  }
} finally {
  await browser.close();
}
