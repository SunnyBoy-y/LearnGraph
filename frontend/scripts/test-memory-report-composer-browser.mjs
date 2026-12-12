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
    const measure = () => after.evaluate(el => {
      const input = el.querySelector('textarea')
      const group = input.closest('form').querySelector('[data-slot="input-group"]')
      const form = input.closest('form')
      const end = form.querySelector('.chat-composer__end').getBoundingClientRect()
      const rect = group.getBoundingClientRect()
      const panel = el.getBoundingClientRect()
      const field = input.getBoundingClientRect()
      const before = document.querySelector('.memory-input-preview__old').getBoundingClientRect()
      return { height: field.height, groupHeight: rect.height, beforeHeight: before.height, expanded: form.classList.contains('is-expanded'), inBounds: rect.left >= panel.left && rect.right <= panel.right + 1, overflow: document.documentElement.scrollWidth > innerWidth, overlap: !(field.bottom <= end.top + 1 || field.right <= end.left + 1), position: getComputedStyle(el.querySelector('.memory-report-composer-dock')).position }
    })
    for (const dark of [false, true]) {
      await page.getByRole('checkbox', { name: '深色', exact: true }).setChecked(dark)
      for (const narrow of [false, true]) {
        await page.getByRole('checkbox', { name: '窄栏', exact: true }).setChecked(narrow)
        await input.fill('')
        const collapsed = await measure()
        assert.equal(collapsed.position, 'relative', JSON.stringify(collapsed))
        assert.equal(collapsed.inBounds, true, JSON.stringify(collapsed))
        assert.equal(collapsed.overflow, false, JSON.stringify(collapsed))
        assert.equal(collapsed.overlap, false, JSON.stringify(collapsed))
        if (width === 1440) assert.ok(collapsed.groupHeight < collapsed.beforeHeight, JSON.stringify(collapsed))
        await page.screenshot({ path: join(output, `${width}-${dark ? 'dark' : 'light'}-${narrow ? 'narrow' : 'wide'}.png`), fullPage: true })
        await input.fill('请记住：我更喜欢先看具体示例，再了解背后的原理。\n'.repeat(8))
        await page.waitForFunction(() => document.querySelector('.memory-report-composer-dock form')?.classList.contains('is-expanded'))
        const expanded = await measure()
        assert.ok(expanded.height > collapsed.height, JSON.stringify({ collapsed, expanded }))
        assert.equal(expanded.overflow, false)
        assert.equal(expanded.overlap, false)
        await page.screenshot({ path: join(output, `${width}-${dark ? 'dark' : 'light'}-${narrow ? 'narrow' : 'wide'}-multiline.png`), fullPage: true })
        console.log(JSON.stringify({ width, dark, narrow, collapsed, expanded }))
      }
    }
    await input.fill('')
    await page.getByRole('checkbox', { name: '深色', exact: true }).uncheck()
    await page.getByRole('checkbox', { name: '窄栏', exact: true }).uncheck()
    await after.getByRole('button', { name: '选择记忆整理模型' }).click()
    await page.getByRole('textbox', { name: '搜索记忆模型' }).fill('demo-model-b')
    await page.getByRole('menuitemradio', { name: /demo-model-b/ }).click()
    assert.match(await after.getByRole('button', { name: '选择记忆整理模型' }).innerText(), /demo-model-b/)
    await page.getByRole('checkbox', { name: '选文纠正', exact: true }).check()
    await after.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(await page.getByRole('checkbox', { name: '选文纠正', exact: true }).isChecked(), false)
    await page.getByRole('checkbox', { name: '整理中', exact: true }).check()
    assert.equal(await input.isDisabled(), true)
    assert.equal(await after.getByRole('button', { name: '正在整理记忆' }).isDisabled(), true)
    assert.equal(await after.getByRole('button', { name: '停止生成' }).count(), 0)
    await page.getByRole('checkbox', { name: '整理中', exact: true }).uncheck()
    await input.fill('请记住我喜欢结合示例学习')
    await input.press('Enter')
    await page.getByRole('status', { name: '预览提交结果' }).waitFor()
    assert.equal(await input.inputValue(), '')
    assert.deepEqual(errors, [])
    await page.close()
  }
} finally { await browser.close() }
