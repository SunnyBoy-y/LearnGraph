import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(new URL('../../../frontend/package.json', import.meta.url))
const { JSDOM } = require('jsdom')
const script = readFileSync(new URL('../app/src/main/assets/native-download.js', import.meta.url), 'utf8')

function fixture() {
  const dom = new JSDOM('<body></body>', { url: 'https://server.test/w/workspace/chat/new', runScripts: 'outside-only' })
  const { window } = dom
  const saved = [], downloads = [], errors = []
  window.LearnGraphNative = { download: (...args) => downloads.push(args), saveBase64: (...args) => saved.push(args) }
  window.alert = (message) => errors.push(message)
  window.console.error = () => {}
  window.fetch = async (url) => ({ ok: true, blob: async () => new window.Blob(['export bytes'], { type: 'text/plain' }) })
  window.eval(script)
  const anchor = (url, name = 'report.txt') => {
    const a = window.document.createElement('a')
    a.href = url; a.download = name
    return a
  }
  return { dom, window, saved, downloads, errors, anchor }
}

async function eventually(check) {
  for (let i = 0; i < 50; i++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.ok(check(), 'Asynchronous download did not complete')
}

test('detached Blob export is saved through base64 with its exact name and bytes', async () => {
  const f = fixture()
  try {
    f.anchor('blob:https://server.test/report', 'report.csv').click()
    await eventually(() => f.saved.length === 1)
    assert.equal(f.downloads.length, 0)
    assert.equal(f.saved[0][1], 'report.csv')
    assert.equal(Buffer.from(f.saved[0][0].split(',')[1], 'base64').toString(), 'export bytes')
  } finally { f.dom.window.close() }
})

test('real user clicks on nested download links are intercepted exactly once', async () => {
  const f = fixture()
  try {
    const a = f.anchor('blob:https://server.test/report')
    a.innerHTML = '<span>Download</span>'
    f.window.document.body.append(a)
    const event = new f.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    a.firstChild.dispatchEvent(event)
    await eventually(() => f.saved.length === 1)
    assert.equal(event.defaultPrevented, true)
    assert.equal(f.downloads.length, 0)
  } finally { f.dom.window.close() }
})

test('relative HTTP downloads resolve against the live page', () => {
  const f = fixture()
  try {
    f.anchor('/api/v1/files/file/content', 'file.pdf').click()
    assert.deepEqual(f.downloads, [['https://server.test/api/v1/files/file/content', 'file.pdf']])
  } finally { f.dom.window.close() }
})

test('data URL exports also use the base64 saving path', async () => {
  const f = fixture()
  try {
    f.anchor('data:text/plain;base64,aGk=').click()
    await eventually(() => f.saved.length === 1)
    assert.equal(f.downloads.length, 0)
  } finally { f.dom.window.close() }
})

test('installing the script twice does not double-wrap anchor clicks', () => {
  const f = fixture()
  try {
    const click = f.window.HTMLAnchorElement.prototype.click
    f.window.eval(script)
    assert.equal(f.window.HTMLAnchorElement.prototype.click, click)
    f.anchor('/file').click()
    assert.equal(f.downloads.length, 1)
  } finally { f.dom.window.close() }
})

test('document-start registration waits for a delayed JavascriptInterface', async () => {
  const dom = new JSDOM('<body></body>', { url: 'https://server.test/', runScripts: 'outside-only' })
  try {
    dom.window.eval(script)
    assert.equal(typeof dom.window.__lgNativeDownload, 'undefined')
    dom.window.LearnGraphNative = { download() {}, saveBase64() {} }
    await eventually(() => typeof dom.window.__lgNativeDownload === 'function')
  } finally { dom.window.close() }
})

test('unsupported schemes are never sent to the native downloader', () => {
  const f = fixture()
  try {
    assert.equal(f.window.__lgNativeDownload('file:///private', 'private'), false)
    assert.equal(f.window.__lgNativeDownload('javascript:void(0)', 'invalid'), false)
    assert.equal(f.downloads.length, 0)
  } finally { f.dom.window.close() }
})

test('oversized Blob export reports a limit instead of attempting an invalid HTTP download', async () => {
  const f = fixture()
  try {
    f.window.fetch = async () => ({ ok: true, blob: async () => ({ size: 20 * 1024 * 1024 + 1 }) })
    f.anchor('blob:https://server.test/large').click()
    await eventually(() => f.errors.length === 1)
    assert.match(f.errors[0], /20 MiB/)
    assert.equal(f.saved.length, 0)
    assert.equal(f.downloads.length, 0)
  } finally { f.dom.window.close() }
})
