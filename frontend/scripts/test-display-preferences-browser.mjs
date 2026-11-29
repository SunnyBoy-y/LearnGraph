import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import path from 'node:path'

const origin = process.env.LEARNGRAPH_TEST_ORIGIN
if (!origin || new URL(origin).hostname !== '127.0.0.1') throw new Error('Use an isolated local LearnGraph instance.')
const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) }
catch { ({ chromium } = createRequire(path.join(process.env.APPDATA, 'npm/node_modules/'))('@playwright/cli/node_modules/playwright')) }
const fallback = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ms-playwright/chromium-1243/chrome-win64/chrome.exe')
const browser = await chromium.launch({ executablePath: process.env.LEARNGRAPH_CHROMIUM || (existsSync(chromium.executablePath()) ? undefined : fallback) })
async function register() {
  const response = await fetch(`${origin}/api/v1/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: `prefqa_${crypto.randomUUID().slice(0, 8)}`, display_name: 'Preference QA', password: 'PreferenceQa@2026!' }),
  })
  assert.equal(response.status, 201, await response.clone().text())
  const auth = await response.json()
  const profile = await fetch(`${origin}/api/v1/workspaces`, { headers: { Authorization: `Bearer ${auth.access_token}` } })
  const [workspace] = await profile.json()
  return { token: auth.access_token, userId: auth.user?.id ?? auth.user_id, workspace: workspace.id }
}
async function openDevice(auth, width) {
  const page = await browser.newPage({ viewport: { width, height: 860 } })
  await page.addInitScript(({token, userId, workspace}) => {
    sessionStorage.setItem('learngraph.access_token', token)
    sessionStorage.setItem('learngraph.user_id', userId)
    sessionStorage.setItem('learngraph.workspace_id', workspace)
  }, auth)
  await page.goto(`${origin}/w/${auth.workspace}/settings/conversation`, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await page.locator('summary').filter({ hasText: '高级诊断' }).click({ timeout: 30000 }).catch(async error => {
    throw new Error(`${page.url()} — ${(await page.locator('body').innerText()).slice(0, 600)}`, { cause: error })
  })
  const stream = page.getByRole('switch', { name: '显示流式指标' })
  const cache = page.getByRole('switch', { name: '显示缓存命中' })
  await page.waitForFunction(() => [...document.querySelectorAll('[role=switch]')].find(el => el.getAttribute('aria-label') === '显示流式指标')?.getAttribute('data-disabled') == null && Boolean(document.querySelector('[aria-label="显示流式指标"]:not([disabled])')))
  return { page, stream, cache }
}
try {
  const first = await register()
  const desktop = await openDevice(first, 1440)
  for (const control of [desktop.stream, desktop.cache]) {
    assert.equal(await control.getAttribute('aria-checked'), 'false')
    const response = desktop.page.waitForResponse(r => r.url().endsWith('/user-preferences/chat-display') && r.request().method() === 'PATCH')
    await control.click()
    assert.equal((await response).status(), 200)
    await desktop.page.waitForFunction(label => document.querySelector(`[aria-label="${label}"]`)?.getAttribute('aria-checked') === 'true', await control.getAttribute('aria-label'))
  }
  const mobile = await openDevice(first, 390)
  assert.equal(await mobile.stream.getAttribute('aria-checked'), 'true')
  assert.equal(await mobile.cache.getAttribute('aria-checked'), 'true')
  const another = await openDevice(await register(), 1440)
  assert.equal(await another.stream.getAttribute('aria-checked'), 'false')
  assert.equal(await another.cache.getAttribute('aria-checked'), 'false')
  console.log('Chat display: real backend writes, clean mobile browser restores both settings, other account sees defaults.')

  const desktopPage = desktop.page
  const base = `${origin}/w/${first.workspace}`
  const settingPath = '/settings/ui.preferences'
  const waitForWrite = (page, endpoint, method) => page.waitForResponse(response => response.url().endsWith(endpoint) && response.request().method() === method)
  await desktopPage.goto(`${base}/settings/general`)
  const theme = desktopPage.getByRole('radio', { name: '深色' })
  const themeSaved = waitForWrite(desktopPage, settingPath, 'PATCH')
  await theme.click()
  assert.equal((await themeSaved).status(), 200)
  await desktopPage.goto(`${base}/home`)
  const expandSidebar = desktopPage.getByRole('button', { name: '展开侧边栏' })
  if (await expandSidebar.isVisible()) await expandSidebar.click()
  const projectMenu = desktopPage.locator('button[aria-label="管理项目分组"]').filter({ visible: true }).first()
  await projectMenu.press('Enter', { timeout: 15000 }).catch(async error => {
    throw new Error(`${desktopPage.url()} — ${(await desktopPage.locator('body').innerText()).slice(0, 600)}`, { cause: error })
  })
  const sortSaved = waitForWrite(desktopPage, settingPath, 'PATCH')
  await desktopPage.getByRole('menuitem', { name: '项目名称' }).click()
  const sortResponse = await sortSaved
  assert.equal(sortResponse.status(), 200)
  const { value } = await sortResponse.json()
  assert.equal(value.theme, 'dark')
  assert.equal(value.sidebar_project_sort, 'title_asc')
  await desktopPage.route(`**/api/v1${settingPath}`, route => route.request().method() === 'PATCH'
    ? route.fulfill({ status: 403, json: { error: { message: '测试：禁止保存' } } }) : route.continue())
  await projectMenu.press('Enter')
  const rejected = waitForWrite(desktopPage, settingPath, 'PATCH')
  await desktopPage.getByRole('menuitem', { name: '最新创建' }).click()
  assert.equal((await rejected).status(), 403)
  await projectMenu.press('Enter')
  assert.equal(await desktopPage.getByRole('menuitem', { name: '项目名称' }).locator('svg').evaluate(el => el.classList.contains('opacity-100')), true)
  await desktopPage.keyboard.press('Escape')
  console.log('Project sorting: successful update preserved the theme; rejected update kept the last saved sort.')

  await desktopPage.goto(`${base}/chat/new`, { waitUntil: 'domcontentloaded' })
  const expand = desktopPage.getByRole('button', { name: '展开图谱书架' })
  await desktopPage.locator('[data-rail-toggle]').waitFor()
  if (await expand.isVisible()) await expand.click()
  const graphTab = desktopPage.getByRole('tab', { name: '图谱', exact: true })
  await graphTab.click({ button: 'right' })
  const pin = desktopPage.getByText('固定标签', { exact: true })
  await pin.waitFor()
  const pinned = waitForWrite(desktopPage, '/user-preferences/workbench-tabs', 'PUT')
  await pin.click()
  assert.equal((await pinned).status(), 200)
  await graphTab.click({ button: 'right' })
  await desktopPage.getByText('重命名标签', { exact: true }).click()
  const alias = desktopPage.getByRole('textbox', { name: '标签名称' })
  await alias.fill('复习工作台')
  const renamed = waitForWrite(desktopPage, '/user-preferences/workbench-tabs', 'PUT')
  await alias.press('Enter')
  assert.equal((await renamed).status(), 200)
  const anotherDesktop = await openDevice(first, 1440)
  await anotherDesktop.page.goto(`${base}/chat/new`, { waitUntil: 'domcontentloaded' })
  await anotherDesktop.page.locator('[data-rail-toggle]').waitFor()
  const expandOther = anotherDesktop.page.getByRole('button', { name: '展开图谱书架' })
  if (await expandOther.isVisible()) await expandOther.click()
  await anotherDesktop.page.getByRole('tab', { name: '复习工作台', exact: true }).waitFor()
  assert.equal(await anotherDesktop.page.getByRole('button', { name: '关闭 复习工作台' }).count(), 0)
  console.log('Workbench: fixed and renamed tab restored in a separate browser context.')
} finally { await browser.close() }
