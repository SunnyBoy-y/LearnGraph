import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) }
catch { ({ chromium } = createRequire(path.join(process.env.APPDATA, 'npm/node_modules/'))('@playwright/cli/node_modules/playwright')) }
const output = process.env.LEARNGRAPH_PREVIEW_ARTIFACT_DIR
if (!output) throw new Error('Set LEARNGRAPH_PREVIEW_ARTIFACT_DIR to a temporary output directory')
await mkdir(output, { recursive: true })
const url = (process.env.LEARNGRAPH_QA_URL || 'http://127.0.0.1:5286') + '/scripts/fixtures/acp-integration.html'
const browser = await chromium.launch({ executablePath: process.env.LEARNGRAPH_CHROMIUM || 'C:/Program Files/Google/Chrome/Application/chrome.exe' })
const checks = []
const errors = []
const screenshots = []
let page
try {
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url)
  const modelPicker = page.getByRole('button', { name: '选择模型', exact: true })
  await modelPicker.waitFor()
  assert.equal(await page.getByRole('combobox', { name: '会话引擎' }).count(), 0)
  const input = page.getByRole('textbox', { name: 'ACP 预览输入' })
  await input.waitFor()
  const shot = async name => { const file = path.join(output, name); await page.screenshot({ path: file, fullPage: true }); screenshots.push(file) }
  await shot('acp-chat-desktop.png')
  checks.push('actual ACP conversation components render')

  await modelPicker.click()
  await page.waitForFunction(() => {
    const menu = document.querySelector('[role="menu"]')
    if (!menu) return false
    for (let item = menu; item; item = item.parentElement) {
      if (Number(getComputedStyle(item).opacity) < 0.99) return false
    }
    return true
  })
  await shot('acp-model-picker-desktop.png')
  await page.getByRole('menuitemradio', { name: 'Fast · 示例模型', exact: true }).click()
  await page.reload()
  await page.waitForFunction(() => document.querySelector('button[aria-label="选择模型"]')?.textContent?.includes('Fast'))
  checks.push('configuration selection survives reload')

  await modelPicker.click()
  await page.getByTitle('C:/Projects/LearnGraph', { exact: true }).click()
  await page.getByRole('textbox', { name: '工作目录', exact: true }).fill('C:/Projects/ACP-Demo')
  await page.getByRole('textbox', { name: '工作目录', exact: true }).press('Enter')
  await page.getByTitle('C:/Projects/ACP-Demo', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  checks.push('working directory inline editor updates the binding')

  await page.getByRole('button', { name: '查看斜杠命令', exact: true }).click()
  await page.getByRole('listbox').getByRole('option').filter({ hasText: '/compact' }).click()
  assert.equal(await input.inputValue(), '/compact ')
  checks.push('slash command menu fills the composer')

  await input.fill('给我一个完整例子')
  await page.getByRole('button', { name: '发送预览消息', exact: true }).click()
  await page.getByRole('button', { name: '停止预览生成', exact: true }).waitFor()
  await page.getByRole('button', { name: '停止预览生成', exact: true }).click()
  await page.getByText('生成已取消，可以重新生成。', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '停止预览生成', exact: true }).count(), 0)
  await shot('acp-cancelled-desktop.png')
  checks.push('stop settles the assistant message as cancelled')

  await page.getByRole('button', { name: '演示工具审批', exact: true }).click()
  await page.getByText('更新 notes/注意力机制.md', { exact: true }).waitFor()
  await shot('acp-permission-desktop.png')
  await page.getByRole('button', { name: '允许本次', exact: true }).click()
  await page.waitForFunction(() => !document.querySelector('button[aria-label="停止预览生成"]'))
  checks.push('permission approval unblocks the live stream')

  await page.getByRole('button', { name: '验证附件保留', exact: true }).click()
  const draft = await input.inputValue()
  await page.getByRole('button', { name: '发送预览消息', exact: true }).click()
  await page.getByText(/ACP 会话暂不支持发送文件或表情/).waitFor()
  assert.equal(await input.inputValue(), draft)
  assert.equal(await page.getByTestId('preview-attachment').count(), 1)
  await shot('acp-attachment-retained.png')
  await page.getByRole('button', { name: '移除预览附件', exact: true }).click()
  await input.fill('')
  checks.push('unsupported attachment and text remain in the draft')

  await modelPicker.click()
  await page.getByRole('menuitemradio', { name: '示例 API 模型', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('button[aria-label="选择模型"]')?.textContent?.includes('示例 API 模型'))
  await page.reload()
  await page.waitForFunction(() => document.querySelector('button[aria-label="选择模型"]')?.textContent?.includes('示例 API 模型'))
  checks.push('selecting a native API model detaches ACP and survives reload')
  await modelPicker.click()
  await page.getByRole('menuitemradio', { name: '代理默认模型', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('button[aria-label="选择模型"]')?.textContent?.includes('Balanced'))
  checks.push('ACP models share the existing model picker with API models')

  await page.getByRole('button', { name: '模型配置', exact: true }).click()
  await page.locator('summary').filter({ hasText: 'ACP 接入' }).click()
  await page.getByRole('button', { name: '探测连接', exact: true }).click()
  await page.getByText('Antigravity ACP Server 1.6.1', { exact: true }).waitFor()
  await page.getByRole('button', { name: '获取模型', exact: true }).click()
  await page.getByText('Balanced · 示例模型', { exact: true }).waitFor()
  await shot('acp-settings-desktop.png')
  checks.push('agent settings and connection probe work')
  await page.getByRole('button', { name: '新增代理', exact: true }).click()
  await page.getByRole('textbox', { name: '标识', exact: true }).fill('demo-agent')
  await page.getByRole('textbox', { name: '名称', exact: true }).fill('演示代理')
  await page.getByRole('textbox', { name: '命令', exact: true }).fill('agy')
  await page.getByRole('textbox', { name: '参数', exact: true }).fill('acp --stdio')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('演示代理', { exact: true }).waitFor()
  checks.push('agent registration renders an unapproved agent')

  await page.getByRole('button', { name: '切换预览主题', exact: true }).click()
  await shot('acp-settings-dark.png')
  await page.getByRole('button', { name: '切换预览主题', exact: true }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile settings overflow')
  await shot('acp-settings-mobile.png')
  await page.getByRole('button', { name: '学习会话', exact: true }).click()
  await input.waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile conversation overflow')
  await shot('acp-chat-mobile.png')
  checks.push('desktop and mobile pages fit without horizontal overflow')
  assert.deepEqual(errors, [])
  const result = { url, checks, screenshots, pageErrors: errors }
  await writeFile(path.join(output, 'preview-results.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
} catch (error) {
  if (page) {
    await page.screenshot({ path: path.join(output, 'preview-failure.png'), fullPage: true })
    console.log((await page.locator('body').innerText()).slice(-9000))
    console.log('Page errors:', errors)
  }
  throw error
} finally { await browser.close() }
