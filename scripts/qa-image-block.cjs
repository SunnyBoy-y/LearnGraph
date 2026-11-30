const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const bin = process.env.PATH.split(path.delimiter).find(dir => fs.existsSync(path.resolve(dir, '../playwright/package.json')));
if (!bin) throw new Error('Use npx --package=playwright -c "node scripts/qa-image-block.cjs"');
const { chromium } = require(path.resolve(bin, '../playwright'));

(async () => {
  const browser = await chromium.launch({headless: true, channel: process.env.IMAGE_QA_BROWSER || undefined});
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 860 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const failures = [];
    let brokenImage = false;
    page.on('pageerror', error => failures.push(error.message));
    await page.route('**/api/v1/files/fixture-*/stream-ticket', route => route.fulfill({ json: { ticket: 'fixture' } }));
    await page.route('**/api/v1/files/fixture-*/save-to-library', route => route.fulfill({ json: {} }));
    await page.route('**/files/fixture-*/stream?*', route => {
      const id = Number(route.request().url().match(/fixture-(\d)/)[1]);
      if (brokenImage && id === 0) return route.fulfill({ status: 404 });
      return route.fulfill({contentType:'image/svg+xml', body:`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300"><rect width="400" height="300" fill="${['#8fafb5','#9cac93','#ad9b8e'][id]}"/><path d="M0 230l110-120 65 72 70-80 155 130v68H0Z" fill="#506d65"/><circle cx="322" cy="66" r="25" fill="#ecdcae"/></svg>`});
    });
    await page.goto(process.env.IMAGE_QA_URL || 'http://127.0.0.1:5297/image-block-qa.html', {waitUntil: 'domcontentloaded', timeout: 90000});
    const gallery = page.locator('[data-image-layout=gallery]');
    await gallery.locator('img').first().waitFor({timeout: 12000}).catch(async error => { console.error(failures, (await page.locator('body').innerText()).slice(0, 1000)); throw error; });
    assert.equal(await page.locator('.lg-image-block').count(), 6);
    const element = await gallery.elementHandle();
    await page.getByRole('button',{name:'重播'}).click();
    await gallery.getByText('正在加载图片…').first().waitFor({state:'attached'});
    await gallery.locator('img').first().waitFor({timeout: 12000}).catch(async error => { console.error(failures, (await page.locator('body').innerText()).slice(0, 1000)); throw error; });
    assert.ok(await gallery.evaluate((current, original) => current === original, element));
    for (const mode of ['桌面','手机','侧栏']) {
      await page.setViewportSize({width: mode === '手机' ? 390 : 1000, height: 860});
      await page.getByRole('button',{name:mode}).click();
      const widths = await gallery.locator('.lg-image-block__items').evaluate(el => ({ client:el.clientWidth, scroll:el.scrollWidth }));
      assert.equal(widths.scroll > widths.client, mode !== '桌面');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const thumb = await page.locator('[data-image-layout=image_text] img').first().boundingBox();
      if (mode !== '桌面') assert.ok(thumb.width >= 84 && thumb.width <= 104, `thumbnail ${thumb.width}`);
      assert.equal(await page.locator('[data-image-layout=figure] img').evaluate(el => getComputedStyle(el).objectFit), 'contain');
    }
    await gallery.getByRole('button',{name:'放大图片：湖景'}).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('link',{name:'来源网页'}).waitFor();
    assert.equal(await dialog.getByRole('link',{name:'原图'}).getAttribute('href'), 'https://example.com/photo-0.png');
    await dialog.getByRole('button',{name:'复制链接'}).click();
    await dialog.getByText('已复制图片链接').waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'https://example.com/photo-0.png');
    await dialog.getByRole('button',{name:'保存到文件库'}).click();
    await dialog.getByText('已保存到文件库').waitFor();
    await dialog.getByRole('button',{name:'基于图片追问'}).click();
    await page.locator('output').getByText('fixture-0').waitFor();
    brokenImage = true;
    await page.reload({waitUntil: 'domcontentloaded', timeout: 90000});
    await gallery.getByText('图片暂时无法加载').waitFor();
    await gallery.getByRole('button',{name:'放大图片：古村'}).waitFor();
    assert.deepEqual(failures, []);
    console.log('ImageBlock: desktop, mobile, rail, in-place replay, viewer, attribution, copy, save, follow-up and broken image passed (fixtures)');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
