import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) } catch { ({ chromium } = require(join(process.env.APPDATA, 'npm/node_modules/@playwright/cli/node_modules/playwright'))) }
const origin = process.env.PAPER_IMPORT_ORIGIN || 'http://127.0.0.1:5225'
const output = join(process.cwd(), '..', 'artifacts', 'paper-library')
const baseline = process.argv.includes('--baseline')
await mkdir(output, { recursive: true })
const browser = await chromium.launch({ channel: 'msedge', headless: true })
let activePage
let diagnostics
try {
  for (const width of process.argv.includes('--mobile') ? [390] : [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 } })
    const page = await context.newPage()
    activePage = page
    const errors = [], requests = []
    diagnostics = { width, errors, requests }
    await page.addInitScript(() => {
      const events = []
      for (const type of ['pointerdown', 'pointerup', 'click', 'focusin']) document.addEventListener(type, event => {
        const target = event.target instanceof Element ? event.target : null
        const button = target?.closest('button')
        events.push({ type, target: (button?.getAttribute('aria-label') || button?.textContent || target?.getAttribute('data-slot') || target?.tagName || '').trim().slice(0, 40), dialogs: [...document.querySelectorAll('[role=dialog]')].map(el => ({ title: el.querySelector('h2')?.textContent, state: el.getAttribute('data-state') })) })
        if (events.length > 60) events.shift()
        document.documentElement.dataset.paperLibraryEvents = JSON.stringify(events)
      }, true)
    })
    page.on('pageerror', error => errors.push(error.message))
    page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url()) })
    await page.goto(`${origin}/scripts/fixtures/paper-import.html?library`, { waitUntil: 'commit', timeout: 90000 })
    await page.getByRole('heading', { name: '资料库', exact: true }).waitFor({ timeout: 90000 })
    for (const dark of [false, true]) {
      await page.getByRole('checkbox', { name: '深色', exact: true }).setChecked(dark)
      await page.screenshot({ path: join(output, `${width}-${baseline ? 'before' : 'after'}-${dark ? 'dark' : 'light'}-library.png`) })
    }
    if (!baseline) {
      const calls = () => page.evaluate(() => JSON.parse(document.documentElement.dataset.paperImportCalls || '[]'))
      const count = async suffix => (await calls()).filter(call => call.path.endsWith(suffix)).length
      await page.getByRole('checkbox', { name: '深色', exact: true }).uncheck()
      assert.equal(await count('/papers/search'), 0)
      await page.getByRole('textbox', { name: '搜索资料', exact: true }).fill('library draft')
      await page.getByRole('button', { name: '论文检索与渠道', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '论文检索与渠道', exact: true })
      await dialog.waitFor()
      assert.equal(await count('/papers/search'), 0)
      await dialog.getByRole('textbox', { name: '论文关键词', exact: true }).fill('evidence learning')
      await dialog.getByRole('combobox', { name: '论文来源', exact: true }).click()
      await page.getByRole('option', { name: 'arXiv 预印本', exact: true }).click()
      await dialog.getByText('作者、年份与开放获取筛选', { exact: true }).click()
      await dialog.getByRole('textbox', { name: '作者', exact: true }).fill('Example Researcher')
      await dialog.getByRole('spinbutton', { name: '起始年份', exact: true }).fill('2022')
      await dialog.getByRole('spinbutton', { name: '结束年份', exact: true }).fill('2026')
      await dialog.getByRole('checkbox', { name: '仅开放获取', exact: true }).check()
      await dialog.getByRole('combobox', { name: '论文排序', exact: true }).click()
      await page.getByRole('option', { name: '最新优先', exact: true }).click()
      await dialog.getByRole('button', { name: '搜索论文', exact: true }).click()
      await dialog.getByRole('article', { name: 'Evidence and Learning: A Paper Reader Demonstration', exact: true }).waitFor()
      await dialog.getByRole('button', { name: '读取公开正文', exact: true }).click()
      await dialog.getByText('Synthetic excerpt, not an indexing result.', { exact: true }).waitFor()
      await page.screenshot({ path: join(output, `${width}-after-paper-search.png`) })
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await page.getByRole('textbox', { name: '搜索资料', exact: true }).inputValue(), 'library draft')
      await page.getByRole('button', { name: '论文检索与渠道', exact: true }).click()
      await dialog.waitFor()
      assert.equal(await dialog.getByRole('textbox', { name: '论文关键词', exact: true }).inputValue(), 'evidence learning')
      assert.equal(await dialog.getByRole('textbox', { name: '作者', exact: true }).inputValue(), 'Example Researcher')
      await dialog.getByText('Synthetic excerpt, not an indexing result.', { exact: true }).waitFor()
      assert.equal(await count('/papers/search'), 1)
      assert.equal(await count('/papers/read'), 1)
      await dialog.getByRole('button', { name: '保存 PDF 到资料库', exact: true }).click()
      const confirmation = page.getByRole('dialog', { name: '保存论文 PDF', exact: true })
      await confirmation.waitFor()
      await page.mouse.click(5, 5)
      await confirmation.waitFor({ state: 'hidden' })
      await dialog.waitFor()
      assert.equal(await count('/papers/import'), 0)
      await dialog.getByRole('button', { name: '保存 PDF 到资料库', exact: true }).click()
      await confirmation.waitFor()
      await page.getByRole('button', { name: '确认保存 PDF', exact: true }).click()
      await page.getByRole('button', { name: '授权此域名并重试', exact: true }).click()
      await dialog.getByRole('button', { name: '打开 PDF', exact: true }).click()
      const preview = page.getByRole('dialog', { name: 'Evidence and Learning [arxiv-2401.12345v1].pdf', exact: true })
      await preview.locator('.document-pdf-page canvas').first().waitFor({ state: 'visible', timeout: 90000 })
      await preview.getByRole('link', { name: '完整阅读', exact: true }).click()
      await page.getByRole('heading', { name: 'Evidence and Learning [arxiv-2401.12345v1].pdf', exact: true }).waitFor()
      await page.locator('.document-pdf-page canvas').first().waitFor({ state: 'visible' })
      await page.getByRole('button', { name: '返回来源', exact: true }).click()
      await dialog.waitFor()
      assert.equal(await dialog.getByRole('textbox', { name: '论文关键词', exact: true }).inputValue(), 'evidence learning')
      assert.equal(await dialog.getByRole('combobox', { name: '论文来源', exact: true }).textContent(), 'arXiv 预印本')
      assert.equal(await dialog.getByRole('textbox', { name: '作者', exact: true }).inputValue(), 'Example Researcher')
      assert.equal(await dialog.getByRole('spinbutton', { name: '起始年份', exact: true }).inputValue(), '2022')
      assert.equal(await dialog.getByRole('spinbutton', { name: '结束年份', exact: true }).inputValue(), '2026')
      assert.equal(await dialog.getByRole('checkbox', { name: '仅开放获取', exact: true }).isChecked(), true)
      assert.equal(await dialog.getByRole('combobox', { name: '论文排序', exact: true }).textContent(), '最新优先')
      await dialog.getByText('Synthetic excerpt, not an indexing result.', { exact: true }).waitFor()
      await dialog.getByRole('button', { name: '打开 PDF', exact: true }).waitFor()
      assert.equal(await count('/papers/search'), 1)
      assert.equal(await count('/papers/read'), 1)
      assert.equal(await count('/papers/import'), 2)
      await page.screenshot({ path: join(output, `${width}-after-reader-return.png`) })
      const bounds = await dialog.boundingBox()
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width + 1 && bounds.y >= 0 && bounds.y + bounds.height <= 1001)
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await page.getByRole('textbox', { name: '搜索资料', exact: true }).inputValue(), 'library draft')
      const writes = (await calls()).filter(call => !['GET', 'HEAD'].includes(call.method) && !['/papers/search', '/papers/read', '/papers/import', '/reading-state'].some(suffix => call.path.endsWith(suffix)))
      assert.deepEqual(writes, [])
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    assert.deepEqual(errors, [])
    assert.deepEqual(requests, [])
    console.log(JSON.stringify({ width, phase: baseline ? 'before' : 'after', errors: 0, realApiRequests: 0 }))
    await context.close()
  }
} catch (error) {
  if (activePage && !activePage.isClosed()) {
    await activePage.screenshot({ path: join(output, 'failure.png'), timeout: 5000 }).catch(() => {})
    console.error(JSON.stringify({ ...diagnostics, state: await activePage.evaluate(() => ({ location: document.documentElement.dataset.paperPreviewLocation, events: JSON.parse(document.documentElement.dataset.paperLibraryEvents || '[]'), calls: JSON.parse(document.documentElement.dataset.paperImportCalls || '[]').slice(-8) })).catch(() => ({})), body: (await activePage.locator('body').innerText({ timeout: 5000 }).catch(() => '')).slice(0, 1800) }))
  }
  throw error
} finally { await browser.close() }
