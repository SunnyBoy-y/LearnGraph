import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) } catch {
  ({ chromium } = require(join(process.env.APPDATA, 'npm/node_modules/@playwright/cli/node_modules/playwright')))
}
const repo = fileURLToPath(new URL('../..', import.meta.url))
const output = join(repo, 'artifacts/desktop-identity')
const ui = process.env.DESKTOP_IDENTITY_UI || join(output, 'ui')
await readFile(join(ui, 'index.html'))
await mkdir(output, { recursive: true })
const profile = await mkdtemp(join(tmpdir(), 'LearnGraphIdentity-'))
const python = process.env.LEARNGRAPH_TEST_PYTHON || join(repo, 'backend/.venv/Scripts/python.exe')
const source = 'import sys;from pathlib import Path;sys.path.insert(0,sys.argv[1]);sys.path.insert(0,sys.argv[2]);from desktop_host import run;run(Path(sys.argv[3]),Path(sys.argv[4]),port=0,portable=True)'
const child = spawn(python, ['-u', '-c', source, join(repo, 'backend'), join(repo, 'desktop/host'), profile, ui], {
  cwd: repo, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
})
let log = ''
let browser
let launchTimer
try {
  const launchUrl = await new Promise((resolveLaunch, reject) => {
    launchTimer = setTimeout(() => reject(new Error(`Desktop host startup timed out: ${log.slice(-4000)}`)), 120000)
    child.on('error', reject)
    child.once('exit', code => reject(new Error(`Desktop host exited ${code}: ${log.slice(-4000)}`)))
    child.stderr.on('data', data => { log += data.toString() })
    let pending = ''
    child.stdout.on('data', data => {
      log += data.toString()
      pending += data.toString()
      const lines = pending.split(/\r?\n/)
      pending = lines.pop()
      for (const line of lines) {
        try {
          const value = JSON.parse(line)
          if (value.url) resolveLaunch(value.url)
        } catch { /* Startup libraries may write their own diagnostic lines. */ }
      }
    })
  })
  clearTimeout(launchTimer)
  browser = await chromium.launch({ channel: 'msedge', headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const origin = new URL(launchUrl).origin
  const ready = async () => {
    await page.locator('html[data-desktop-workspace=ready]').waitFor({ timeout: 90000 })
    assert.ok(!new URL(page.url()).pathname.startsWith('/auth/'), page.url())
  }
  await page.goto(launchUrl, { waitUntil: 'domcontentloaded' })
  await ready()
  assert.equal(await page.evaluate(() => window.__LEARNGRAPH_DESKTOP__), true)
  const me = await page.evaluate(async () => {
    const response = await fetch('/api/v1/auth/me')
    return { status: response.status, body: await response.json() }
  })
  assert.equal(me.status, 200)
  assert.equal(me.body.id, 'bootstrap-admin')
  assert.equal(me.body.must_change_password, false)
  const stale = await page.evaluate(async () => {
    for (const storage of [sessionStorage, localStorage]) storage.setItem('learngraph.access_token', 'expired-legacy-token')
    const response = await fetch('/api/v1/auth/me', { headers: { Authorization: 'Bearer expired-legacy-token' } })
    return { status: response.status, body: await response.json() }
  })
  assert.equal(stale.status, 200)
  assert.equal(stale.body.id, 'bootstrap-admin')
  await page.evaluate(() => { sessionStorage.clear(); localStorage.clear() })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await ready()
  assert.equal(await page.evaluate(() => sessionStorage.getItem('learngraph.user_id')), 'bootstrap-admin')
  await page.goto(`${origin}/auth/login`, { waitUntil: 'domcontentloaded' })
  await ready()
  assert.equal(await page.locator('input[type=password]').count(), 0)
  await page.goto(`${origin}/w/admin-workspace/settings/account`, { waitUntil: 'domcontentloaded' })
  await ready()
  assert.ok(!new URL(page.url()).pathname.endsWith('/settings/account'), page.url())
  await page.goto(`${origin}/w/admin-workspace/chat/new`, { waitUntil: 'domcontentloaded' })
  await ready()
  let failHeartbeat = true
  await page.route('**/api/v1/auth/me', async route => {
    if (failHeartbeat) {
      failHeartbeat = false
      await route.fulfill({ status: 401, json: { error: { code: 'session_invalid', message: 'expired legacy session' } } })
    } else await route.continue()
  })
  const rejected = page.waitForResponse(response => response.url().endsWith('/api/v1/auth/me') && response.status() === 401)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await rejected
  await page.waitForTimeout(300)
  await ready()
  assert.ok(await page.evaluate(() => Boolean(sessionStorage.getItem('learngraph.access_token'))))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.screenshot({ path: join(output, 'workspace.png') })
  const denied = await page.evaluate(async () => {
    const result = {}
    for (const [method, path] of [['POST', '/auth/logout'], ['POST', '/auth/login'], ['DELETE', '/auth/sessions/legacy'], ['GET', '/users']]) {
      result[path] = (await fetch('/api/v1' + path, { method })).status
    }
    return result
  })
  assert.ok(Object.values(denied).every(status => status === 404), JSON.stringify(denied))
  const outside = await fetch(`${origin}/api/v1/auth/me`)
  assert.equal(outside.status, 403)
  assert.deepEqual(errors, [])
  const result = { sourceHost: true, portable: true, fixedOwner: me.body.id,
    cases: ['no bearer', 'stale bearer', 'clear storage and reload', 'direct login route', 'direct account route', '401 heartbeat', 'blocked account lifecycle', 'no cookie denied'],
    errors, profile }
  await writeFile(join(output, 'browser-result.json'), JSON.stringify(result, null, 2))
  await writeFile(join(output, 'preview.html'), '<!doctype html><meta charset=utf-8><title>Desktop identity regression</title><h1>Desktop identity regression: passed</h1><p>Real local desktop host and production desktop frontend; isolated test profile. No release binary or macOS runtime was exercised.</p><pre>' + JSON.stringify(result, null, 2).replaceAll('<', '&lt;') + '</pre><img style="max-width:100%" src="workspace.png" alt="Verified desktop workspace">')
  console.log(JSON.stringify(result))
} finally {
  clearTimeout(launchTimer)
  await browser?.close()
  child.stdin.end()
  if (child.exitCode === null) {
    await new Promise(resolveExit => {
      const timer = setTimeout(() => { child.kill(); resolveExit() }, 20000)
      child.once('exit', () => { clearTimeout(timer); resolveExit() })
    })
  }
  await writeFile(join(output, 'host.log'), log)
}
