import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) } catch {
  ({ chromium } = require(join(process.env.APPDATA, 'npm/node_modules/@playwright/cli/node_modules/playwright')))
}
const output = join(process.cwd(), '..', 'artifacts', 'rail-composer-empty')
await mkdir(output, { recursive: true })
const browser = await chromium.launch({ channel: 'msedge', headless: true })
try {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport })
    page.setDefaultTimeout(60000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(`${process.env.RAIL_COMPOSER_URL || 'http://127.0.0.1:5192'}/scripts/fixtures/rail-composer-empty.html?before`, { waitUntil: 'domcontentloaded', timeout: 120000 })
    const input = page.getByRole('textbox', { name: 'Side conversation input' })
    await input.waitFor()
    const group = page.locator('.rail-chat-composer [data-slot="input-group"]')
    const appearance = () => group.evaluate(element => {
      const style = getComputedStyle(element)
      return { opacity: style.opacity, border: style.borderColor, width: style.borderWidth, background: style.backgroundColor }
    })
    for (const dark of [false, true]) {
      await page.getByRole('checkbox', { name: 'Dark', exact: true }).setChecked(dark)
      await page.waitForFunction(expected => document.documentElement.classList.contains('dark') === expected, dark)
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), dark ? 'dark' : 'light')
      await page.getByRole('checkbox', { name: 'Before', exact: true }).check()
      await page.screenshot({ path: join(output, `before-${viewport.width}-${dark ? 'dark' : 'light'}.png`) })
      assert.equal((await appearance()).opacity, '0.5')
      await page.getByRole('checkbox', { name: 'Before', exact: true }).uncheck()
      const empty = await appearance()
      assert.equal(empty.opacity, '1', 'empty draft must not dim the composer')
      assert.equal(empty.width, '1px')
      assert.equal(await input.isEnabled(), true)
      assert.equal(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled(), true)
      assert.equal(await page.getByRole('button', { name: 'Model', exact: true }).isEnabled(), true)
      await page.screenshot({ path: join(output, `after-${viewport.width}-${dark ? 'dark' : 'light'}.png`) })
      await input.fill('A side question')
      await page.getByRole('checkbox', { name: 'Before', exact: true }).focus()
      await page.waitForFunction(border => getComputedStyle(document.querySelector('.rail-chat-composer [data-slot="input-group"]')).borderColor === border, empty.border)
      assert.deepEqual(await appearance(), empty, 'empty and filled shells must match without textarea focus')
      assert.equal(await page.getByRole('button', { name: 'Send', exact: true }).isEnabled(), true)
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      assert.equal(await input.inputValue(), '')
      assert.equal((await appearance()).opacity, '1', 'clearing after submission must not dim the composer')
      await page.getByRole('checkbox', { name: 'Before', exact: true }).focus()
      await input.fill('   ')
      assert.equal(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled(), true)
      assert.equal((await appearance()).opacity, '1', 'whitespace-only drafts must retain the border')
      await input.fill('')
      await page.getByRole('checkbox', { name: 'Before', exact: true }).focus()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      console.log(JSON.stringify({ viewport, dark, empty, errors }))
    }
    assert.deepEqual(errors, [])
    await page.close()
  }
} finally { await browser.close() }
