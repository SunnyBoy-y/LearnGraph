import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { SANDBOX_RUNTIME_SHIM } from '../src/lib/sandbox-runtime-shim.ts';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch {
  ({ chromium } = require(join(process.env.APPDATA, 'npm/node_modules/@playwright/cli/node_modules/playwright')));
}
const before = process.argv.includes('--before');
const canvasBefore = process.argv.includes('--canvas-before');
const output = fileURLToPath(new URL('../previews/desktop-fetch/', import.meta.url));
const origin = process.env.DESKTOP_FETCH_PREVIEW_ORIGIN || 'http://127.0.0.1:5226';
const fixture = `${origin}/scripts/fixtures/desktop-fetch.html`;
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const nativeHtml = `<!doctype html><html lang="en"><meta charset="utf-8">
<script>${SANDBOX_RUNTIME_SHIM}</script>
<style>body{font:16px system-ui;margin:32px;color:#16243a}button{padding:10px 16px;border:1px solid #bcc5d3;border-radius:8px;background:#f3f6fa}output{display:block;margin-top:20px}canvas{display:block;margin:20px 0;border-radius:8px}</style>
<h1 id="title">Native app preview</h1><canvas width="360" height="100"></canvas>
<button id="load">Load native app data</button><output id="result">Ready</output>
<script type="module">
import { label } from './label.js'; document.getElementById('title').textContent=label;
const context=document.querySelector('canvas').getContext('2d');context.fillStyle='#277d68';context.fillRect(0,0,360,100);
document.getElementById('load').onclick=async()=>{try{
const local=await (await fetch('./data.json')).json();
const remote=await (await fetch('https://example.test/native-preview')).json();
document.getElementById('result').textContent=local.value+' / '+remote.value;
}catch(error){document.getElementById('result').textContent=error.message;}};
</script></html>`;
const nativeServer = createServer((request, response) => {
  const files = {
    '/native/test/index.html': ['text/html', nativeHtml],
    '/native/test/label.js': ['text/javascript', 'export const label = "Native app preview";'],
    '/native/test/data.json': ['application/json', JSON.stringify({ value: 'local-file-ok' })],
  };
  const file = files[request.url];
  if (!file) { response.writeHead(404).end(); return; }
  response.writeHead(200, { 'content-type': file[0], 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
  response.end(file[1]);
});
await new Promise(resolve => nativeServer.listen(0, '127.0.0.1', resolve));
const nativeUrl = `http://127.0.0.1:${nativeServer.address().port}/native/test/index.html`;
const results = [];
try {
  for (const [width, height] of canvasBefore ? [] : [[1280, 800], [390, 844]]) {
    for (const dark of [false, true]) {
      for (const web of [false, true]) {
        const page = await browser.newPage({ viewport: { width, height }, locale: 'zh-CN' });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        try {
          const query = new URLSearchParams();
          if (dark) query.set('dark', '');
          if (web) query.set('web', '');
          await page.goto(`${fixture}?${query}`, { waitUntil: 'networkidle' });
          const channel = page.locator('section').filter({ has: page.getByText('网页抓取通道', { exact: true }) }).last();
          await channel.getByText(before || web ? /当前生效通道/ : '本机抓取：就绪', { exact: !before && !web }).waitFor();
          await channel.evaluate(element => element.scrollIntoView({ block: 'start' }));
          if (before || web) {
            await channel.getByRole('alert').filter({ hasText: '全局沙箱抓取开关' }).waitFor();
          } else {
            await channel.getByText('本机抓取：就绪', { exact: true }).waitFor();
            await channel.getByText('已检测到 Microsoft Edge', { exact: true }).waitFor();
            assert.equal(await channel.getByRole('alert').count(), 0);
            assert.equal(await channel.getByRole('switch').count(), 0);
          }
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
          if (!before && !web) assert.equal(overflow, false);
          await page.evaluate(() => document.fonts.ready);
          await page.screenshot({ animations: 'disabled', path: join(output, `${before ? 'before' : 'after'}-${web ? 'web' : 'desktop'}-${width}-${dark ? 'dark' : 'light'}.png`) });
          assert.deepEqual(errors, []);
          results.push({ width, height, dark, web, overflow, errors });
        } finally { await page.close(); }
      }
    }
  }
  const nativePage = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  const nativeErrors = [];
  nativePage.on('pageerror', error => nativeErrors.push(error.message));
  await nativePage.goto(`${fixture}?${new URLSearchParams({ view: 'native', nativeUrl })}`, { waitUntil: 'networkidle' });
  if (before || canvasBefore) {
    await nativePage.getByRole('alert').waitFor();
  } else {
    const frame = nativePage.frameLocator('iframe');
    await frame.getByRole('heading', { name: 'Native app preview' }).waitFor();
    await frame.getByRole('button', { name: 'Load native app data' }).click();
    await frame.getByText('local-file-ok / native-preview-ok', { exact: true }).waitFor();
    assert.equal(await nativePage.locator('iframe').getAttribute('sandbox'), 'allow-scripts');
    assert.equal(await nativePage.getByRole('alert').count(), 0);
    await nativePage.clock.install();
    await nativePage.clock.fastForward(30_000);
    assert.equal(await nativePage.locator('iframe').count(), 1);
  }
  assert.deepEqual(nativeErrors, []);
  await nativePage.screenshot({ path: join(output, `${before || canvasBefore ? 'before' : 'after'}-native-canvas.png`) });
  if (!before && !canvasBefore) {
    await nativePage.goto(`${fixture}?${new URLSearchParams({ view: 'native', nativeUrl, web: '' })}`, { waitUntil: 'networkidle' });
    await nativePage.getByRole('alert').waitFor();
    assert.equal(await nativePage.locator('iframe').count(), 0);
  }
  await nativePage.close();
  if (!before && !canvasBefore) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    for (const [query, expected] of [
      ['browser=chrome', '已检测到 Google Chrome'],
      ['browser=missing', '未检测到 Chrome / Edge'],
      ['browser=unnamed', '已检测到 Chrome / Edge'],
      ['legacy', '本机抓取状态待更新'],
    ]) {
      await page.goto(`${fixture}?${query}`, { waitUntil: 'networkidle' });
      await page.getByText(expected, { exact: true }).waitFor();
      assert.equal(await page.getByRole('alert').count(), 0);
    }
    await page.goto(fixture, { waitUntil: 'networkidle' });
    const advanced = page.locator('details').filter({ has: page.locator('summary').filter({ hasText: '高级工具设置' }) });
    await advanced.locator('summary').click();
    await page.getByText('拦截策略', { exact: true }).waitFor();
    const channels = page.locator('details').filter({ has: page.locator('summary').filter({ hasText: '其他抓取通道' }) });
    await channels.locator('summary').click();
    await channels.getByRole('switch').click();
    await channels.getByRole('button', { name: '保存设置', exact: true }).click();
    await page.waitForFunction(() => window.__desktopFetchPreviewWrites.length === 1);
    assert.deepEqual(await page.evaluate(() => window.__desktopFetchPreviewWrites), [
      { sandbox_enabled: false, priority: ['sandbox', 'remote', 'hosted'] },
    ]);
    for (const query of ['view=html', 'view=html&web']) {
      await page.goto(`${fixture}?${query}`, { waitUntil: 'networkidle' });
      const frame = page.frameLocator('iframe[title="Desktop HTML preview"]');
      await frame.getByRole('button', { name: 'Fetch sample data' }).click();
      await frame.getByText('native-preview-ok', { exact: true }).waitFor();
      const iframe = page.locator('iframe[title="Desktop HTML preview"]');
      assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
      assert.equal(await page.evaluate(() => window.__desktopFetchPreviewRelays.length), 1);
    }
    assert.deepEqual(errors, []);
    await page.screenshot({ path: join(output, 'html-preview.png') });
    await page.close();
    const webPixelDifferences = [];
    const comparePage = await browser.newPage();
    for (const [width] of [[1280], [390]]) {
      for (const dark of [false, true]) {
        const name = `web-${width}-${dark ? 'dark' : 'light'}.png`;
        const beforeImage = await readFile(join(output, `before-${name}`));
        const afterImage = await readFile(join(output, `after-${name}`));
        const changedPixels = beforeImage.equals(afterImage) ? 0 : await comparePage.evaluate(async images => {
          const decode = async source => {
            const image = new Image(); image.src = `data:image/png;base64,${source}`; await image.decode();
            const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
            const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
            return context.getImageData(0, 0, image.width, image.height).data;
          };
          const first = await decode(images[0]); const second = await decode(images[1]);
          let changed = 0;
          for (let index = 0; index < first.length; index += 4) {
            if (first[index] !== second[index] || first[index + 1] !== second[index + 1] ||
                first[index + 2] !== second[index + 2] || first[index + 3] !== second[index + 3]) changed++;
          }
          return changed;
        }, [beforeImage.toString('base64'), afterImage.toString('base64')]);
        assert.ok(changedPixels <= 4, `Web screenshot changed by ${changedPixels} pixels at ${width}px ${dark ? 'dark' : 'light'}`);
        webPixelDifferences.push({ width, dark, changedPixels });
      }
    }
    await comparePage.close();
    await writeFile(join(output, 'web-comparison.json'), JSON.stringify(webPixelDifferences, null, 2));
    await writeFile(join(output, 'index.html'), `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>LearnGraph desktop fetch comparison</title>
<style>body{font:15px system-ui;margin:24px;background:#f6f7f9;color:#18202b}h1{font-size:22px}nav{display:flex;gap:20px;flex-wrap:wrap;margin:18px 0}.comparison{display:flex;gap:20px;overflow:auto}figure{margin:0;min-width:520px;flex:1}img{width:100%;border:1px solid #ddd;border-radius:12px}figcaption{margin-bottom:10px;font-weight:600}</style>
<h1>LearnGraph desktop fetch</h1><p>Actual React components with controlled API responses. Both captures use 1280 × 800 viewports.</p>
<nav><a href="${fixture}">Open interactive desktop preview</a><a href="${fixture}?web">Open web preview</a><a href="${fixture}?view=html">Open shared HTML preview</a></nav>
<div class="comparison"><figure><figcaption>Before</figcaption><img src="before-desktop-1280-light.png"></figure>
<figure><figcaption>After</figcaption><img src="after-desktop-1280-light.png"></figure></div>
<p>Additional light, dark, and narrow screenshots are stored alongside this page. Web captures match within four scrollbar rasterization pixels.</p>
<div class="comparison"><figure><figcaption>Native canvas before</figcaption><img src="before-native-canvas.png"></figure>
<figure><figcaption>Native canvas after</figcaption><img src="after-native-canvas.png"></figure></div></html>`);
  }
  await writeFile(join(output, `${before ? 'before' : 'after'}-results.json`), JSON.stringify({ before, results }, null, 2));
  console.log(JSON.stringify({ before, screenshots: results.length, focusedChecks: before ? 'baseline' : 'passed', output }));
} finally {
  await browser.close();
  nativeServer.closeAllConnections();
  await new Promise(resolve => nativeServer.close(resolve));
}
