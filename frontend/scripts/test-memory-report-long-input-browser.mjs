import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) } catch {
  ({ chromium } = require(join(process.env.APPDATA, 'npm/node_modules/@playwright/cli/node_modules/playwright')))
}
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const output = join(process.cwd(), '..', 'artifacts', 'memory-report-composer')
await mkdir(output, { recursive: true })
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(`${process.env.MEMORY_COMPOSER_ORIGIN || 'http://127.0.0.1:5211'}/scripts/fixtures/memory-report-composer.html`, { waitUntil: 'networkidle', timeout: 90000 })
    assert.match(await page.title(), /LearnGraph 学习报告输入框/)
    const after = page.getByRole('region', { name: '修改后', exact: true })
    const input = after.getByRole('textbox', { name: '告诉 AI 导师需要记住、修改或忘记什么' })
    await input.waitFor()
    assert.equal(await input.getAttribute('maxlength'), null)
    for (const length of [5000, 50_000]) {
      const text = '学'.repeat(length - 10) + '长文本末尾完整性标记'
      assert.equal(text.length, length)
      await input.fill('')
      await input.focus()
      await page.keyboard.insertText(text)
      assert.equal(await input.inputValue(), text)
      assert.equal(await after.getByRole('button', { name: '提交记忆' }).isEnabled(), true)
      if (length === 5000) await page.screenshot({ path: join(output, `${width}-long-input.png`), fullPage: true })
      await input.press('Enter')
      const submitted = page.getByRole('status', { name: '预览提交结果' })
      await submitted.waitFor()
      assert.equal(await submitted.textContent(), `已模拟提交：${text}`)
      assert.equal(await input.inputValue(), '')
      console.log(JSON.stringify({ width, submittedCharacters: text.length, truncated: false }))
    }
    assert.deepEqual(errors, [])
    await page.close()
  }
} finally { await browser.close() }
