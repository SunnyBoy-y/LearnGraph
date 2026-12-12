import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) } catch {
  ({ chromium } = require(join(process.env.APPDATA, 'npm/node_modules/@playwright/cli/node_modules/playwright')))
}
const before = process.argv.includes('--before')
const output = join(process.cwd(), '..', 'artifacts', 'memory-summary')
await mkdir(output, { recursive: true })
const browser = await chromium.launch({ channel: 'msedge', headless: true })
try {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }].filter(viewport => !process.env.MEMORY_SUMMARY_WIDTH || viewport.width === Number(process.env.MEMORY_SUMMARY_WIDTH))) {
    for (const dark of [false, true]) {
      const page = await browser.newPage({ viewport })
      page.setDefaultTimeout(60000)
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto(`${process.env.MEMORY_SUMMARY_URL || 'http://127.0.0.1:5192'}/scripts/fixtures/memory-summary.html${dark ? '?dark' : ''}`, { waitUntil: 'networkidle', timeout: 120000 })
      await page.getByText('你是一名软件工程专业的学习者，关注 AI 应用与 Agent 开发。你通过项目实践推进学习，重视清晰的产品体验，偏好把复杂问题转化为可执行的步骤。', { exact: true }).waitFor()
      await page.screenshot({ path: join(output, `${before ? 'before' : 'after'}-${viewport.width}-${dark ? 'dark' : 'light'}.png`), fullPage: true })
      if (!before) {
        assert.equal(await page.getByRole('heading', { name: '记忆摘要', exact: true }).count(), 1)
        assert.equal(await page.locator('article h3 svg').count(), 0)
        assert.equal(await page.getByRole('heading', { name: '本阶段复盘' }).count(), 0)
        await page.getByRole('heading', { name: '产品与表达偏好', exact: true }).waitFor()
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
        await page.getByRole('button', { name: '更多记忆操作' }).click()
        await page.getByRole('menuitem', { name: '刷新摘要' }).click()
        await page.waitForFunction(() => Number(document.documentElement.dataset.summaryRefreshes) > 0)
        const paragraph = page.locator('[data-memory-atom-ids="projects"]')
        await paragraph.evaluate(element => {
          const range = document.createRange()
          range.selectNodeContents(element)
          const selection = window.getSelection()
          selection.removeAllRanges()
          selection.addRange(range)
          element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
        })
        await page.getByRole('button', { name: '修改', exact: true }).click()
        const input = page.getByRole('textbox', { name: '告诉 AI 导师需要记住、修改或忘记什么' })
        await input.fill('请更新我的学习偏好')
        assert.equal(await page.getByRole('button', { name: '提交记忆' }).isEnabled(), true)
        await page.getByRole('button', { name: '选择记忆整理模型' }).click()
        await page.getByText('按记忆设置', { exact: true }).waitFor()
        await page.keyboard.press('Escape')
        assert.equal(await page.getByRole('button', { name: '开始语音输入' }).isEnabled(), true)
        await input.fill('请根据我最近的项目经历更新记忆。'.repeat(60))
        const overflow = await page.evaluate(() => ({
          width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
          elements: [...document.querySelectorAll('body *')].filter(element => element.getBoundingClientRect().right > innerWidth + 1).map(element => ({ tag: element.tagName, class: element.className, width: element.getBoundingClientRect().width })).slice(0, 15),
        }))
        assert.ok(overflow.scrollWidth <= overflow.width, JSON.stringify(overflow))
        await page.getByRole('tab', { name: /全部记忆/ }).click()
        await page.getByRole('tab', { name: /待确认/ }).click()
        await page.getByRole('tab', { name: '记忆摘要', exact: true }).click()
      }
      assert.deepEqual(errors, [])
      console.log(JSON.stringify({ before, viewport, dark, errors }))
      await page.close()
    }
  }
} finally { await browser.close() }
