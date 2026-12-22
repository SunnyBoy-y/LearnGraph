import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { chromium } = (() => { try { return require('playwright') } catch { return createRequire(path.join(process.env.APPDATA, 'npm/node_modules/'))('@playwright/cli/node_modules/playwright') } })()
const frontend = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const out = path.resolve(process.argv[2] || path.join(frontend, '../artifacts/issue31'))
mkdirSync(out, { recursive: true })
const port = Number(process.env.COMPOSER_REFRESH_QA_PORT || 48381)
const origin = process.env.COMPOSER_REFRESH_QA_ORIGIN || 'http://127.0.0.1:' + port
const server = process.env.COMPOSER_REFRESH_QA_ORIGIN ? undefined : spawn(process.execPath, [path.join(frontend, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: frontend, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
let log = ''
server?.stdout.on('data', chunk => { log += chunk }); server?.stderr.on('data', chunk => { log += chunk })
let browser
const results = []
try {
  const until = Date.now() + 60000
  while (server && !log.includes('Local:') && server.exitCode === null && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 200))
  assert.ok(!server || log.includes('Local:'), 'Vite startup failed: ' + log)
  browser = await chromium.launch(process.env.LEARNGRAPH_CHROMIUM ? { executablePath: process.env.LEARNGRAPH_CHROMIUM } : { channel: 'msedge' })
  for (const [name, width, existing, nextDraft] of [
    ['desktop-new', 1440, false, ''],
    ['desktop-existing-next-draft', 1440, true, '下一条尚未发送的问题'],
    ['mobile-new', 390, false, ''],
    ['mobile-existing', 390, true, ''],
  ]) {
    console.log('Verifying ' + name)
    const context = await browser.newContext({ viewport: { width, height: 900 }, locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(60000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    await page.goto(origin + '/scripts/fixtures/composer-refresh.html' + (existing ? '?existing' : ''), { waitUntil: 'domcontentloaded', timeout: 60000 })
    const input = page.locator('textarea[name="message"]')
    await input.waitFor({ state: 'visible', timeout: 60000 })
    await page.waitForFunction(() => !document.querySelector('textarea[name="message"]').disabled)
    await input.fill('问题 31：发送后刷新页面')
    await input.press('Enter')
    const owner = 'issue31-preview:' + (existing ? 'existing' : 'created')
    await page.waitForFunction(owner => JSON.parse(localStorage.getItem('lg:composer-state:v2:' + owner) || 'null')?.fields.text === '' && localStorage.getItem('lg:qa:issue31:sends') === '1', owner)
    assert.equal(await input.inputValue(), '')
    if (nextDraft) await input.fill(nextDraft)
    // Leave a stale binary-store snapshot, then destroy the entire JS context.
    await page.evaluate(async owner => {
      const current = JSON.parse(localStorage.getItem('lg:composer-state:v2:' + owner))
      const db = await new Promise((resolve, reject) => { const r = indexedDB.open('learngraph-composer', 1); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
      await new Promise((resolve, reject) => { const tx = db.transaction('drafts', 'readwrite'); tx.objectStore('drafts').put({ updatedAt: current.updatedAt, fields: { ...current.fields, text: '问题 31：发送后刷新页面' } }, owner); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error) })
      db.close()
    }, owner)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await input.waitFor({ state: 'visible' })
    await page.waitForFunction(async () => { const request = indexedDB.open('learngraph-composer', 1); await new Promise(resolve => { request.onsuccess = () => { const tx = request.result.transaction('drafts', 'readonly'); tx.objectStore('drafts').get('verification-barrier'); tx.oncomplete = () => { request.result.close(); resolve() } } }); return true })
    await page.waitForTimeout(350)
    try {
      await page.getByText('正在生成回答，刷新页面验证草稿。', { exact: true }).waitFor()
    } catch (error) {
      await page.screenshot({ path: path.join(out, name + '-failure.png'), fullPage: true })
      writeFileSync(path.join(out, name + '-failure.txt'), await page.locator('body').innerText())
      throw error
    }
    assert.equal(await input.inputValue(), nextDraft, name + ': sent text returned after a real page reload')
    assert.equal(await page.evaluate(() => localStorage.getItem('lg:qa:issue31:sends')), '1', 'Reload must not resend')
    assert.deepEqual(errors, [], name + ': browser errors')
    assert.equal(await page.getByText(/连接中断|正在重连|replay.forEach/).count(), 0, name + ': replay must remain healthy')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ': horizontal overflow')
    await page.screenshot({ path: path.join(out, name + '.png'), fullPage: true })
    results.push({ name, width, draftAfterReload: nextDraft, sends: 1, errors })
    await context.close()
  }
  writeFileSync(path.join(out, 'results.json'), JSON.stringify({ scope: 'Real chat canvas/storage; synthetic API and model stream; stale IndexedDB injected before real reload', results }, null, 2))
  console.log(JSON.stringify(results, null, 2))
} finally {
  await browser?.close()
  server?.kill()
}
