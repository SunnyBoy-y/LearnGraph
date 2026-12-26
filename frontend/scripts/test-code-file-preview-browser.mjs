import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) }
catch { ({ chromium } = createRequire(path.join(process.env.APPDATA, 'npm/node_modules/'))('@playwright/cli/node_modules/playwright')) }
const installedChrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const executablePath = process.env.LEARNGRAPH_CHROMIUM || (existsSync(chromium.executablePath()) ? undefined : existsSync(installedChrome) ? installedChrome : undefined)
const output = path.resolve(process.env.LEARNGRAPH_QA_OUTPUT || '../artifacts/code-file-preview')
mkdirSync(output, { recursive: true })
const browser = await chromium.launch({ executablePath })
const report = []
try {
  for (const viewport of [{ width: 1500, height: 900 }, { width: 390, height: 640 }]) {
    const page = await browser.newPage({ viewport })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(`${process.env.LEARNGRAPH_QA_URL || 'http://127.0.0.1:5197'}/code-file-preview-qa.html`)
    const code = page.locator('.code-file-viewer')
    await code.waitFor()
    await page.waitForFunction(() => new Set([...document.querySelectorAll('.code-file-viewer code > span > span')].map(node => getComputedStyle(node).color)).size > 2)
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') await page.getByRole('button', { name: '切换深色', exact: true }).click()
      const details = await code.evaluate(element => {
        const tokens = [...element.querySelectorAll('code > span > span')]
        const scroller = element.firstElementChild
        return {
          colors: [...new Set(tokens.map(token => getComputedStyle(token).color))],
          background: getComputedStyle(element.querySelector('pre')).backgroundColor,
          lineCount: element.querySelectorAll('code > span').length,
          lineNumber: getComputedStyle(element.querySelector('code > span'), '::before').content,
          width: scroller.clientWidth, scrollWidth: scroller.scrollWidth,
          height: scroller.clientHeight, scrollHeight: scroller.scrollHeight,
        }
      })
      assert.ok(details.colors.length > 2, `${theme}: actual syntax colors`)
      assert.ok(details.lineCount > 20)
      assert.equal(details.lineNumber, 'counter(line)')
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width)
      if (viewport.width < 500) {
        assert.ok(details.scrollWidth > details.width, 'long lines scroll inside the preview')
        assert.ok(details.scrollHeight > details.height, 'code scrolls vertically')
        const scroll = await code.locator(':scope > div').evaluate(element => { element.scrollTop = 120; element.scrollLeft = 120; return { top: element.scrollTop, left: element.scrollLeft } })
        assert.ok(scroll.top > 0 && scroll.left > 0)
        await code.locator(':scope > div').evaluate(element => { element.scrollTop = 0; element.scrollLeft = 0 })
      }
      await page.screenshot({ path: path.join(output, `after-${theme}-${viewport.width}.png`) })
      await page.getByRole('button', { name: '查看修改前（复现）', exact: true }).click()
      assert.equal(await code.count(), 0)
      await page.screenshot({ path: path.join(output, `before-${theme}-${viewport.width}.png`) })
      await page.getByRole('button', { name: '查看修改后', exact: true }).click()
      await code.waitFor()
      report.push({ viewport, theme, ...details })
    }
    for (const [filename, language] of [['App.tsx', 'tsx'], ['package.json', 'json']]) {
      await page.getByRole('combobox', { name: '选择代码文件' }).selectOption({ label: filename })
      await page.locator(`.code-file-viewer[data-language="${language}"]`).waitFor()
      await page.waitForFunction(() => new Set([...document.querySelectorAll('.code-file-viewer code > span > span')].map(node => getComputedStyle(node).color)).size > 1)
    }
    await page.getByRole('combobox', { name: '选择代码文件' }).selectOption({ label: 'notes.txt' })
    await page.getByText('普通文本继续按原文显示。', { exact: false }).waitFor()
    assert.equal(await code.count(), 0)
    assert.deepEqual(errors, [])
    await page.close()
  }
  assert.notDeepEqual(report[0].colors, report[1].colors, 'theme switching updates token colors')
  writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ passed: true, scenarios: report.length, output, report }, null, 2))
} finally { await browser.close() }
