import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(new URL('../../../frontend/package.json', import.meta.url))
const { JSDOM } = require('jsdom')
const script = readFileSync(new URL('../app/src/main/assets/native-download.js', import.meta.url), 'utf8')

function fixture(chunked = false) {
  const dom = new JSDOM('<body></body>', { url: 'https://server.test/w/workspace/chat/new', runScripts: 'outside-only' })
  const { window } = dom
  const saved = [], downloads = [], errors = []
  const chunks = [], sessions = [], finished = [], aborted = []
  window.Response = class {
    constructor(url = '') { this.url = url; this.ok = true }
    async blob() { return new window.Blob(['export bytes'], { type: 'text/plain' }) }
  }
  window.URL.createObjectURL = () => 'blob:https://server.test/registered'
  window.URL.revokeObjectURL = () => {}
  window.LearnGraphNative = { download: (...args) => downloads.push(args), saveBase64: (...args) => saved.push(args) }
  if (chunked) window.LearnGraphDownloads = {
    begin: (key, name, mime, size) => { sessions.push({ key, name, mime, size }); return JSON.stringify({ id: 'fixture' }) },
    append: (key, id, bytes) => { chunks.push(Buffer.from(bytes, 'base64')); return true },
    finish: (key, id) => { finished.push(id); return true },
    abort: (key, id) => aborted.push(id),
  }
  window.alert = (message) => errors.push(message)
  window.console.error = () => {}
  window.fetch = async (url) => ({ ok: true, blob: async () => new window.Blob(['export bytes'], { type: 'text/plain' }) })
  window.eval(script)
  const anchor = (url, name = 'report.txt') => {
    const a = window.document.createElement('a')
    a.href = url; a.download = name
    return a
  }
  return { dom, window, saved, downloads, errors, anchor, chunks, sessions, finished, aborted }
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

test('older APKs still refuse an unsafe single oversized base64 string', async () => {
  const f = fixture()
  try {
    f.window.fetch = async () => ({ ok: true, blob: async () => ({ size: 20 * 1024 * 1024 + 1 }) })
    f.anchor('blob:https://server.test/large').click()
    await eventually(() => f.errors.length === 1)
    assert.match(f.errors[0], /APK/)
    assert.equal(f.saved.length, 0)
    assert.equal(f.downloads.length, 0)
  } finally { f.dom.window.close() }
})

test('new APKs save exports above 20 MiB in at most 256 KiB chunks with exact final bytes', async () => {
  const f = fixture(true)
  try {
    const size = 21 * 1024 * 1024 + 17
    const part = new f.window.Uint8Array(256 * 1024).fill(37)
    const blob = new f.window.Blob([...Array(84).fill(part), part.slice(0, 17)], { type: 'application/zip' })
    await f.window.__lgNativeSaveBlob(blob, 'large.zip')
    assert.equal(f.window.__lgNativeSaveBlob.maxBytes, 2 * 1024 ** 3)
    assert.equal(f.sessions[0].size, String(size))
    assert.equal(f.sessions[0].name, 'large.zip')
    assert.equal(f.chunks.length, 85)
    assert.ok(f.chunks.every(chunk => chunk.length <= 256 * 1024))
    const output = Buffer.concat(f.chunks)
    assert.equal(output.length, size)
    assert.ok(output.every(byte => byte === 37))
    assert.deepEqual(f.finished, ['fixture'])
    assert.equal(f.saved.length, 0)
    assert.equal(f.aborted.length, 0)
  } finally { f.dom.window.close() }
})

test('server-backed Blob exports prefer the original server URL and bypass chunk encoding', async () => {
  const f = fixture(true)
  try {
    const url = 'https://server.test/api/v1/files/id/content'
    const blob = await new f.window.Response(url).blob()
    await f.window.__lgNativeSaveBlob(blob, 'original.pdf')
    assert.deepEqual(f.downloads, [[url, 'original.pdf']])
    assert.equal(f.sessions.length, 0)
    assert.equal(f.saved.length, 0)
    f.anchor(f.window.URL.createObjectURL(blob), 'anchor.pdf').click()
    assert.deepEqual(f.downloads[1], [url, 'anchor.pdf'])
  } finally { f.dom.window.close() }
})

test('arbitrary POST-like response URLs are never replayed as server file GET downloads', async () => {
  const f = fixture(true)
  try {
    const blob = await new f.window.Response('https://server.test/api/v1/migrations/backup').blob()
    await f.window.__lgNativeSaveBlob(blob, 'backup.zip')
    assert.equal(f.downloads.length, 0)
    assert.equal(f.sessions.length, 1)
    assert.deepEqual(f.finished, ['fixture'])
  } finally { f.dom.window.close() }
})

test('chunk failures abort the native transfer and never mark it finished', async () => {
  const f = fixture(true)
  try {
    f.window.LearnGraphDownloads.append = () => false
    await assert.rejects(f.window.__lgNativeSaveBlob(new f.window.Blob(['bytes']), 'failed'), /分块保存失败/)
    assert.deepEqual(f.aborted, ['fixture'])
    assert.equal(f.finished.length, 0)
  } finally { f.dom.window.close() }
})

test('exports above 2 GiB are rejected before opening a transfer or reading bytes', async () => {
  const f = fixture(true)
  try {
    await assert.rejects(f.window.__lgNativeSaveBlob({ size: 2 * 1024 ** 3 + 1 }, 'huge'), /2 GiB/)
    assert.equal(f.sessions.length, 0)
  } finally { f.dom.window.close() }
})
