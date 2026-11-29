import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); }
catch { ({ chromium } = createRequire(path.join(process.env.APPDATA, 'npm/node_modules/'))('@playwright/cli/node_modules/playwright')); }
const fallback = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ms-playwright/chromium-1243/chrome-win64/chrome.exe');
const browser = await chromium.launch({ executablePath: process.env.LEARNGRAPH_CHROMIUM || (existsSync(chromium.executablePath()) ? undefined : fallback) });
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({viewport: {width, height: 860}, hasTouch: width < 500});
    const receipts = new Map();
    let progressReads = 0;
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/v1/**', async route => {
      const req = route.request();
      const {pathname} = new URL(req.url());
      const card = pathname.match(/\/widgets\/(form|review|progress)(\/action)?$/)?.[1];
      if (card && req.method() === 'POST') {
        const {action, values, note, revision, request_id} = req.postDataJSON();
        assert.equal(revision, 1);
        assert.ok(request_id);
        if (card === 'form') assert.deepEqual(values, {topic: '数学', hours: 4, remind: true});
        else assert.equal(note, '补充核对说明');
        const data = {status: 'recorded', revision: 2, result: {action, values, note}, resumed: card === 'review'};
        receipts.set(card, data);
        return route.fulfill({json: data});
      }
      if (card === 'progress') return route.fulfill({json: ++progressReads === 1 ? {status: 'running', used: 1, total: 2} : {status: 'completed', used: 2, total: 2}});
      if (card) return route.fulfill({json: receipts.get(card) ?? {status: 'pending', revision: 1}});
      const file = pathname.match(/\/files\/(image|audio|video)(\/stream-ticket|\/stream)?$/);
      if (file?.[2] === '/stream-ticket') return route.fulfill({json: {ticket: 'stub'}});
      if (file?.[2] === '/stream') {
        if (file[1] === 'image') return route.fulfill({contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/k1sAAAAASUVORK5CYII=', 'base64')});
        // Leave the two requests pending until the interaction checks finish.
        return;
      }
      if (file) return route.fulfill({json: {original_name: file[1], mime_type: `${file[1]}/${file[1] === 'image' ? 'png' : 'mp4'}`}});
      return route.fulfill({status: 404});
    });
    await page.goto('http://127.0.0.1:5197/interactive-cards-qa.html', {waitUntil: 'domcontentloaded'});
    const form = page.getByRole('region', {name: '表单'});
    await form.getByLabel('时长').fill('8');
    await form.getByRole('button', {name: '提交', exact: true}).click();
    assert.equal(receipts.size, 0);
    await form.getByLabel('时长').fill('4');
    await form.getByRole('switch', {name: '启用提醒'}).check();
    await form.getByRole('button', {name: '提交', exact: true}).click();
    await form.getByText('已提交', {exact: true}).waitFor();
    const review = page.getByRole('region', {name: '审核', exact: true});
    await review.getByRole('button', {name: '修改', exact: true}).click();
    await review.getByLabel('修改说明').fill('补充核对说明');
    await review.getByRole('button', {name: '提交修改', exact: true}).click();
    await review.getByText('后续任务已入队', {exact: false}).waitFor();
    await page.getByText('已完成 · 2/2 轮').waitFor();
    await page.getByRole('region', {name: '外部服务'}).getByText('13 °C 晴').waitFor();
    const media = page.getByRole('region', {name: '多媒体'});
    for (const selector of ['img[alt=image]', 'audio[controls]', 'video[controls]']) await media.locator(selector).waitFor({state: 'attached'});
    await page.getByRole('region', {name: '消息连接器'}).getByText('已连接').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await page.reload({waitUntil: 'domcontentloaded'});
    await form.getByText('已提交', {exact: true}).waitFor();
    await page.getByRole('button', {name: '切换只读'}).click();
    assert.equal(await review.getByRole('button').count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`Interactive card browser checks passed at ${width}px`);
  }
} finally { await browser.close(); }
