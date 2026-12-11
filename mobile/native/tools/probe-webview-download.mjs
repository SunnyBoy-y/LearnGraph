import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

const adb = join(process.env.ANDROID_HOME || join(homedir(), 'AppData/Local/Android/Sdk'), 'platform-tools/adb.exe')
const shell = (...args) => execFileSync(adb, args, { timeout: 20_000, maxBuffer: 384 * 1024 * 1024 })
shell('shell', 'am', 'start', '-W', '-n', 'com.learngraph.mobile/.MainActivity')
let target
for (let attempt = 0; attempt < 15 && !target; attempt++) {
  const pid = shell('shell', 'pidof', 'com.learngraph.mobile').toString().trim().split(/\s+/)[0]
  shell('forward', 'tcp:19226', `localabstract:webview_devtools_remote_${pid}`)
  try {
    const targets = await (await fetch('http://127.0.0.1:19226/json', { signal: AbortSignal.timeout(2_000) })).json()
    target = targets.find((entry) => entry.type === 'page' && /^https?:/.test(entry.url))
  } catch { /* The WebView debugging socket starts after the Activity. */ }
  if (!target) await new Promise((resolve) => setTimeout(resolve, 1_000))
}
if (!target) throw new Error('Open the LearnGraph webpage before testing')
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true })
  ws.addEventListener('error', reject, { once: true })
})
let nextId = 0
async function evaluate(expression) {
  const id = ++nextId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.removeEventListener('message', listener); reject(new Error('WebView evaluation timed out')) }, 45_000)
    const listener = ({ data }) => {
      const response = JSON.parse(data)
      if (response.id !== id) return
      clearTimeout(timer)
      ws.removeEventListener('message', listener)
      if (response.error || response.result.exceptionDetails) reject(new Error(JSON.stringify(response.error || response.result.exceptionDetails)))
      else resolve(response.result.result.value)
    }
    ws.addEventListener('message', listener)
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
  })
}

try {
  if (!process.argv.includes('--baseline') && !process.argv.includes('--inject')) {
    let ready = false
    for (let attempt = 0; attempt < 200; attempt++) {
      ready = await evaluate(`document.readyState === 'complete' && typeof window.__lgNativeDownload === 'function'`)
      if (ready) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (!ready) {
      const state = await evaluate(`({state:document.readyState,shim:typeof window.__lgNativeDownload,maxBytes:window.__lgNativeSaveBlob?.maxBytes,path:location.pathname})`)
      throw new Error('The installed APK did not initialize its download bridge: ' + JSON.stringify(state))
    }
  }
  console.log(JSON.stringify(await evaluate(`({phase:'page',state:document.readyState,shim:typeof window.__lgNativeDownload,maxBytes:window.__lgNativeSaveBlob?.maxBytes,bridge:typeof window.LearnGraphNative,download:typeof window.LearnGraphNative?.download,saveBase64:typeof window.LearnGraphNative?.saveBase64,top:window.top===window})`)))
  if (process.argv.includes('--inject')) {
    // Diagnostic override only; normal APK acceptance must not inject test code.
    await evaluate(readFileSync(new URL('../app/src/main/assets/native-download.js', import.meta.url), 'utf8'))
    console.log(JSON.stringify(await evaluate(`({phase:'injected',shim:typeof window.__lgNativeDownload})`)))
  }
  const report = process.argv.includes('--runtime-large') ? await evaluate(`(async () => {
    const entry = performance.getEntriesByType('resource').find(r => /\\/native-download-[^/]+\\.js(?:\\?|$)/.test(r.name));
    if (!entry) throw new Error('The live page has not loaded its download module');
    const module = await import(entry.name);
    const save = Object.values(module).find(value => typeof value === 'function' && value.constructor.name === 'AsyncFunction');
    if (!save) throw new Error('The live page still uses an older download module');
    const part = new Uint8Array(256 * 1024); part.fill(37);
    const parts = Array(128).fill(part); parts.push(part.slice(0,17));
    const blob = new Blob(parts, { type: 'application/octet-stream' });
    const name = 'lg-download-runtime-probe-' + Date.now() + '.bin';
    if (!await save(blob, name)) throw new Error('The live frontend rejected a large native export');
    return { name, size: blob.size, patternByte: 37, sourceModule: new URL(entry.name).pathname };
  })()`) : process.argv.includes('--blob') ? await evaluate(`(() => {
    const text = 'LearnGraph WebView Blob download regression';
    const name = 'lg-download-blob-probe-' + Date.now() + '.txt';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    return { name, size: new TextEncoder().encode(text).length, text };
  })()`) : await evaluate(`(async () => {
    const read = key => sessionStorage.getItem('learngraph.' + key) || localStorage.getItem('learngraph.' + key) || '';
    const headers = { Authorization: 'Bearer ' + read('access_token'), 'X-Workspace-ID': read('workspace_id'), 'X-Device-ID': read('device_id') };
    const r = await fetch('/api/v1/files?limit=30', { headers });
    if (!r.ok) throw new Error('File listing failed: ' + r.status);
    const files = await r.json();
    const file = files.find(f => f.size_bytes > 0 && f.size_bytes < 1024 * 1024);
    if (!file) throw new Error('No small existing file available for download verification');
    const url = new URL('/api/v1/files/' + file.id + '/content', location.origin).href;
    const content = await fetch(url, { headers });
    if (!content.ok) throw new Error('Web file fetch failed: ' + content.status);
    const bytes = await content.arrayBuffer();
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
    const name = 'lg-download-probe-' + Date.now() + '.bin';
    LearnGraphNative.download(url, name);
    return { name, size: bytes.byteLength, sha256: hash, webStatus: content.status, credentials: { token: !!read('access_token'), workspace: !!read('workspace_id'), device: !!read('device_id') } };
  })()`)
  console.log(JSON.stringify({ phase: 'requested', ...report }))
  if (process.argv.includes('--verify')) {
    const path = `/sdcard/Android/data/com.learngraph.mobile/files/Download/downloads/${report.name}`
    let data
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      try {
        shell('shell', 'test', '-f', path)
        if (Number(shell('shell', 'stat', '-c', '%s', path).toString().trim()) !== report.size) continue
        data = shell('exec-out', 'cat', path)
        if (data.length === report.size) break
      } catch { /* The downloader has not created the file yet. */ }
    }
    if (!data) throw new Error('Native downloader did not create the requested file')
    const hash = createHash('sha256').update(data).digest('hex')
    let expectedHash = report.sha256
    if (report.patternByte !== undefined) {
      const expected = createHash('sha256')
      const block = Buffer.alloc(64 * 1024, report.patternByte)
      for (let remaining = report.size; remaining > 0; remaining -= block.length) expected.update(block.subarray(0, Math.min(block.length, remaining)))
      expectedHash = expected.digest('hex')
    } else expectedHash ||= createHash('sha256').update(report.text).digest('hex')
    if (data.length !== report.size || hash !== expectedHash) throw new Error(`Downloaded bytes differ: expected ${report.size}, received ${data.length}`)
    console.log(JSON.stringify({ phase: 'verified', bytes: data.length, sha256: hash }))
    shell('shell', 'rm', path)
  }
} finally {
  ws.close()
}
