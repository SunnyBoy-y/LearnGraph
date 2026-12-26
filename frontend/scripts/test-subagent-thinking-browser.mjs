import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); }
catch { ({ chromium } = createRequire(path.join(process.env.APPDATA, 'npm/node_modules/'))('@playwright/cli/node_modules/playwright')); }
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const executablePath = process.env.LEARNGRAPH_CHROMIUM || (existsSync(chromium.executablePath()) ? undefined : existsSync(chrome) ? chrome : undefined);
const output = path.resolve(process.env.LEARNGRAPH_QA_OUTPUT || '../artifacts/subagent-thinking');
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ executablePath });
const report = [];
try {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/api/v1/**', route => route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ status: 'SUCCEEDED', spec_json: {} }) }));
      await page.goto(`${process.env.LEARNGRAPH_QA_URL || 'http://127.0.0.1:5197'}/scripts/fixtures/subagent-thinking.html`);
      const answer = page.locator('.message-answer-segment');
      const fold = page.locator('.thinking-chain');
      await answer.waitFor().catch(async error => {
        await page.screenshot({ path: path.join(output, 'failed.png'), fullPage: true });
        console.error(JSON.stringify({ errors, body: await page.locator('body').innerText() }, null, 2));
        throw error;
      });
      if (theme === 'dark') await page.getByRole('button', { name: '切换深色', exact: true }).click();
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await fold.count(), 1);
      assert.equal(await page.getByRole('button', { name: '展开思维链条', exact: true }).getAttribute('aria-expanded'), 'false');
      assert.equal(await page.locator('details').count(), 0, 'task cards start inside the collapsed fold');
      assert.equal(await answer.isVisible(), true);
      const foldedPlacement = await page.evaluate(() => {
        const fold = document.querySelector('.thinking-chain');
        const answer = document.querySelector('.message-answer-segment');
        return { beforeBody: Boolean(fold.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING),
          foldBottom: fold.getBoundingClientRect().bottom, answerTop: answer.getBoundingClientRect().top };
      });
      assert.equal(foldedPlacement.beforeBody, true);
      assert.ok(foldedPlacement.foldBottom <= foldedPlacement.answerTop);
      await page.screenshot({ path: path.join(output, `after-collapsed-${theme}-${viewport.width}.png`), fullPage: true });
      await page.getByRole('button', { name: '展开思维链条', exact: true }).click();
      await page.locator('.thinking-chain__content details').first().waitFor();
      assert.equal(await fold.locator('details').count(), 2);
      assert.equal(await page.locator('details').count(), 2, 'no duplicate task cards outside the fold');
      await fold.locator('details summary').first().click();
      await page.getByText('核对完成，已将本组讲义的复习建议交回主代理。', { exact: true }).waitFor();
      await page.screenshot({ path: path.join(output, `after-expanded-${theme}-${viewport.width}.png`), fullPage: true });
      await page.getByRole('button', { name: '收起思维链条', exact: true }).click();
      await page.locator('.thinking-chain__content details').first().waitFor({ state: 'detached' });
      await page.getByRole('button', { name: '查看修改前（复现）', exact: true }).click();
      assert.equal(await page.locator('details').count(), 2);
      assert.equal(await fold.locator('details').count(), 0);
      assert.equal(await page.evaluate(() => Boolean(document.querySelector('.message-answer-segment').compareDocumentPosition(document.querySelector('details')) & Node.DOCUMENT_POSITION_FOLLOWING)), true);
      await page.screenshot({ path: path.join(output, `before-${theme}-${viewport.width}.png`), fullPage: true });
      await page.getByRole('button', { name: '查看修改后', exact: true }).click();
      await page.getByRole('button', { name: '仅保留子代理任务', exact: true }).click();
      assert.equal(await fold.count(), 1, 'task-only replies keep the same process fold');
      await page.getByRole('button', { name: '任务执行中', exact: true }).click();
      assert.equal(await page.getByRole('button', { name: '收起思维链条', exact: true }).getAttribute('aria-expanded'), 'true');
      assert.equal(await fold.locator('details').count(), 2);
      await page.getByRole('button', { name: '生成正文', exact: true }).click();
      await page.getByRole('button', { name: '展开思维链条', exact: true }).waitFor();
      assert.equal(await answer.isVisible(), true);
      await page.getByRole('button', { name: '本轮完成', exact: true }).click();
      assert.equal(await page.getByRole('button', { name: '展开思维链条', exact: true }).getAttribute('aria-expanded'), 'false');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
      assert.deepEqual(errors, []);
      report.push({ viewport, theme, foldedPlacement, taskCount: 2, taskOnly: true, automaticCollapse: true, errors });
      await page.close();
    }
  }
  writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  writeFileSync(path.join(output, 'comparison.html'), `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>子代理任务归入思维栏 · 修改前后</title>
<style>body{margin:0;padding:24px;background:#f5f5f5;color:#222;font:16px/1.6 system-ui,sans-serif}main{max-width:1440px;margin:auto}h1{font-size:24px}h2{font-size:18px}.pair{display:grid;grid-template-columns:1fr 1fr;gap:16px}figure{margin:0;background:white;border:1px solid #ddd;border-radius:12px;overflow:hidden}figcaption{padding:12px}img{width:100%;height:auto;display:block}details{margin:16px 0 32px}summary{cursor:pointer}@media(max-width:700px){.pair{grid-template-columns:1fr}body{padding:12px}}</style>
</head><body><main><h1>子代理任务归入思维栏</h1>
<p>完成后的子代理任务收入最终回答正文前的同一折叠思维栏，展开可查看任务详情。</p>
<p>以下为实际前端组件搭配模拟任务数据的浏览器截图；修改前为原有布局复现，未验证线上部署。</p>
${report.map(({ theme, viewport }) => `<section><h2>${theme === 'light' ? '浅色' : '深色'} · ${viewport.width}px</h2>
<div class="pair"><figure><figcaption>修改前（复现）：任务卡在正文下方</figcaption><img src="before-${theme}-${viewport.width}.png" alt="修改前"></figure>
<figure><figcaption>修改后：思维栏位于正文之前，任务卡已收起</figcaption><img src="after-collapsed-${theme}-${viewport.width}.png" alt="修改后折叠状态"></figure></div>
<details><summary>查看修改后展开的任务详情</summary><img src="after-expanded-${theme}-${viewport.width}.png" alt="思维栏展开后的任务详情"></details></section>`).join('')}
</main></body></html>`);
  console.log(JSON.stringify({ passed: true, scenarios: report.length, output, report }, null, 2));
} finally { await browser.close(); }
