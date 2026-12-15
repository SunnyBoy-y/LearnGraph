import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
const require = createRequire(new URL('../../../frontend/package.json', import.meta.url))
const { JSDOM } = require('jsdom')
const script = readFileSync(new URL('../app/src/main/assets/native-download.js', import.meta.url), 'utf8')
function fixture() {
  const dom = new JSDOM('<body></body>', { url: 'https://server.test/', runScripts: 'outside-only' })
  const { window } = dom
  const requests = [], transfers = []
  let allowed = false
  window.LearnGraphNative = { download() {}, saveBase64() { throw Error('Expected chunk transport') } }
  window.LearnGraphDownloads = {
    begin() { transfers.push('begin'); return JSON.stringify({ id: String(transfers.length) }) },
    append() { transfers.push('append'); return true },
    finish() { transfers.push('finish'); return true },
    abort() { transfers.push('abort') },
  }
  window.LearnGraphDownloadPermission = { postMessage(raw) {
    const request = JSON.parse(raw)
    requests.push(request.id)
    queueMicrotask(() => window.LearnGraphDownloadPermission.onmessage({ data: JSON.stringify({ id: request.id, granted: allowed }) }))
  } }
  window.eval(script)
  return { dom, window, requests, transfers, allow: () => { allowed = true } }
}
test('denied notifications do not silently create a download; the next click requests again', async () => {
  const f = fixture()
  try {
    await f.window.__lgNativeSaveBlob(new f.window.Blob(['fixture']), 'fixture.txt')
    assert.deepEqual(f.transfers, [])
    assert.equal(f.requests.length, 1)
    f.allow()
    await f.window.__lgNativeSaveBlob(new f.window.Blob(['fixture']), 'fixture.txt')
    assert.deepEqual(f.requests, ['1', '2'])
    assert.deepEqual(f.transfers, ['begin', 'append', 'finish'])
  } finally { f.dom.window.close() }
})
test('simultaneous exports receive distinct permission acknowledgements', async () => {
  const f = fixture()
  try {
    f.allow()
    await Promise.all([1, 2].map(i => f.window.__lgNativeSaveBlob(new f.window.Blob(['fixture']), `fixture-${i}.txt`)))
    assert.deepEqual(f.requests, ['1', '2'])
    assert.equal(f.transfers.filter(value => value === 'finish').length, 2)
  } finally { f.dom.window.close() }
})
