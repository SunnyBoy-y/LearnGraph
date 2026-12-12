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
const output = join(process.cwd(), '..', 'artifacts', 'sidebar-pagination')
await mkdir(output, { recursive: true })
const url = `${process.env.SIDEBAR_PREVIEW_URL || 'http://127.0.0.1:5182'}/scripts/fixtures/sidebar-pagination.html`
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(`${url}?before`)
    await page.getByRole('button', { name: '选择项目 计算机操作系统', exact: true }).waitFor()
    await page.screenshot({ path: join(output, `before-${width}.png`) })
    await page.getByRole('checkbox', { name: /修改前/ }).uncheck()
    await page.getByRole('button', { name: '展开更多最近会话' }).waitFor({ timeout: 10000 }).catch(async error => {
      await page.screenshot({ path: join(output, `failure-${width}.png`) })
      console.log(await page.evaluate(() => ({ requests: window.sidebarPreview.requests, text: document.body.innerText, root: [...document.querySelectorAll('.sidebar-nav__scroll')].map(element => ({ height: element.clientHeight, scrollHeight: element.scrollHeight, scrollTop: element.scrollTop })), rows: [...document.querySelectorAll('[data-virtual-key]')].map(element => ({ key: element.dataset.virtualKey, top: element.getBoundingClientRect().top })) })))
      console.log({ errors })
      throw error
    })
    assert.equal(await page.locator('.sidebar-project__header').count(), 5)
    assert.equal(await page.locator('.sidebar-project__session--ungrouped').count(), 5)
    const requests = () => page.evaluate(() => window.sidebarPreview.requests)
    assert.deepEqual((await requests()).map(({ path, offset, limit }) => ({ path, offset, limit })), [
      { path: '/projects', offset: 0, limit: 5 }, { path: '/sessions/page', offset: 0, limit: 5 },
    ])
    await page.screenshot({ path: join(output, `after-${width}.png`) })
    await page.locator('.sidebar-nav__scroll').evaluate(element => { element.scrollTop = element.scrollHeight })
    await page.waitForTimeout(400)
    assert.equal((await requests()).length, 2, 'scroll must not fetch another page')
    await page.getByRole('button', { name: '展开更多项目' }).click()
    await page.getByRole('button', { name: '展开更多项目' }).waitFor({ state: 'visible' })
    await page.waitForFunction(() => window.sidebarPreview.requests.length === 3 && document.querySelectorAll('.sidebar-project__header').length === 10)
    await page.getByRole('button', { name: '展开更多项目' }).click()
    await page.waitForFunction(() => window.sidebarPreview.requests.length === 4)
    await page.getByRole('button', { name: '展开更多项目' }).waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: '展开更多最近会话' }).click()
    await page.waitForFunction(() => window.sidebarPreview.requests.length === 5)
    await page.getByRole('button', { name: '展开更多最近会话' }).waitFor()
    await page.getByRole('button', { name: '展开更多最近会话' }).click()
    await page.getByRole('button', { name: '展开更多最近会话' }).waitFor({ state: 'hidden' })
    assert.deepEqual((await requests()).map(item => [item.path, item.offset, item.limit]), [
      ['/projects', 0, 5], ['/sessions/page', 0, 5], ['/projects', 5, 5], ['/projects', 10, 5], ['/sessions/page', 5, 5], ['/sessions/page', 10, 5],
    ])
    await page.getByRole('checkbox', { name: '深色' }).check()
    await page.screenshot({ path: join(output, `expanded-dark-${width}.png`) })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ width, requests: await requests(), errors }))
    await page.close()
  }
  const retryPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  await retryPage.goto(url)
  await retryPage.getByRole('button', { name: '展开更多最近会话' }).waitFor()
  await retryPage.evaluate(() => { window.sidebarPreview.failProject = true })
  await retryPage.getByRole('button', { name: '展开更多项目' }).click()
  await retryPage.getByRole('button', { name: '项目加载失败，点击重试' }).waitFor()
  assert.equal(await retryPage.locator('.sidebar-project__header').count(), 5)
  await retryPage.getByRole('button', { name: '项目加载失败，点击重试' }).click()
  await retryPage.getByRole('button', { name: '展开更多项目' }).waitFor()
  await retryPage.evaluate(() => { window.sidebarPreview.failRecent = true })
  await retryPage.getByRole('button', { name: '展开更多最近会话' }).click()
  await retryPage.getByRole('button', { name: '加载失败，点击重试' }).waitFor()
  assert.equal(await retryPage.locator('.sidebar-project__session--ungrouped').count(), 5)
  await retryPage.getByRole('button', { name: '加载失败，点击重试' }).click()
  await retryPage.getByRole('button', { name: '展开更多最近会话' }).waitFor()
  const retries = await retryPage.evaluate(() => window.sidebarPreview.requests.filter(item => item.offset > 0))
  assert.deepEqual(retries.map(item => [item.path, item.offset]), [['/projects', 5], ['/projects', 5], ['/sessions/page', 5], ['/sessions/page', 5]])
  console.log(JSON.stringify({ retryOffsets: retries, retainedPreviousItems: true }))
  await retryPage.close()
} finally { await browser.close() }
