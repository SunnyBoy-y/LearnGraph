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
const output = join(process.cwd(), '..', 'artifacts', 'submit-lock')
await mkdir(output, { recursive: true })
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto('http://127.0.0.1:5182/scripts/fixtures/submit-lock.html')
    const input = page.getByRole('textbox', { name: '输入消息' })
    await input.fill('Test rapid Enter')
    await page.screenshot({ path: join(output, `ready-${width}.png`) })
    await input.press('Enter')
    for (let i = 0; i < 8; i++) await input.press('Enter')
    const button = page.locator('button[aria-busy="true"]')
    await button.waitFor()
    assert.equal(await button.isDisabled(), true)
    assert.equal(await page.getByTestId('count').textContent(), '请求数：1')
    await page.screenshot({ path: join(output, `pending-${width}.png`) })
    await page.waitForFunction(() => !!document.querySelector('button[aria-label="Stop"]:not([disabled])'))
    assert.equal(await page.locator('button[aria-label="Stop"] svg.lucide-square').count(), 1)
    await page.screenshot({ path: join(output, `stop-${width}.png`) })
    await page.getByRole('button', { name: 'Stop', exact: true }).click()
    await page.getByRole('button', { name: 'Submit', exact: true }).waitFor()
    await page.evaluate(() => document.documentElement.classList.add('dark'))
    await input.fill('Dark retry')
    await input.press('Enter')
    await page.locator('button[aria-busy="true"]').waitFor()
    await page.screenshot({ path: join(output, `dark-pending-${width}.png`) })
    assert.equal(await page.getByTestId('count').textContent(), '请求数：2')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ width, duplicateRequests: 0, spinnerDisabled: true, stopWorks: true, retryWorks: true, errors }))
    await page.close()
  }
} finally { await browser.close() }
