import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
const require = createRequire(import.meta.url)
const { chromium } = require(`${process.env.APPDATA}/npm/node_modules/@playwright/cli/node_modules/playwright`)
const output = fileURLToPath(new URL('../previews/channel-delivery/', import.meta.url))
await mkdir(output, { recursive: true })
const browser = await chromium.launch({ channel: 'msedge', headless: true })
try {
  for (const platform of ['wechat', 'feishu']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto('http://127.0.0.1:5237/channel-hub-preview.html?send-delay=2000', { waitUntil: 'networkidle' })
    await page.getByTestId(`channel-item-${platform}`).click()
    await page.getByTestId('channel-mode-trigger').click()
    await page.getByTestId('channel-mode-direct').click()
    const text = `${platform} 即时显示验证`
    await page.locator('textarea').fill(text)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const timeline = page.getByTestId('channel-ledger-timeline')
    await timeline.getByText(text, { exact: true }).waitFor({ timeout: 1000 })
    await timeline.getByText('排队中', { exact: true }).waitFor()
    await page.screenshot({ path: `${output}/${platform}-pending.png` })
    await page.waitForFunction(() => document.querySelector('textarea')?.value === '')
    assert.equal(await timeline.getByText(text, { exact: true }).count(), 1)
    await page.screenshot({ path: `${output}/${platform}-accepted.png` })
    assert.deepEqual(errors, [])
    console.log(`${platform}: message visible before response; accepted once after response; no page errors`)
    await page.close()
  }
} finally { await browser.close() }
