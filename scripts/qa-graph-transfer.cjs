const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const root = path.resolve('tmp/graph-transfer-qa');
  await fs.mkdir(root, { recursive: true });
  const origin = process.env.GRAPH_TRANSFER_PREVIEW_ORIGIN || 'http://127.0.0.1:5217';
  const url = `${origin}/scripts/fixtures/graph-transfer.html`;
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(60_000);
  try {
    for (const [label, width, dark] of [['desktop', 1440, false], ['dark', 1440, true], ['mobile', 390, false]]) {
      await page.setViewportSize({ width, height: 1000 });
      const suffix = dark ? '&dark=1' : '';
      await page.goto(`${url}?before=1${suffix}`);
      await page.getByRole('heading', { name: '图谱书架', exact: true }).waitFor();
      await page.screenshot({ path: path.join(root, `${label}-before.png`), fullPage: true });
      await page.goto(`${url}?after=1${suffix}`);
      await page.getByRole('button', { name: '导入图谱', exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${label}: horizontal overflow`);
      await page.screenshot({ path: path.join(root, `${label}-after.png`), fullPage: true });
      await page.getByRole('button', { name: /更多操作/ }).first().click();
      const downloadPromise = page.waitForEvent('download');
      await page.getByRole('menuitem', { name: '导出图谱（JSON）' }).click();
      const download = await downloadPromise;
      const exportedPath = path.join(root, `${label}-export.json`);
      await download.saveAs(exportedPath);
      const archive = JSON.parse(await fs.readFile(exportedPath, 'utf8'));
      assert.equal(archive.format, 'learngraph');
      assert.equal(archive.version, 1);
      assert.equal(archive.graphs[0].nodes.length, 3);
      assert.equal(archive.graphs[0].nodes[0].mastery_stars, undefined);
      await page.getByLabel('选择图谱 JSON 文件').setInputFiles(exportedPath);
      await page.getByText('3 个节点 · 2 条关系', { exact: true }).waitFor();
      await page.screenshot({ path: path.join(root, `${label}-import-preview.png`), fullPage: true });
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await page.getByLabel('选择图谱 JSON 文件').setInputFiles(exportedPath);
      await page.getByRole('button', { name: '确认导入 1 本图谱', exact: true }).click();
      await page.getByRole('button', { name: '更多图谱操作', exact: true }).waitFor();
      await page.getByRole('button', { name: '更多图谱操作', exact: true }).click();
      await page.getByRole('menuitem', { name: '导出图谱（JSON）' }).waitFor();
      await page.keyboard.press('Escape');
      await page.screenshot({ path: path.join(root, `${label}-imported-workbench.png`), fullPage: true });
      const overflowing = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      if (overflowing) console.log('Overflow', await page.evaluate(() => [...document.querySelectorAll('main,header,section,div')].map(el => ({ tag: el.tagName, cls: el.className, right: el.getBoundingClientRect().right, width: el.getBoundingClientRect().width })).filter(el => el.right > innerWidth + 1).slice(0, 20)));
      assert.equal(overflowing, false, `${label} workbench overflow`);
    }
    await page.goto(url);
    const legacy = { title: '旧版图谱', nodes: [{ id: 'a', label: '根', node_type: 'root' }], edges: [] };
    await page.getByLabel('选择图谱 JSON 文件').setInputFiles({ name: 'legacy-batch.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify([legacy, legacy])) });
    await page.getByRole('button', { name: '确认导入 2 本图谱', exact: true }).click();
    await page.getByRole('heading', { name: '图谱书架', exact: true }).waitFor();
    await page.getByRole('article').filter({ hasText: '旧版图谱' }).first().waitFor();
    assert.equal(await page.getByRole('article').count(), 3);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ passed: true, states: ['desktop', 'dark', 'mobile'], checked: ['download', 'preview', 'cancel', 'roundtrip', 'workbench export menu', 'legacy batch'], artifacts: root }, null, 2));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
