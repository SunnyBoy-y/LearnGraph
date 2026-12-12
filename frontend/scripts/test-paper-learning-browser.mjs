import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) } catch {
  ({ chromium } = require(join(process.env.APPDATA, 'npm/node_modules/@playwright/cli/node_modules/playwright')))
}
const baseline = process.argv.includes('--baseline')
const origin = process.env.PAPER_LEARNING_ORIGIN || 'http://127.0.0.1:5224'
const output = join(process.cwd(), '..', 'artifacts', 'paper-learning')
await mkdir(output, { recursive: true })
const browser = await chromium.launch({ channel: 'msedge', headless: true })
try {
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, permissions: ['clipboard-read', 'clipboard-write'] })
    const page = await context.newPage()
    const errors = []
    const requests = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url()) })
    await page.goto(`${origin}/scripts/fixtures/paper-learning.html`, { waitUntil: 'networkidle', timeout: 90000 })
    assert.match(await page.title(), /LearnGraph 论文学习/)
    await page.getByRole('textbox', { name: '论文关键词', exact: true }).fill('retrieval augmented learning')
    await page.getByRole('button', { name: '搜索论文', exact: true }).click()
    await page.getByRole('button', { name: '读取公开正文', exact: true }).click()
    await page.getByText('1. Introduction', { exact: false }).first().waitFor()
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: join(output, `${width}-${baseline ? 'before' : 'after'}-search.png`), fullPage: false })
    if (!baseline) {
      await page.getByRole('button', { name: '保存为论文渠道', exact: true }).click()
      await page.getByRole('textbox', { name: '渠道名称', exact: true }).fill('检索增强学习')
      await page.getByRole('button', { name: '保存渠道', exact: true }).click()
      await page.getByRole('button', { name: '打开渠道 检索增强学习', exact: true }).waitFor()
      await page.reload({ waitUntil: 'networkidle' })
      assert.equal(await page.locator('article').count(), 0)
      await page.getByRole('button', { name: '打开渠道 检索增强学习', exact: true }).click()
      assert.equal(await page.getByRole('textbox', { name: '论文关键词', exact: true }).inputValue(), 'retrieval augmented learning')
      await page.getByRole('button', { name: '编辑渠道 检索增强学习', exact: true }).click()
      await page.getByRole('textbox', { name: '渠道名称', exact: true }).fill('RAG 论文')
      await page.getByRole('button', { name: '保存渠道', exact: true }).click()
      await page.getByRole('button', { name: '打开渠道 RAG 论文', exact: true }).waitFor()
      await page.getByRole('button', { name: '读取公开正文', exact: true }).click()
      await page.getByRole('region', { name: '正文片段阅读器', exact: true }).waitFor()
      await page.screenshot({ path: join(output, `${width}-after-channels.png`), fullPage: false })
    }
    await page.getByRole('checkbox', { name: '已保存正文', exact: true }).check()
    for (const dark of [false, true]) {
      await page.getByRole('checkbox', { name: '深色', exact: true }).setChecked(dark)
      if (!baseline) {
        const reader = page.getByRole('region', { name: '正文片段阅读器', exact: true })
        const previousPage = await reader.getByRole('link').getAttribute('href')
        await reader.getByRole('button', { name: '下一片段', exact: true }).click()
        assert.notEqual(await reader.getByRole('link').getAttribute('href'), previousPage)
        await reader.getByRole('searchbox', { name: '搜索正文片段', exact: true }).fill('Reflection')
        assert.match(await reader.getByRole('link', { name: '第 7 页', exact: true }).getAttribute('href'), /#page=7$/)
        await reader.getByRole('button', { name: '复制原文与引用', exact: true }).click()
        const copied = await page.evaluate(() => navigator.clipboard.readText())
        assert.match(copied, /page:7/)
        assert.match(copied, /SHA-256: a{64}/)
        await reader.getByRole('searchbox', { name: '搜索正文片段', exact: true }).fill('no-such-excerpt')
        await reader.getByText('没有匹配的正文片段', { exact: true }).waitFor()
        await reader.getByRole('button', { name: '清除片段搜索', exact: true }).click()
        assert.equal(await reader.locator('p[data-paper-excerpt]').count(), 1)
        while (await reader.getByRole('button', { name: '上一片段', exact: true }).isEnabled()) {
          await reader.getByRole('button', { name: '上一片段', exact: true }).click()
        }
        assert.match(await reader.getByRole('link').getAttribute('href'), /#page=1$/)
        const geometry = await reader.evaluate(el => {
          const text = el.querySelector('[data-paper-excerpt]')
          const scroll = text.parentElement.parentElement
          const controls = [...el.querySelectorAll('button,[role="combobox"],input')].map(item => item.getBoundingClientRect())
          return { bounded: scroll.clientHeight <= Math.min(innerHeight * 0.6, 576) + 2, clippedControls: controls.filter(rect => rect.left < 0 || rect.right > innerWidth + 1).length }
        })
        assert.equal(geometry.bounded, true)
        assert.equal(geometry.clippedControls, 0)
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      await page.screenshot({ path: join(output, `${width}-${baseline ? 'before' : 'after'}-${dark ? 'dark' : 'light'}-reader.png`), fullPage: false })
    }
    if (!baseline) {
      await page.getByRole('checkbox', { name: '已保存正文', exact: true }).uncheck()
      await page.getByRole('button', { name: '删除渠道 RAG 论文', exact: true }).click()
      await page.getByRole('button', { name: '确认删除渠道', exact: true }).click()
      assert.equal(await page.getByRole('button', { name: '打开渠道 RAG 论文', exact: true }).count(), 0)
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(requests, [], 'The preview must not contact real APIs')
    console.log(JSON.stringify({ width, phase: baseline ? 'before' : 'after', pageErrors: errors.length, realApiRequests: requests.length, overflow: false }))
    await context.close()
  }
} finally { await browser.close() }
