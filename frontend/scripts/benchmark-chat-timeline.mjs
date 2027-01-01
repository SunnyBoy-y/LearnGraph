// Run from frontend with Playwright resolvable via npm or NODE_PATH.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { build } from 'esbuild'

const { chromium } = createRequire(import.meta.url)('playwright')
const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export { ApiClient } from '@/api/client'
      export { ConditionalSessionTimeline } from '@/lib/session-timeline-sync'
      export { applyStreamUpdates } from '@/features/chat/chat-stream-updates'`,
  },
  alias: { '@': resolve('src') },
  bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'timelineBench',
  minify: true, loader: { '.css': 'empty' },
  define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
})
const browser = await chromium.launch({ headless: true, channel: process.env.LEARNGRAPH_BENCH_BROWSER || 'msedge' })
try {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => route.fulfill({ body: '<!doctype html>', contentType: 'text/html' }))
  await page.goto('http://127.0.0.1/')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  const cdp = await page.context().newCDPSession(page)
  async function heap() {
    await cdp.send('HeapProfiler.collectGarbage')
    return (await cdp.send('Runtime.getHeapUsage')).usedSize
  }
  const timeline = await page.evaluateHandle(() => {
    const { ApiClient, ConditionalSessionTimeline } = window.timelineBench
    const client = new ApiClient({
      baseUrl: 'https://fixture.invalid/api/v1',
      fetch: async (url, request) => {
        if (request.headers.has('If-None-Match')) return new Response(null, { status: 304 })
        const items = Array.from({ length: 50 }, (_, i) => ({ id: String(i), content: url + i + 'x'.repeat(63800) }))
        return new Response(JSON.stringify({ items, total_count: 50, has_more_before: false, oldest_id: '0', newest_id: '49' }),
          { headers: { ETag: '"fixture"' } })
      },
    })
    return new ConditionalSessionTimeline(client, () => 'workspace')
  })
  const baseline = await heap()
  const heapMiB = async () => Number(((await heap() - baseline) / 1048576).toFixed(1))
  for (const [start, end] of [[0, 8], [8, 32], [32, 64]]) {
    await timeline.evaluate(async (reader, [from, to]) => {
      for (let i = from; i < to; i++) {
        const id = `session${i}`
        const first = await reader.read(id, 50)
        const cached = await reader.read(id, 50, undefined, first.items)
        if (cached.items !== first.items || !cached.items[0].content.includes(`/${id}/`)) throw Error('Wrong page after 304')
      }
    }, [start, end])
    console.log({ sessions: end, heapMiB: await heapMiB() })
  }
  await timeline.dispose()
  console.log({ releasedHeapMiB: await heapMiB() })
  const samples = await page.evaluate(async () => {
    const { ConditionalSessionTimeline, applyStreamUpdates } = window.timelineBench
    async function medianMs(run, repeats) {
      const durations = []
      await run()
      for (let i = 0; i < 21; i++) {
        const start = performance.now()
        for (let j = 0; j < repeats; j++) await run()
        durations.push((performance.now() - start) / repeats)
      }
      return Number(durations.sort((a, b) => a - b)[10].toFixed(3))
    }
    const results = []
    for (const size of [148, 3000, 3250]) {
      const rows = Array.from({ length: size }, (_, i) => ({ id: String(i) }))
      let downloads = 0
      const reader = new ConditionalSessionTimeline({
        async getConditional(_path, tag, { query }) {
          if (tag) return { notModified: true }
          downloads++
          const end = Number(query.before_id ?? size), start = Math.max(end - 50, 0)
          return { etag: `p${end}`, bodyChars: 38000,
            data: { items: rows.slice(start, end), has_more_before: start > 0, total_count: size } }
        },
      }, () => 'workspace')
      const sync = () => reader.read('s', 50, undefined, rows)
      await sync()
      downloads = 0
      const current = await sync()
      if (current.items.length !== size || current.items.some((row, i) => row.id !== String(i))) throw Error('History changed')
      const retransfers = downloads
      results.push({ messages: size, retransfers, medianMs: await medianMs(sync, size === 148 ? 100 : 3) })
    }
    for (const [size, count] of [[500, 32], [2000, 500]]) {
      const parts = Array.from({ length: size }, (_, i) => ({ id: String(i), type: 'reasoning_content', status: 'streaming', content: '' }))
      const updates = Array.from({ length: count }, (_, i) => ({ type: 'part.delta',
        part: { id: String(size - 1 - i % 3), type: 'reasoning_content', status: 'streaming', content_delta: 'x' } }))
      const replay = () => applyStreamUpdates({ parts }, updates)
      const output = replay()
      if (output.parts.map(p => p.content).join('').length !== count || parts.some(p => p.content)) throw Error('Replay changed')
      results.push({ parts: size, updates: count, medianMs: await medianMs(replay, 10) })
    }
    return results
  })
  console.log(samples)
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
