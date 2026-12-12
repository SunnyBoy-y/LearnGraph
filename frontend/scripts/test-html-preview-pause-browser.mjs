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
const failures = []
try {
  const page = await browser.newPage({ viewport: { width: 1180, height: 1000 } })
  page.on('pageerror', error => failures.push(error.message))
  if (process.env.HTML_PAUSE_BASELINE === '1') {
    await page.route('**/src/lib/sandboxed-html-preview.ts*', async route => {
      const response = await route.fetch()
      await route.fulfill({ response, body: (await response.text()).replaceAll('holdSvgTimelines();', 'void 0;') })
    })
  }
  await page.goto(process.env.HTML_PAUSE_URL || 'http://127.0.0.1:5176/scripts/fixtures/html-pause.html')
  const frame = page.frameLocator('iframe')
  await frame.locator('#scene').waitFor()
  const runtime = page.frames().find(candidate => candidate !== page.mainFrame())
  assert.ok(runtime)
  await runtime.waitForFunction(() => document.querySelector('#moving').cx.animVal.value !== 40)
  const sample = () => runtime.evaluate(() => ({
    time: document.querySelector('#scene').getCurrentTime(),
    x: document.querySelector('#moving').cx.animVal.value,
    rotation: document.querySelector('#wheel').transform.animVal.getItem(0).matrix.a,
    css: getComputedStyle(document.querySelector('.css')).transform,
    raf: document.querySelector('#raf').textContent,
    timer: document.querySelector('#timer').textContent,
  }))
  const first = await sample()
  await page.waitForTimeout(180)
  const running = await sample()
  assert.notEqual(running.raf, first.raf)
  assert.notEqual(running.x, first.x, 'SVG animate must be moving before pause')
  assert.notEqual(running.rotation, first.rotation, 'SVG animateTransform must be moving before pause')
  await page.getByRole('button', { name: '暂停播放 HTML pause regression', exact: true }).click()
  await frame.locator('html[data-lg-paused="true"]').waitFor()
  await page.waitForTimeout(100)
  const frozen = await sample()
  await page.waitForTimeout(500)
  assert.deepEqual(await sample(), frozen, 'SVG, CSS, rAF and timers must all stop')
  // An SVG inserted by asynchronous content while paused must also stop.
  await runtime.evaluate(() => {
    const svg = document.querySelector('#scene').cloneNode(true)
    svg.id = 'late-svg'
    document.body.append(svg)
  })
  await page.waitForTimeout(100)
  assert.equal(await runtime.evaluate(() => document.querySelector('#late-svg').animationsPaused()), true)
  await page.getByRole('button', { name: '继续播放 HTML pause regression', exact: true }).click()
  await frame.locator('html[data-lg-paused="false"]').waitFor()
  await page.waitForTimeout(180)
  const resumed = await sample()
  assert.ok(resumed.time > frozen.time, 'SVG timeline must resume')
  assert.notEqual(resumed.raf, frozen.raf)
  assert.notEqual(resumed.timer, frozen.timer)
  assert.notEqual(resumed.css, frozen.css)
  assert.equal(await runtime.evaluate(() => document.querySelector('#author-paused').animationsPaused()), true, 'preserve author-paused SVG')
  assert.equal(await runtime.evaluate(() => document.querySelector('#late-svg').animationsPaused()), false)
  for (let i = 0; i < 3; i++) {
    await page.getByRole('button', { name: '暂停播放 HTML pause regression', exact: true }).click()
    await frame.locator('html[data-lg-paused="true"]').waitFor()
    await page.waitForTimeout(50)
    const before = await sample()
    await page.waitForTimeout(100)
    assert.deepEqual(await sample(), before)
    await page.getByRole('button', { name: '继续播放 HTML pause regression', exact: true }).click()
  }
  await runtime.evaluate(() => document.querySelector('#late-svg').remove())
  await mkdir('../artifacts/html-pause', { recursive: true })
  await page.screenshot({ path: '../artifacts/html-pause/desktop.png', fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.screenshot({ path: '../artifacts/html-pause/mobile.png', fullPage: true })
  assert.deepEqual(failures, [])
  console.log('PASS HTML preview: SVG animate/animateTransform, CSS, rAF, timers, late SVG, author state, repeated toggles, mobile fit')
} finally {
  await browser.close()
}
