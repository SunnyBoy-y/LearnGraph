import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) } catch {
  ({ chromium } = require(join(process.env.APPDATA, 'npm/node_modules/@playwright/cli/node_modules/playwright')))
}
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const output = join(process.cwd(), '..', 'artifacts', 'document-chat-rail')
await mkdir(output, { recursive: true })
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(`${process.env.DOCUMENT_CHAT_RAIL_ORIGIN || 'http://127.0.0.1:5211'}/scripts/fixtures/document-chat-rail.html`, { waitUntil: 'networkidle', timeout: 90000 })
    assert.match(await page.title(), /LearnGraph 文件问答/)
    const after = page.getByRole('region', { name: '修改后', exact: true })
    const input = after.getByRole('textbox', { name: '询问当前文档' })
    await input.waitFor()
    await page.evaluate(() => document.fonts.ready)
    const offset = await after.evaluate(el => {
      const dock = el.querySelector('.rail-chat-composer-dock')
      const group = dock.querySelector('[data-slot="input-group"]')
      const rect = group.getBoundingClientRect()
      return { bottom: rect.bottom, height: rect.height, width: rect.width, padding: getComputedStyle(dock).paddingBottom }
    })
    const expectedOffset = width >= 768 ? 8 : 0
    assert.equal(offset.padding, `${12 + expectedOffset}px`, 'desktop moves up 8px; mobile keeps its existing safe-area spacing')
    const baselineStyle = await page.addStyleTag({ content: '.document-chat-panel > .rail-chat-composer-dock { padding-block-end: 12px !important; }' })
    const baseline = await after.evaluate(el => {
      const rect = el.querySelector('[data-slot="input-group"]').getBoundingClientRect()
      return { bottom: rect.bottom, height: rect.height, width: rect.width }
    })
    await after.screenshot({ path: join(output, `${width}-offset-before.png`) })
    await baselineStyle.evaluate(el => el.remove())
    await after.screenshot({ path: join(output, `${width}-offset-after.png`) })
    assert.equal(baseline.bottom - offset.bottom, expectedOffset, 'only the desktop composer moves up exactly 8px')
    assert.equal(baseline.height, offset.height, 'composer height stays unchanged')
    assert.equal(baseline.width, offset.width, 'composer width stays unchanged')
    console.log(JSON.stringify({ width, offset, baseline, movedUp: baseline.bottom - offset.bottom }))
    const measure = () => after.evaluate(el => {
      const input = el.querySelector('textarea')
      const form = input.closest('form')
      const group = form.querySelector('[data-slot="input-group"]')
      const dock = el.querySelector('.rail-chat-composer-dock')
      const messages = el.querySelector('[role="log"]')
      const rect = group.getBoundingClientRect()
      const panel = el.getBoundingClientRect()
      const end = form.querySelector('.chat-composer__end').getBoundingClientRect()
      const textarea = input.getBoundingClientRect()
      return { height: textarea.height, groupHeight: rect.height, expanded: form.classList.contains('is-expanded'), inBounds: rect.left >= panel.left && rect.right <= panel.right + 1, overflow: document.documentElement.scrollWidth > innerWidth, messagesClear: messages.getBoundingClientRect().bottom <= dock.getBoundingClientRect().top + 1, controlsClear: textarea.bottom <= end.top + 1 || textarea.right <= end.left + 1, modelCount: el.querySelectorAll('.chat-composer__mode').length }
    })
    for (const dark of [false, true]) {
      await page.getByRole('checkbox', { name: '深色', exact: true }).setChecked(dark)
      for (const narrow of [false, true]) {
        await page.getByRole('checkbox', { name: '窄栏', exact: true }).setChecked(narrow)
        await input.fill('')
        const collapsed = await measure()
        assert.equal(collapsed.inBounds, true, JSON.stringify(collapsed))
        assert.equal(collapsed.overflow, false, JSON.stringify(collapsed))
        assert.equal(collapsed.controlsClear, true, JSON.stringify(collapsed))
        await input.fill('请结合资料分析微服务架构的优势与限制。\n'.repeat(10))
        await page.waitForFunction(() => document.querySelector('.document-chat-panel form')?.classList.contains('is-expanded'))
        const expanded = await measure()
        assert.ok(expanded.height > collapsed.height, JSON.stringify({ collapsed, expanded }))
        assert.equal(expanded.messagesClear, true, JSON.stringify(expanded))
        assert.equal(expanded.modelCount, 1)
        await page.screenshot({ path: join(output, `${width}-${dark ? 'dark' : 'light'}-${narrow ? 'narrow' : 'wide'}-multiline.png`), fullPage: true })
        console.log(JSON.stringify({ width, dark, narrow, collapsed, expanded }))
      }
    }
    await input.fill('')
    await page.getByRole('checkbox', { name: '深色', exact: true }).uncheck()
    await page.getByRole('checkbox', { name: '窄栏', exact: true }).uncheck()
    await after.getByRole('button', { name: '选择响应模式、思考力度和模型' }).click()
    await page.getByRole('menuitem', { name: /^模型/ }).click()
    await page.getByRole('textbox', { name: '搜索模型' }).fill('demo-model-b')
    await page.getByRole('menuitemradio', { name: /demo-model-b/ }).click()
    await after.getByRole('button', { name: '选择表情包' }).click()
    await page.getByRole('button', { name: '小表情', exact: true }).click()
    await page.getByRole('button', { name: '插入小表情：开心' }).click()
    assert.equal(await input.inputValue(), '😀')
    await input.fill('')
    await page.getByRole('checkbox', { name: '原文引用', exact: true }).check()
    await after.getByRole('button', { name: '移除原文引用' }).click()
    assert.equal(await page.getByRole('checkbox', { name: '原文引用', exact: true }).isChecked(), false)
    await page.getByRole('checkbox', { name: '有消息', exact: true }).check()
    await after.getByRole('button', { name: '复制全文' }).waitFor()
    await page.screenshot({ path: join(output, `${width}-messages.png`), fullPage: true })
    const fileInput = after.locator('input[type="file"]').first()
    await fileInput.setInputFiles({ name: 'preview.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOc8AAAAASUVORK5CYII=', 'base64') })
    await after.getByRole('button', { name: '移除 preview.png', exact: true }).click()
    await page.getByRole('checkbox', { name: '有消息', exact: true }).uncheck()
    await page.screenshot({ path: join(output, `${width}-empty.png`), fullPage: true })
    assert.deepEqual(errors, [])
    await page.close()
  }
  await writeFile(join(output, 'offset-preview.html'), `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LearnGraph 文档输入框上移 8px</title>
<style>body{margin:24px;font:14px system-ui;color:#181818;background:#fafafa}h1{font-size:20px}p{color:#666}.pair{display:flex;align-items:start;gap:24px;flex-wrap:wrap}figure{margin:0}figcaption{margin:12px 0}img{display:block;max-width:100%;height:auto;border:1px solid #ddd}section{margin:24px 0}h2{font-size:16px}</style>
<h1>文档学习对话：输入框上移 8px</h1><p>实际组件与测试数据；修改前使用原底部间距还原。前后截图使用相同视口，输入框宽高不变。未部署到线上服务。</p>
${[1440, 390].map(width => `<section><h2>${width}px 视口</h2><div class="pair"><figure><figcaption>修改前</figcaption><img src="${width}-offset-before.png" alt="修改前文档对话"></figure><figure><figcaption>${width >= 768 ? '修改后：上移 8px' : '修改后：保持移动端间距不变'}</figcaption><img src="${width}-offset-after.png" alt="修改后文档对话"></figure></div></section>`).join('')}</html>`, 'utf8')
} finally { await browser.close() }
