import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) } catch {
  ({ chromium } = require(join(process.env.APPDATA, 'npm/node_modules/@playwright/cli/node_modules/playwright')))
}
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const output = join(process.cwd(), '..', 'artifacts', 'interface-language')
await mkdir(output, { recursive: true })
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } })
    const errors = []
    page.setDefaultTimeout(60000)
    page.on('pageerror', error => { errors.push(error.message); console.error(error.message) })
    page.on('requestfailed', request => console.error('Request failed:', request.url(), request.failure()?.errorText))
    await page.goto(`${process.env.INTERFACE_PREVIEW_URL || 'http://127.0.0.1:5204'}/scripts/fixtures/interface-language.html`, { waitUntil: 'domcontentloaded', timeout: 120000 })
    await page.getByText('Try asking', { exact: true }).waitFor().catch(async error => {
      await page.screenshot({ path: join(output, 'diagnostic.png'), fullPage: true })
      console.error((await page.locator('body').innerText()).slice(0, 3000))
      throw error
    })
    await page.getByRole('radio', { name: 'Fast', exact: true }).click()
    await page.getByRole('radio', { name: 'Agent', exact: true }).click()
    await page.getByRole('button', { name: 'Expand task details' }).click()
    await page.getByRole('dialog').waitFor()
    await page.getByText('Latest progress', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    assert.equal(await page.getByTestId('retries').textContent(), 'Retries: 1')
    for (const surface of await page.locator('[data-ui-surface]').all()) {
      assert.doesNotMatch(await surface.innerText(), /\p{Script=Han}/u)
      const labels = await surface.locator('[title], [aria-label], [placeholder]').evaluateAll(elements => elements.flatMap(element => ['title', 'aria-label', 'placeholder'].map(key => element.getAttribute(key) || '')).join('\n'))
      assert.doesNotMatch(labels, /\p{Script=Han}/u)
    }
    await page.getByText('这是已有的 AI 中文正文，不应被界面翻译覆盖。', { exact: true }).waitFor()
    await page.screenshot({ path: join(output, `english-${width}.png`), fullPage: true })
    await page.getByLabel('Interface language').selectOption('zh-CN')
    await page.getByText('试着问问', { exact: true }).waitFor()
    await page.getByRole('button', { name: '换一组推荐问题' }).waitFor()
    await page.screenshot({ path: join(output, `chinese-${width}.png`), fullPage: true })
    await page.getByLabel('Interface language').selectOption('en-US')
    await page.getByText('Try asking', { exact: true }).waitFor()
    await page.getByLabel('Dark theme').check()
    await page.screenshot({ path: join(output, `english-dark-${width}.png`), fullPage: true })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ width, EnglishUiWithoutChinese: true, preservedAiText: true, reactiveLocale: true, dark: true, errors }))
    await page.close()
  }
} finally { await browser.close() }
