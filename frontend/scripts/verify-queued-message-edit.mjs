import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const require = createRequire(import.meta.url)
const { chromium } = (() => { try { return require('playwright') } catch { return createRequire(path.join(process.env.APPDATA, 'npm/node_modules/'))('@playwright/cli/node_modules/playwright') } })()
const frontend = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const outputDirectory = process.argv.slice(2).find(arg => !arg.startsWith('--'))
const out = path.resolve(outputDirectory || path.join(frontend, '../artifacts/queued-message-edit'))
const comparePrevious = process.argv.includes('--compare-previous')
const currentOnly = process.argv.includes('--current')
const checkSelection = process.argv.includes('--selection')
assert.ok(!(comparePrevious && currentOnly), 'Choose one comparison mode')
mkdirSync(out, { recursive: true })
const baselinePath = path.join(out, 'baseline-chat-pages.tsx')
if (!currentOnly && !comparePrevious) {
  const baseline = execFileSync('git', ['show', 'HEAD:frontend/src/features/chat/chat-pages.tsx'], { cwd: frontend, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  writeFileSync(baselinePath, baseline.replaceAll('"./', '"@/features/chat/'))
}
const port = Number(process.env.QUEUE_EDIT_QA_PORT || 48426)
const origin = 'http://127.0.0.1:' + port
const fixture = origin + '/scripts/fixtures/queued-message-edit.html'
const server = await createServer({ root: frontend, configFile: path.join(frontend, 'vite.config.ts'), cacheDir: path.join(out, 'vite-cache'),
  server: { host: '127.0.0.1', port, strictPort: true, fs: { allow: [path.dirname(frontend), out] } } })
let browser
const results = []
const modes = [['desktop-light', 1440, 900, false], ['desktop-dark', 1440, 900, true], ['mobile-light', 390, 844, false], ['mobile-dark', 390, 844, true]]
try {
  await server.listen()
  browser = await chromium.launch(process.env.LEARNGRAPH_CHROMIUM ? { executablePath: process.env.LEARNGRAPH_CHROMIUM } : { channel: 'msedge' })
  for (const [name, width, height, dark] of modes) {
    console.log('Verifying ' + name)
    const context = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', serviceWorkers: 'block' })
    const page = await context.newPage()
    page.setDefaultTimeout(60000)
    const errors = []
    const goSession = async id => {
      await page.getByRole('button', { name: '会话' + id, exact: true }).click()
      await page.waitForFunction(id => document.querySelector('.chat-canvas-page')?.getAttribute('data-session-id') === id, id)
    }
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    const theme = dark ? '?dark=1' : '?'
    const revised = '请把每天的安排控制在一个半小时以内。\n周三只安排复习。'
    const queue = page.getByRole('region', { name: '待发送队列' })
    const dialog = page.getByRole('dialog')
    if (comparePrevious) {
      copyFileSync(path.join(out, name + '-prior.png'), path.join(out, name + '-before.png'))
    } else if (!currentOnly) {
      await page.goto(fixture + theme + '&before=1&baseline=' + encodeURIComponent(baselinePath.replaceAll('\\', '/')), { waitUntil: 'domcontentloaded' })
      await queue.getByRole('button', { name: '重新编辑' }).first().click()
      await dialog.waitFor()
      await dialog.getByRole('textbox', { name: '编辑待发送消息正文' }).fill(revised)
      await page.screenshot({ path: path.join(out, name + '-before.png'), fullPage: true })
    }
    await page.goto(fixture + theme, { waitUntil: 'domcontentloaded' })
    const input = page.getByRole('combobox', { name: '输入消息' })
    await input.waitFor()
    const originalInput = await input.elementHandle()
    assert.ok((await page.locator('.chat-canvas-page').boundingBox()).width >= width - 2, 'Preview must use the full available app width')
    const draft = '这是我还没写完的下一条草稿。'
    assert.equal(await input.inputValue(), draft)
    await queue.getByRole('button', { name: '重新编辑' }).first().click()
    const editing = page.locator('form[data-queue-editing="true"]')
    await editing.waitFor()
    assert.equal(await dialog.count(), 0)
    assert.equal(await page.locator('.chat-queue-edit').count(), 0, 'Remove the edit banner entirely')
    assert.equal(await page.getByText('正在编辑待发送消息', { exact: true }).count(), 0)
    const submit = page.getByRole('button', { name: '保存修改' })
    const phone = name.startsWith('mobile-')
    const save = () => phone ? submit.click() : input.press('Enter')
    assert.equal(await input.getAttribute('enterkeyhint'), phone ? 'enter' : 'send')
    if (phone) {
      await input.fill('第一行')
      await input.press('Enter')
      assert.equal(await input.inputValue(), '第一行\n')
      assert.equal(await editing.count(), 1)
    }
    assert.equal(await submit.locator('svg.lucide-arrow-up').count(), 1, 'Reuse the normal send arrow')
    assert.equal(await submit.locator('svg.lucide-check').count(), 0)
    assert.ok(await page.evaluate(element => element === document.querySelector('textarea[name="message"]'), originalInput), 'Must reuse the original composer textarea')
    await input.fill(revised)
    await page.waitForFunction(() => { const field = document.querySelector('textarea[name="message"]'); return field.scrollHeight <= field.clientHeight + 2 || getComputedStyle(field).overflowY === 'auto' })
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    await page.screenshot({ path: path.join(out, name + '-after.png'), fullPage: true, animations: 'disabled', caret: 'hide' })
    const saveBox = await page.getByRole('button', { name: '保存修改' }).boundingBox()
    assert.ok(saveBox && saveBox.x >= 0 && saveBox.x + saveBox.width <= width, 'Save action must fit the viewport')
    await save()
    await page.waitForFunction(draft => document.querySelector('textarea[name="message"]').value === draft, draft)
    assert.equal(await queue.locator('.chat-send-queue__text').first().getAttribute('title'), revised)
    assert.equal(await queue.locator('.chat-send-queue__item').count(), 2)
    assert.ok((await queue.locator('.chat-send-queue__text').nth(1).textContent()).includes('另外加上周末'))
    await queue.getByRole('button', { name: '重新编辑' }).first().click()
    await input.fill('不保存这些修改')
    await page.getByRole('button', { name: '取消编辑' }).click()
    assert.equal(await input.inputValue(), draft)
    assert.equal(await queue.locator('.chat-send-queue__text').first().getAttribute('title'), revised)
    await page.getByRole('button', { name: '模拟下一次保存失败' }).click()
    await queue.getByRole('button', { name: '重新编辑' }).first().click()
    await input.fill('失败后重试保存')
    await save()
    await page.waitForFunction(() => !document.querySelector('textarea[name="message"]').disabled)
    assert.equal(await input.inputValue(), '失败后重试保存')
    assert.equal(await editing.count(), 1)
    await save()
    await page.waitForFunction(draft => document.querySelector('textarea[name="message"]').value === draft, draft)
    await queue.getByRole('button', { name: '重新编辑' }).first().click()
    await input.fill('A 会话尚未保存的队列修改')
    await goSession('B')
    await editing.waitFor({ state: 'hidden' })
    await input.fill('B 独立草稿')
    await goSession('A')
    await page.waitForFunction(() => document.querySelector('textarea[name="message"]').value === 'A 会话尚未保存的队列修改')
    await input.press('Escape')
    assert.equal(await input.inputValue(), draft)
    await goSession('B')
    assert.equal(await input.inputValue(), 'B 独立草稿')
    await goSession('A')
    if (checkSelection) {
      const text = page.locator('[data-message-id="preview-user"] [data-message-selectable-text]')
      await text.selectText()
      await text.dispatchEvent('mouseup')
      await page.getByRole('button', { name: '翻译', exact: true }).click()
      const popup = page.getByRole('dialog', { name: '划词翻译结果' })
      await popup.getByText('Offline preview').waitFor()
      await popup.getByRole('button', { name: '重试' }).click()
      const translated = popup.getByText('Please organize my study plan for next week.')
      await translated.waitFor()
      await page.keyboard.press('Escape')
      await popup.waitFor({ state: 'detached' })
      const mark = text.locator('[data-selection-translate-id]').first()
      await mark.click()
      await translated.waitFor()
      const box = await popup.boundingBox()
      assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height)
      await page.screenshot({ path: path.join(out, name + '-translation.png'), animations: 'disabled', caret: 'hide' })
      await popup.getByRole('button', { name: '移除翻译下划线' }).click()
      await mark.waitFor({ state: 'detached' })
      await popup.waitFor({ state: 'detached' })
      assert.equal(await input.inputValue(), draft)
    }
    await page.getByRole('button', { name: '切换浅色 / 深色' }).click()
    await page.getByRole('button', { name: '切换浅色 / 深色' }).click()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Horizontal overflow')
    assert.deepEqual(errors, [], name + ': browser errors')
    results.push({ name, width, height, originalTextareaReused: true, dialogCountAfter: 0, editBannerCount: 0, submitIcon: 'arrow-up', queueCount: 2, savedInOriginalPosition: true, cancelAndEscape: true, failedSaveRetry: true, sessionIsolation: true, errors })
    await context.close()
  }
  const scope = 'Real ChatCanvasPage, synthetic API and registered stream state; no deployed service or native installer exercised'
  writeFileSync(path.join(out, 'results.json'), JSON.stringify({ scope, currentOnly, checkSelection, results }, null, 2))
  if (currentOnly) {
    console.log(JSON.stringify({ scope, results }, null, 2))
  } else {
    const shotVersion = Date.now()
    const beforeCaption = comparePrevious ? '修改前：编辑提示栏与勾号按钮' : '修改前：独立弹窗'
    const comparisonHtml = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>发送队列编辑 · 修改前后</title><style>body{margin:32px auto;padding:0 20px;max-width:1500px;font:15px system-ui;color:#252525;background:#f5f5f5}h1{font-size:26px}section{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin:20px 0 40px}figure{margin:0}img{width:100%;border:1px solid #ddd;border-radius:10px}figcaption{padding:8px 0}a{color:#126353}@media(max-width:700px){section{grid-template-columns:1fr}}</style><h1>发送队列：在原对话输入框中编辑</h1><p>以下为真实聊天组件的同尺寸截图。接口、队列与生成状态使用测试数据，未连接线上账户。</p><p><a href="${fixture}">打开可交互预览：编辑、保存、取消、切换会话、深色模式与保存失败重试</a></p>${modes.map(([name]) => `<h2>${name}</h2><section><figure><figcaption>${beforeCaption}</figcaption><img src="${name}-before.png?v=${shotVersion}"></figure><figure><figcaption>修改后：无提示栏，普通发送箭头</figcaption><img src="${name}-after.png?v=${shotVersion}"></figure></section>`).join('')}</html>`
    writeFileSync(path.join(out, 'index.html'), comparisonHtml)
    if (comparePrevious) writeFileSync(path.join(out, 'index-clean.html'), comparisonHtml)
    console.log(JSON.stringify({ preview: fixture, comparison: path.join(out, 'index.html'), results }, null, 2))
  }
} finally {
  await browser?.close()
  if (!process.argv.includes('--serve') || results.length !== modes.length) await server.close()
}
