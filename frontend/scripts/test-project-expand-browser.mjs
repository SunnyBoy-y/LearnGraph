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
const output = join(process.cwd(), '..', 'artifacts', 'project-expand')
await mkdir(output, { recursive: true })
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(`${process.env.PROJECT_EXPAND_URL || 'http://127.0.0.1:5181'}/scripts/fixtures/project-expand.html`)
    const title = page.getByRole('button', { name: '选择项目 计算机操作系统', exact: true })
    await title.waitFor()
    await page.getByRole('checkbox', { name: /修改前/ }).check()
    await title.click()
    assert.equal(await title.getAttribute('aria-expanded'), 'false')
    await page.screenshot({ path: join(output, `before-${width}.png`) })
    await page.getByRole('checkbox', { name: /修改前/ }).uncheck()
    // Capture animations in the same frame as the click, before they finish.
    const animations = await title.evaluate(element => {
      element.click()
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(
        document.getAnimations().filter(animation => animation.effect?.target?.matches('.sidebar-virtual-row')).length,
      ))))
    })
    assert.ok(animations > 0, 'project expansion must start row animations')
    assert.equal(await title.getAttribute('aria-expanded'), 'true')
    await page.getByText('课程学习计划', { exact: true }).waitFor()
    await page.waitForTimeout(250)
    await page.screenshot({ path: join(output, `after-${width}.png`) })
    await title.click()
    assert.equal(await page.getByText('课程学习计划', { exact: true }).count(), 0)
    await title.focus()
    await page.keyboard.press('Enter')
    assert.equal(await title.getAttribute('aria-expanded'), 'true')
    await page.getByRole('button', { name: '折叠文件夹 计算机操作系统', exact: true }).click()
    assert.equal(await title.getAttribute('aria-expanded'), 'false')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.waitForTimeout(250)
    await title.click()
    assert.equal(await page.locator('.sidebar-virtual-row').evaluateAll(elements => elements.flatMap(element => element.getAnimations()).length), 0)
    await page.getByRole('checkbox', { name: '深色' }).check()
    await page.screenshot({ path: join(output, `dark-${width}.png`) })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ width, animations, errors, result: 'passed' }))
    await page.close()
  }
} finally { await browser.close() }
