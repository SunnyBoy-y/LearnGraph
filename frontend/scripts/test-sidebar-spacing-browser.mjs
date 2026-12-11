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
const output = join(process.cwd(), '..', 'artifacts', 'sidebar-spacing')
await mkdir(output, { recursive: true })
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto('http://127.0.0.1:5182/scripts/fixtures/sidebar-spacing.html?before')
    const rows = page.locator('.sidebar-project__session')
    await rows.first().waitFor()
    const metrics = () => rows.first().evaluate(element => ({ height: element.getBoundingClientRect().height, font: getComputedStyle(element).fontSize, left: getComputedStyle(element).paddingLeft }))
    const before = await metrics()
    await page.screenshot({ path: join(output, `before-${width}.png`) })
    await page.getByRole('checkbox', { name: '修改前', exact: true }).uncheck()
    const after = await metrics()
    if (width > 1024) {
      assert.equal(after.font, '14px')
      assert.equal(after.height, 37)
      assert.equal(after.left, '4px')
      assert.ok(after.height > before.height)
    } else assert.deepEqual(after, before)
    await rows.nth(1).locator('.sidebar-project__session-title').click()
    assert.equal(await rows.nth(1).evaluate(element => element.classList.contains('is-active')), true)
    await page.screenshot({ path: join(output, `after-${width}.png`) })
    await page.getByRole('checkbox', { name: '深色', exact: true }).check()
    await page.screenshot({ path: join(output, `dark-${width}.png`) })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ width, before, after, errors }))
    await page.close()
  }
} finally { await browser.close() }
