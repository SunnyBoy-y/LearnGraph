import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) } catch {
  ({ chromium } = require(join(process.env.APPDATA, 'npm/node_modules/@playwright/cli/node_modules/playwright')))
}
const output = join(process.cwd(), '..', 'artifacts', 'document-learning-height')
await mkdir(output, { recursive: true })
const base = process.env.LEARNGRAPH_READER_URL || 'http://127.0.0.1:5317'
const browser = await chromium.launch({ channel: 'msedge', headless: true })
try {
  for (const viewport of [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport })
    page.setDefaultTimeout(60000)
    const errors = []
    page.on('pageerror', error => { errors.push(error.message); console.error(error.message) })
    const url = `${base}/scripts/fixtures/document-learning-height.html`
    const open = async query => {
      await page.goto(`${url}?${query}`, { waitUntil: 'domcontentloaded' })
      await page.getByRole('heading', { name: /^Reader-layout\./ }).waitFor()
      if (viewport.width < 1024) await page.getByRole('tab', { name: '原文', exact: true }).click()
    }
    const geometry = () => page.evaluate(() => {
      const rect = selector => document.querySelector(selector)?.getBoundingClientRect().toJSON()
      return { page: rect('.document-learning-page'), main: rect('.document-learning-main'), ppt: rect('.document-ppt-surface'), pdf: rect('.document-pdf-surface--continuous'), chat: rect('.document-learning-chat-dock'), input: rect('.rail-chat-composer-dock'), width: innerWidth, height: innerHeight, overflowX: document.documentElement.scrollWidth > innerWidth }
    })
    if (viewport.width >= 1024) {
      await open('before')
      await page.locator('.pptx-preview-slide-wrapper').first().waitFor()
      const before = await geometry()
      assert.ok(before.height - before.ppt.bottom > 40, `negative control must reproduce the gap: ${JSON.stringify(before)}`)
      await page.screenshot({ path: join(output, `before-${viewport.width}.png`) })
      console.log(JSON.stringify({ viewport, before }))
    }
    for (const dark of [false, true]) {
      await open(dark ? 'dark' : '')
      await page.locator('.pptx-preview-slide-wrapper').first().waitFor()
      const after = await geometry()
      assert.ok(Math.abs(after.height - after.ppt.bottom) <= 1, JSON.stringify(after))
      assert.equal(after.overflowX, false)
      await page.screenshot({ path: join(output, `after-${viewport.width}-${dark ? 'dark' : 'light'}.png`) })
      const surface = page.locator('.document-ppt-surface')
      await surface.evaluate(element => { element.scrollTop = element.scrollHeight })
      assert.ok(await surface.evaluate(element => element.scrollTop > 0), 'later slides must remain reachable')
      if (viewport.width >= 1024) {
        assert.ok(Math.abs(after.chat.bottom - after.height) <= 1, 'chat must fill the available height')
        await page.getByRole('button', { name: '收起对话', exact: true }).click()
        assert.ok(Math.abs((await geometry()).ppt.bottom - viewport.height) <= 1)
      } else {
        await page.getByRole('tab', { name: '对话', exact: true }).click()
        const chat = await geometry()
        assert.ok(Math.abs(chat.chat.bottom - chat.height) <= 1, JSON.stringify(chat))
        await page.getByRole('textbox').first().fill('Keep this draft')
        await page.getByRole('tab', { name: '原文', exact: true }).click()
        await page.getByRole('tab', { name: '对话', exact: true }).click()
        assert.equal(await page.getByRole('textbox').first().inputValue(), 'Keep this draft')
      }
      console.log(JSON.stringify({ viewport, dark, after }))
    }
    await open('kind=pdf')
    await page.locator('.document-pdf-page canvas').first().waitFor()
    const pdf = await geometry()
    assert.ok(Math.abs(pdf.pdf.bottom - viewport.height) <= 1, JSON.stringify(pdf))
    assert.equal(pdf.overflowX, false)
    assert.deepEqual(errors, [])
    await page.close()
  }
} finally { await browser.close() }
