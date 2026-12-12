import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const { chromium } = createRequire(import.meta.url)('playwright')
const output = resolve('../artifacts/mobile-compact-ui')
await mkdir(output, { recursive: true })
const browser = await chromium.launch({ headless: true, channel: 'msedge' })
const errors = []
const checked = []
try {
  for (const width of [320, 394, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce' })
    page.on('pageerror', error => errors.push(error.message))
    await page.goto('http://127.0.0.1:18016/scripts/fixtures/mobile-compact-ui.html', { waitUntil: 'domcontentloaded', timeout: 60000 })
    const openModels = async () => {
      if (!await page.getByRole('radio', { name: '极速', exact: true }).isVisible()) {
        await page.locator('.model-anchor > button').click()
      }
      await page.getByRole('radio', { name: '极速', exact: true }).waitFor()
    }
    await openModels()
    assert.equal(await page.getByRole('radio', { name: '极速', exact: true }).isDisabled(), true)
    assert.equal(await page.locator('[data-slot="response-mode-selector"] p').count(), 0)
    await page.screenshot({ path: resolve(output, `models-after-${width}.png`) })
    await page.getByLabel('对照', { exact: true }).selectOption('before')
    await openModels()
    await page.locator('[data-preview-old]').first().waitFor()
    await page.screenshot({ path: resolve(output, `models-before-reconstruction-${width}.png`) })
    await page.getByLabel('对照', { exact: true }).selectOption('after')
    await page.getByLabel('模型要求思考', { exact: false }).uncheck()
    await openModels()
    await page.getByRole('radio', { name: '极速', exact: true }).click()
    const sandbox = page.locator('[data-capability="sandbox"]')
    assert.equal(await sandbox.getAttribute('data-supported'), 'false')
    assert.equal(await sandbox.locator('svg').count(), 2)
    const menu = await page.locator('[data-slot="dropdown-menu-content"]').first().boundingBox()
    assert.ok(menu && menu.x >= -1 && menu.x + menu.width <= width + 1)
    await page.screenshot({ path: resolve(output, `models-fast-${width}.png`) })
    await page.getByRole('tab', { name: '语音输入' }).click()
    await page.getByRole('status').filter({ hasText: '处理中' }).waitFor()
    assert.equal(await page.getByText(/正在润色语音转写|存入热词表|麦克风降噪/).count(), 0)
    await page.screenshot({ path: resolve(output, `voice-after-${width}.png`) })
    await page.getByLabel('对照', { exact: true }).selectOption('before')
    await page.screenshot({ path: resolve(output, `voice-before-reconstruction-${width}.png`) })
    await page.getByLabel('对照', { exact: true }).selectOption('after')
    await page.getByRole('button', { name: '跳过处理并保留原始转写' }).click()
    await page.getByRole('button', { name: '语音输入选项' }).click()
    await page.getByRole('menuitem', { name: '保存热词' }).click()
    assert.equal(await page.getByRole('status').filter({ hasText: '已触发保存操作' }).count(), 1)
    await page.getByLabel('语音状态', { exact: true }).selectOption('call')
    assert.equal(await page.getByText('正在准备本地语音模型，首次可能需要下载…').count(), 0)
    await page.getByRole('button', { name: '语音详情' }).click()
    await page.getByText('正在准备本地语音模型，首次可能需要下载…').waitFor()
    await page.keyboard.press('Escape')
    await page.getByLabel('语音状态', { exact: true }).selectOption('error')
    await page.getByRole('button', { name: '重试连接' }).waitFor()
    assert.equal(await page.getByText('麦克风权限被拒绝').isVisible(), true)
    await page.getByLabel('深色', { exact: true }).check()
    await page.screenshot({ path: resolve(output, `voice-error-dark-${width}.png`) })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    checked.push({ width, disabledFast: true, sandboxCrossedOut: true, vocabularyMenu: true, voiceDetails: true, errorVisible: true, horizontalOverflow: false })
    await page.close()
  }
  assert.deepEqual(errors, [])
  await writeFile(resolve(output, 'validation.json'), JSON.stringify({ scope: 'Actual web components; before text is reconstructed; not Android microphone or APK acceptance', errors, checked }, null, 2))
  console.log(JSON.stringify({ passed: true, widths: checked.map(item => item.width), pageErrors: errors }))
} finally {
  await browser.close()
}
