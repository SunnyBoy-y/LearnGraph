import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  ({ chromium } = createRequire(path.join(process.env.APPDATA, 'npm/node_modules/'))(
    '@playwright/cli/node_modules/playwright',
  ));
}

const frontendDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..');
const outDir = path.resolve(frontendDir, '..', 'tmp');
mkdirSync(outDir, { recursive: true });

const viteBin = path.join(frontendDir, 'node_modules', 'vite', 'bin', 'vite.js');
const viteProc = spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', '5174', '--strictPort'], {
  cwd: frontendDir,
  stdio: 'inherit',
});

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const fallback =
  process.env.LOCALAPPDATA &&
  path.join(process.env.LOCALAPPDATA, 'ms-playwright/chromium-1243/chrome-win64/chrome.exe');

try {
  const url = 'http://127.0.0.1:5174/channel-hub-preview.html';
  await waitForServer(url);
  const browser = await chromium.launch({
    executablePath: process.env.LEARNGRAPH_CHROMIUM || (existsSync(chromium.executablePath()) ? undefined : fallback),
  });
  try {
    // Desktop check
    const desktop = await browser.newPage({ viewport: { width: 1440, height: 860 } });
    const errors = [];
    desktop.on('pageerror', (err) => errors.push(err.message));
    await desktop.goto(url, { waitUntil: 'load', timeout: 60000 });
    await desktop.waitForSelector('[data-testid="channel-hub-page"]');
    await desktop.waitForSelector('[data-testid="channel-item-wechat"]');
    await desktop.waitForSelector('[data-testid="channel-item-feishu"]');
    const desktopOverflow = await desktop.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(desktopOverflow, false, 'Desktop should not have horizontal overflow');

    // Verify independent scroll container: scrolling timeline does not scroll page, header & composer stay fixed
    const scrollMetrics = await desktop.evaluate(() => {
      const timeline = document.querySelector('[data-testid="channel-ledger-timeline"]');
      const header = document.querySelector('[data-testid="channel-detail-header"]');
      const composer = document.querySelector('[data-testid="channel-composer"]');
      const listPane = document.querySelector('[data-testid="channel-list-pane"]');
      const brokenImgs = Array.from(document.querySelectorAll('img')).filter((img) => !img.complete || img.naturalWidth === 0).length;
      if (!timeline || !header || !composer || !listPane) return null;
      const beforeDocScroll = document.documentElement.scrollTop;
      timeline.scrollTop = 0;
      const headerRect = header.getBoundingClientRect();
      const composerRect = composer.getBoundingClientRect();
      const listRect = listPane.getBoundingClientRect();
      return {
        beforeDocScroll,
        afterDocScroll: document.documentElement.scrollTop,
        timelineCanScroll: timeline.scrollHeight > timeline.clientHeight,
        headerTop: Math.round(headerRect.top),
        composerBottom: Math.round(composerRect.bottom),
        viewportH: window.innerHeight,
        listWidth: Math.round(listRect.width),
        brokenImgs,
      };
    });
    assert.ok(scrollMetrics, 'Expected channel layout elements');
    assert.equal(scrollMetrics.afterDocScroll, 0, 'Document should not scroll');
    assert.equal(scrollMetrics.headerTop, 0, 'Header should stay pinned at top');
    assert.ok(scrollMetrics.composerBottom <= scrollMetrics.viewportH + 1, 'Composer should stay within viewport');
    assert.ok(scrollMetrics.listWidth >= 240 && scrollMetrics.listWidth <= 280, `Channel list width should be 240-280px, got ${scrollMetrics.listWidth}`);
    assert.equal(scrollMetrics.brokenImgs, 0, 'Should have zero broken <img> elements');

    // Scroll back to bottom for screenshot
    await desktop.evaluate(() => {
      const timeline = document.querySelector('[data-testid="channel-ledger-timeline"]');
      if (timeline) timeline.scrollTop = timeline.scrollHeight;
    });
    await desktop.screenshot({ path: path.join(outDir, 'channel-hub-desktop.png') });

    // Interactive check: click retry on partial_failed message
    await desktop.getByRole('button', { name: '重试' }).first().click();
    await desktop.waitForFunction(() => !document.body.innerText.includes('部分失败'));

    // Interactive check: switch mode via compact dropdown
    await desktop.getByTestId('channel-mode-trigger').click();
    await desktop.getByTestId('channel-mode-direct').click();
    await desktop.waitForFunction(() => document.body.innerText.includes('直接发送'));
    assert.deepEqual(errors, [], `Page errors on desktop: ${errors.join('; ')}`);

    // Mobile check
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    mobile.on('pageerror', (err) => errors.push(err.message));
    await mobile.goto(url, { waitUntil: 'load', timeout: 60000 });
    await mobile.waitForSelector('[data-testid="channel-hub-page"]');
    const mobileOverflow = await mobile.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(mobileOverflow, false, 'Mobile should not have horizontal overflow');
    await mobile.screenshot({ path: path.join(outDir, 'channel-hub-mobile.png') });
    // Tap Feishu channel to verify mobile detail page switch
    await mobile.getByTestId('channel-item-feishu').click();
    await mobile.waitForSelector('[data-testid="channel-detail-header"]');
    await mobile.screenshot({ path: path.join(outDir, 'channel-hub-mobile-detail.png') });
    assert.deepEqual(errors, [], `Page errors on mobile: ${errors.join('; ')}`);
    console.log('CHANNEL_HUB_PREVIEW_OK');
  } finally {
    await browser.close();
  }
} finally {
  viteProc.kill();
}
