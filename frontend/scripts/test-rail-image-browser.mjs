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
const output = join(process.cwd(), '..', 'artifacts', 'rail-image')
await mkdir(output, { recursive: true })
try {
  for (const viewport of [{ width: 1500, height: 1000 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(`${process.env.RAIL_IMAGE_URL || 'http://127.0.0.1:5176'}/scripts/fixtures/rail-image.html?before`)
    const image = page.locator('.inline-image-viewer__image')
    await image.waitFor()
    await page.waitForFunction(() => document.querySelector('.inline-image-viewer__image')?.naturalWidth > 0)
    const metrics = () => page.evaluate(() => {
      const rect = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom } }
      return { body: rect('.right-rail-files__preview-body'), surface: rect('.inline-image-viewer__surface'), image: rect('.inline-image-viewer__image'), toolbar: rect('.inline-image-viewer__toolbar'), overflow: document.documentElement.scrollWidth > innerWidth }
    })
    const before = await metrics()
    await page.screenshot({ path: join(output, `before-${viewport.width}.png`) })
    await page.getByRole('checkbox', { name: /修复前/ }).uncheck()
    await page.waitForFunction(() => {
      const surface = document.querySelector('.inline-image-viewer__surface').getBoundingClientRect()
      const body = document.querySelector('.right-rail-files__preview-body').getBoundingClientRect()
      return Math.abs(surface.height - body.height) < 2
    })
    const after = await metrics()
    assert.ok(after.surface.height > before.surface.height + 100, 'viewer must fill remaining rail height')
    assert.ok(after.image.y >= after.surface.y && after.image.bottom <= after.surface.bottom, 'fit must show complete image')
    assert.ok(Math.abs(after.image.y + after.image.height / 2 - (after.surface.y + after.surface.height / 2)) < 2, 'image must be vertically centered')
    assert.ok(after.toolbar.bottom <= after.surface.bottom && after.toolbar.bottom > after.surface.bottom - 30)
    assert.equal(after.overflow, false)
    await page.screenshot({ path: join(output, `after-${viewport.width}.png`) })
    await page.getByRole('button', { name: '放大图片', exact: true }).click()
    assert.notEqual(await page.locator('.inline-image-viewer__percent').innerText(), '100%')
    await page.getByRole('button', { name: '重置缩放', exact: true }).click()
    assert.equal(await page.locator('.inline-image-viewer__percent').innerText(), '100%')
    await page.getByRole('checkbox', { name: '深色' }).check()
    await page.screenshot({ path: join(output, `dark-${viewport.width}.png`) })
    await page.getByRole('button', { name: '全屏查看', exact: true }).click()
    await page.getByRole('dialog').waitFor()
    await page.keyboard.press('Escape')
    // A tall source must use the lower rail too, without cropping its bottom.
    await page.evaluate(() => {
      const image = document.querySelector('.inline-image-viewer__image')
      image.src = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="1000"><rect width="600" height="1000" fill="#e3e8e4"/><rect x="20" y="20" width="560" height="960" fill="none" stroke="#354d43" stroke-width="8"/><text x="300" y="490" text-anchor="middle" font-size="48">Portrait</text><text x="300" y="560" text-anchor="middle" font-size="40">600 x 1000</text></svg>')}`
    })
    await page.waitForFunction(() => document.querySelector('.inline-image-viewer__image').naturalHeight === 1000)
    await page.waitForFunction(() => {
      const image = document.querySelector('.inline-image-viewer__image')
      return Math.abs(parseFloat(image.style.width) / parseFloat(image.style.height) - 0.6) < 0.01
    })
    const portrait = await metrics()
    assert.ok(portrait.image.height > portrait.surface.height * 0.8)
    assert.ok(portrait.image.y >= portrait.surface.y && portrait.image.bottom <= portrait.surface.bottom)
    await page.screenshot({ path: join(output, `portrait-${viewport.width}.png`) })
    await page.setViewportSize({ width: viewport.width, height: viewport.height - 180 })
    await page.waitForFunction(() => {
      const image = document.querySelector('.inline-image-viewer__image').getBoundingClientRect()
      const surface = document.querySelector('.inline-image-viewer__surface').getBoundingClientRect()
      return image.y >= surface.y && image.bottom <= surface.bottom && Math.abs(image.y + image.height / 2 - surface.y - surface.height / 2) < 2
    })
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ viewport, before, after, portrait, errors }))
    await page.close()
  }
} finally { await browser.close() }
