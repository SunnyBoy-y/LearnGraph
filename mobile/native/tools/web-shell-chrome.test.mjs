import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = readFileSync(new URL('../app/src/main/java/com/learngraph/mobile/ui/web/WebAppScreen.kt', import.meta.url), 'utf8')
const toolbarStart = source.indexOf('if (onOpenConnectionSettings != null || downloadTasks.isNotEmpty())')
const webViewStart = source.indexOf('AndroidView(', toolbarStart)
const toolbar = source.slice(toolbarStart, webViewStart)

// Structural regression checks; Android rendering still requires device acceptance.
test('download management is in the toolbar before the webpage, not over the composer', () => {
  assert.ok(toolbarStart >= 0)
  assert.ok(webViewStart > toolbarStart)
  assert.ok(toolbar.includes('leaveWeb(onOpenDownloads)'))
  assert.equal(source.match(/leaveWeb\(onOpenDownloads\)/g)?.length, 1)
  assert.ok(!source.includes('.align(Alignment.BottomEnd)'))
})

test('connection and download actions keep 48dp touch targets', () => {
  assert.match(toolbar, /height\(48\.dp\)/)
  assert.match(toolbar, /IconButton\(onClick = \{ leaveWeb\(onOpenDownloads\) \}, modifier = Modifier\.size\(48\.dp\)\)/)
  assert.match(toolbar, /IconButton\(onClick = onOpenConnectionSettings, modifier = Modifier\.size\(48\.dp\)\)/)
})

test('downloads remain discoverable after completion and while running', () => {
  assert.match(toolbar, /if \(downloadTasks\.isNotEmpty\(\)\)/)
  assert.match(toolbar, /WebIcon\.Download/)
  assert.ok(toolbar.includes('"下载管理"'))
  assert.ok(toolbar.includes('$activeDownloads 个任务正在下载'))
  assert.ok(toolbar.includes('activeDownloads > 99'))
})

test('toolbar follows the theme instead of painting a light floating pill', () => {
  assert.ok(toolbar.includes('MaterialTheme.colorScheme.surface'))
  assert.ok(!source.includes('Color(0xEFFFFFFF)'))
  assert.ok(!source.includes('Color(0xFF2A2E35)'))
})

test('keyboard and navigation-bar avoidance remain on the webpage container', () => {
  assert.ok(toolbar.includes('.imePadding()'))
  assert.ok(toolbar.includes('.navigationBarsPadding()'))
})
