import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); }
catch { ({ chromium } = createRequire(path.join(process.env.APPDATA, 'npm/node_modules/'))('@playwright/cli/node_modules/playwright')); }
const executablePath = [process.env.LEARNGRAPH_CHROMIUM, chromium.executablePath(),
  path.join(process.env.LOCALAPPDATA, 'ms-playwright/chromium-1243/chrome-win64/chrome.exe'),
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(candidate => candidate && existsSync(candidate));
assert.ok(executablePath, 'A local Chrome, Edge or Playwright Chromium installation is required');
const browser = await chromium.launch({ executablePath });
const origin = process.env.CHANNEL_PREVIEW_ORIGIN || 'http://127.0.0.1:15281';
const output = process.env.CHANNEL_PREVIEW_OUTPUT || path.resolve('../artifacts/channel-rich-history');
mkdirSync(output, { recursive: true });

try {
  for (const width of [1440, 390]) {
    for (const dark of [false, true]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
      const errors = [];
      const writes = [];
      page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
      page.on('request', request => {
        if (/\/api\//.test(request.url()) && request.method() !== 'GET') writes.push(request.url());
      });
      for (const before of [true, false]) {
        await page.goto(`${origin}/scripts/fixtures/channel-workbench.html?rich-history${before ? '&before' : ''}${dark ? '&dark' : ''}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        assert.match(await page.title(), /渠道工作台/);
        if (width < 500) await page.getByText('飞书 · 学习助手', { exact: true }).first().click();
        const message = page.getByTestId('channel-msg-outbound').first();
        await message.waitFor({ timeout: 60000 });
        await message.getByRole('button', { name: '下载或查看 参考资料.txt', exact: true }).waitFor();
        if (before) {
          assert.equal(await message.locator('iframe').count(), 0);
          assert.match(await message.innerText(), /完整图表和画布请查看来源会话/);
        } else {
          await message.getByText('每日学习时长', { exact: true }).waitFor();
          await message.locator('svg.recharts-surface').first().waitFor();
          await message.getByText('学习关系图', { exact: true }).waitFor();
          await message.locator('[data-svg-node="native-label"]').waitFor();
          const renderedText = await message.innerText();
          assert.ok(renderedText.indexOf('阅读 → 练习 → 复盘') < renderedText.indexOf('原生画布之后继续正文。'));
          await page.waitForFunction(() => [...document.querySelectorAll('[data-testid=channel-msg-outbound] img')].some(image => image.naturalWidth > 0));
          const frame = message.locator('iframe').first();
          await frame.waitFor();
          const content = await frame.contentFrame();
          await content.getByText('今日学习计划', { exact: true }).waitFor();
          await content.locator('input[type=checkbox]').first().check();
          await content.getByText('1 / 2 已完成', { exact: true }).waitFor();
          await message.locator('iframe[title="归档 HTML 摘要"]').contentFrame().getByText('本周复盘', { exact: true }).waitFor();
          const fileHtml = message.locator('iframe[title$="stored-plan.html"]');
          await fileHtml.contentFrame().getByText('文件中的画布', { exact: true }).waitFor();
          await fileHtml.contentFrame().getByRole('button', { name: '本地操作', exact: true }).click();
          await fileHtml.contentFrame().getByRole('button', { name: '本地操作已完成', exact: true }).waitFor();
          const quiz = message.getByRole('region', { name: '即时验收题', exact: true });
          await quiz.getByText('以下哪个协议运行在传输层？', { exact: true }).waitFor();
          assert.equal(await quiz.getByRole('button', { name: '重新作答', exact: true }).isDisabled(), true);
          assert.equal(await quiz.getByRole('radio').evaluateAll(radios => radios.every(radio => radio.hasAttribute('disabled'))), true);
          assert.match(await quiz.innerText(), /回答正确/);
          await fileHtml.evaluate(frame => window.dispatchEvent(new MessageEvent('message', {
            source: frame.contentWindow, origin: 'null',
            data: { lg: 1, kind: 'net.fetch', id: 777, url: 'https://example.com/history-probe' },
          })));
          assert.equal(await page.evaluate(() => Number(document.documentElement.dataset.previewNetworkRelays || 0)), 0);
          assert.equal(await message.getByText('本周学习安排', { exact: true }).count(), 1);
          assert.equal(await message.getByText('流程图、数据图表与 HTML 画布', { exact: true }).count(), 0);
          await message.getByText('本周学习安排', { exact: true }).scrollIntoViewIfNeeded();
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        assert.deepEqual(errors, []);
        await page.screenshot({ path: path.join(output, `${width}-${dark ? 'dark' : 'light'}-${before ? 'before' : 'after'}.png`) });
        if (!before && width === 1440 && !dark) {
          await message.locator('iframe').first().scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(output, '1440-light-html.png') });
        }
        if (!before) {
          if (width < 500) await page.getByRole('button', { name: '返回渠道列表' }).click();
          await page.getByText('微信 · 学习助手', { exact: true }).first().click();
          const wechat = page.getByTestId('channel-msg-outbound').first();
          await wechat.getByText('每日学习时长', { exact: true }).waitFor();
          await wechat.locator('iframe').first().contentFrame().getByText('今日学习计划', { exact: true }).waitFor();
          await wechat.locator('iframe[title$="stored-plan.html"]').contentFrame().getByText('文件中的画布', { exact: true }).waitFor();
          assert.equal(await wechat.getByRole('button', { name: '重新作答', exact: true }).isDisabled(), true);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        }
      }
      assert.deepEqual(writes, []);
      console.log(`Channel rich history passed: ${width}px ${dark ? 'dark' : 'light'}`);
      await page.close();
    }
  }
} finally { await browser.close(); }
