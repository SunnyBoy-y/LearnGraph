import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) } catch { ({ chromium } = require(join(process.env.APPDATA, 'npm/node_modules/@playwright/cli/node_modules/playwright'))) }
const origin = process.env.PAPER_IMPORT_ORIGIN || 'http://127.0.0.1:5225'
const output = join(process.cwd(), '..', 'artifacts', 'paper-import')
const baseline = process.argv.includes('--baseline')
await mkdir(output, { recursive: true })
const browser = await chromium.launch({ channel: 'msedge', headless: true })
let activePage
let currentErrors
try {
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 } })
    const page = await context.newPage()
    activePage = page
    const errors = [], leaked = []
    currentErrors = errors
    page.on('pageerror', error => errors.push(error.message))
    page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) leaked.push(request.url()) })
    await page.goto(`${origin}/scripts/fixtures/paper-import.html`, { waitUntil: 'commit', timeout: 90000 })
    await page.getByRole('textbox', { name: '论文关键词', exact: true }).fill('evidence learning')
    await page.getByRole('button', { name: '搜索论文', exact: true }).click()
    await page.getByRole('article', { name: 'Evidence and Learning: A Paper Reader Demonstration', exact: true }).waitFor()
    for (const dark of [false, true]) {
      await page.getByRole('checkbox', { name: '深色', exact: true }).setChecked(dark)
      await page.screenshot({ path: join(output, `${width}-${baseline ? 'before' : 'after'}-${dark ? 'dark' : 'light'}-search.png`) })
      await page.getByRole('checkbox', { name: '已收藏来源', exact: true }).check()
      await page.getByRole('heading', { name: '论文资料与关联', exact: true }).waitFor()
      await page.screenshot({ path: join(output, `${width}-${baseline ? 'before' : 'after'}-${dark ? 'dark' : 'light'}-source.png`) })
      await page.getByRole('button', { name: 'Close', exact: true }).click()
    }
    if (!baseline) {
      const calls = () => page.evaluate(() => JSON.parse(document.documentElement.dataset.paperImportCalls || '[]'))
      const imports = async () => (await calls()).filter(call => call.path.endsWith('/papers/import'))
      const contents = async () => (await calls()).filter(call => call.path.endsWith('/content'))
      await page.getByRole('checkbox', { name: '深色', exact: true }).uncheck()
      assert.equal((await imports()).length, 0)
      assert.equal((await contents()).length, 0)
      await page.getByRole('button', { name: '保存 PDF 到资料库', exact: true }).click()
      await page.getByRole('dialog', { name: '保存论文 PDF', exact: true }).waitFor()
      await page.getByRole('button', { name: '取消', exact: true }).click()
      await page.getByRole('dialog', { name: '保存论文 PDF', exact: true }).waitFor({ state: 'hidden' })
      assert.equal((await imports()).length, 0)
      await page.getByRole('button', { name: '保存 PDF 到资料库', exact: true }).click()
      await page.getByRole('dialog', { name: '保存论文 PDF', exact: true }).waitFor()
      await page.getByRole('button', { name: '确认保存 PDF', exact: true }).click()
      await page.getByText('cdn.example.org', { exact: true }).waitFor()
      assert.equal((await imports()).length, 1)
      assert.deepEqual((await imports())[0].body.authorized_domains, ['example.org'])
      await page.screenshot({ path: join(output, `${width}-after-domain-confirmation.png`) })
      await page.getByRole('button', { name: '授权此域名并重试', exact: true }).click()
      const open = page.getByRole('button', { name: '打开 PDF', exact: true })
      await open.waitFor()
      assert.equal((await imports()).length, 2)
      assert.deepEqual((await imports())[1].body.authorized_domains, ['example.org', 'cdn.example.org'])
      assert.ok((await imports()).every(call => call.workspace === 'paper-import-preview'))
      await page.getByText('仅摘要', { exact: true }).waitFor()
      assert.equal((await contents()).length, 0, 'Saving must not eagerly load the browser PDF viewer')
      assert.equal((await calls()).filter(call => call.path.endsWith('/papers/read') || call.path.endsWith('/papers/save')).length, 0)
      await page.screenshot({ path: join(output, `${width}-after-imported.png`) })
      await open.click()
      const preview = page.getByRole('dialog', { name: 'Evidence and Learning [arxiv-2401.12345v1].pdf', exact: true })
      await preview.waitFor()
      await preview.locator('.document-pdf-page canvas').first().waitFor({ state: 'visible', timeout: 90000 })
      await preview.getByRole('button', { name: '画笔', exact: true }).click()
      const bounds = await preview.locator('[aria-label="PDF 第 1 页"] .document-pdf-ink').boundingBox()
      await page.mouse.move(bounds.x + bounds.width * 0.15, bounds.y + bounds.height * 0.15)
      await page.mouse.down()
      await page.mouse.move(bounds.x + bounds.width * 0.55, bounds.y + bounds.height * 0.15, { steps: 12 })
      await page.mouse.up()
      const inkKey = 'lg:pdf-ink:' + JSON.stringify(['local', 'paper-import-preview', 'paper-file-demo'])
      await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) || '{"strokes":[]}').strokes.length === 1, inkKey)
      const geometry = await preview.evaluate(el => {
        const canvas = el.querySelector('.document-pdf-surface--continuous').getBoundingClientRect()
        const modal = el.getBoundingClientRect()
        return { height: canvas.height, fits: canvas.bottom <= modal.bottom + 1 && modal.top >= 0 && modal.bottom <= innerHeight + 1 }
      })
      assert.ok(geometry.height >= 128 && geometry.fits, JSON.stringify(geometry))
      await page.screenshot({ path: join(output, `${width}-after-pdf-preview.png`) })
      await preview.getByRole('link', { name: '完整阅读', exact: true }).click()
      await page.getByRole('heading', { name: 'Evidence and Learning [arxiv-2401.12345v1].pdf', exact: true }).waitFor()
      await page.locator('[aria-label="PDF 第 1 页"] [data-ink-stroke]').first().waitFor({ state: 'attached' })
      assert.ok((await contents()).length > 0)
      await page.screenshot({ path: join(output, `${width}-after-full-reader.png`) })
      await page.getByRole('button', { name: '返回来源', exact: true }).click()
      await page.getByRole('checkbox', { name: '只读成员', exact: true }).check()
      await page.getByRole('checkbox', { name: '已收藏来源', exact: true }).check()
      const detail = page.getByRole('dialog', { name: '论文资料与关联', exact: true })
      await detail.getByRole('button', { name: '打开 PDF', exact: true }).waitFor()
      assert.equal(await detail.getByRole('button', { name: '保存 PDF 到资料库', exact: true }).count(), 0)
      await detail.getByRole('button', { name: '打开 PDF', exact: true }).click()
      await preview.locator('.document-pdf-page canvas').first().waitFor({ state: 'visible' })
      await preview.locator('[data-ink-stroke]').first().waitFor({ state: 'attached' })
      await page.screenshot({ path: join(output, `${width}-after-readonly-preview.png`) })
      await preview.getByRole('button', { name: 'Close', exact: true }).click()
      await detail.getByRole('button', { name: 'Close', exact: true }).click()
      assert.equal((await imports()).length, 2, 'Opening an existing PDF as a viewer must never call the import route')
      const unexpectedWrites = (await calls()).filter(call => !['GET', 'HEAD'].includes(call.method) && !call.path.endsWith('/papers/search') && !call.path.endsWith('/papers/import') && !(call.path.endsWith('/reading-state') && call.method === 'PUT'))
      assert.deepEqual(unexpectedWrites, [], 'No indexing, chat, graph or unrelated write may be triggered')
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    assert.deepEqual(errors, [])
    assert.deepEqual(leaked, [])
    console.log(JSON.stringify({ width, phase: baseline ? 'before' : 'after', errors: 0, realApiRequests: 0 }))
    await context.close()
  }
} catch (error) {
  if (activePage && !activePage.isClosed()) {
    await activePage.screenshot({ path: join(output, 'verification-failure.png'), timeout: 5000 }).catch(() => {})
    console.error(JSON.stringify({ errors: currentErrors, body: (await activePage.locator('body').innerText({ timeout: 5000 }).catch(() => '')).slice(0, 2400) }))
  }
  throw error
} finally { await browser.close() }
