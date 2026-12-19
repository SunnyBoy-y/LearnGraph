import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Suspense } from 'react'
import { act, render } from '@testing-library/react'
import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vitest'

import { DesktopWorkspaceReady } from '@/components/shared/desktop-workspace-ready'

const runners = [
  ['macOS', 'desktop/macos/Runner/MainFlutterWindow.swift', /private static let readyScript = """([\s\S]*?)"""/],
  ['Windows', 'desktop/windows/runner/workspace_view.cpp', /LR"JS\(([\s\S]*?)\)JS"/],
] as const

describe.each(runners)('%s desktop startup bridge', (_platform, path, pattern) => {
  const source = readFileSync(resolve('..', path), 'utf8').match(pattern)![1]

  async function page(run: (page: JSDOM, messages: string[]) => Promise<void>) {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://127.0.0.1:18762/', runScripts: 'outside-only',
    })
    const messages: string[] = []
    const postMessage = (value: string) => messages.push(value)
    Object.assign(dom.window, {
      chrome: { webview: { postMessage } },
      webkit: { messageHandlers: { learngraph: { postMessage } } },
    })
    dom.window.eval(source)
    try { await run(dom, messages) } finally { dom.window.close() }
  }

  it('waits through the real route loading placeholder for explicit workspace readiness', () => page(async ({ window }, messages) => {
    window.document.getElementById('root')!.innerHTML = '<main><svg></svg>正在载入工作区…</main>'
    await new Promise(resolve => window.setTimeout(resolve, 0))
    expect(messages).toEqual([])
    window.document.documentElement.dataset.desktopWorkspace = 'ready'
    await new Promise(resolve => window.setTimeout(resolve, 0))
    expect(messages).toEqual(['lg:mounted'])
    window.document.documentElement.dataset.desktopWorkspace = 'ready'
    await new Promise(resolve => window.setTimeout(resolve, 0))
    expect(messages).toEqual(['lg:mounted'])
  }))

  it('reports a caught route chunk failure instead of accepting the error page as ready', () => page(async ({ window }, messages) => {
    window.document.getElementById('root')!.innerHTML = '<main data-desktop-startup-error="asset"><button>重新加载页面</button></main>'
    await new Promise(resolve => window.setTimeout(resolve, 0))
    expect(messages).toEqual(['lg:asset-error'])
  }))

  it('reports a caught render failure without needing an uncaught window error', () => page(async ({ window }, messages) => {
    window.document.getElementById('root')!.innerHTML = '<main data-desktop-startup-error="script"><button>重新读取页面</button></main>'
    await new Promise(resolve => window.setTimeout(resolve, 0))
    expect(messages).toEqual(['lg:script-error'])
  }))

  it('detects an unhandled initialization rejection after the loading placeholder', () => page(async ({ window }, messages) => {
    window.document.getElementById('root')!.innerHTML = '<main><svg></svg>正在载入工作区…</main>'
    await new Promise(resolve => window.setTimeout(resolve, 0))
    window.dispatchEvent(new window.Event('unhandledrejection'))
    await new Promise(resolve => window.setTimeout(resolve, 1600))
    expect(messages).toEqual(['lg:script-error'])
  }))

  it('reports an entry module resource failure immediately', () => page(async ({ window }, messages) => {
    const script = window.document.createElement('script')
    script.type = 'module'
    window.document.head.append(script)
    script.dispatchEvent(new window.Event('error'))
    expect(messages).toEqual(['lg:asset-error'])
    window.document.documentElement.dataset.desktopWorkspace = 'ready'
    await new Promise(resolve => window.setTimeout(resolve, 0))
    expect(messages).toEqual(['lg:asset-error'])
  }))

  it('allows recovery from an early error when the real workspace mounts', () => page(async ({ window }, messages) => {
    window.dispatchEvent(new window.ErrorEvent('error', { message: 'Recoverable initialization error' }))
    window.document.documentElement.dataset.desktopWorkspace = 'ready'
    await new Promise(resolve => window.setTimeout(resolve, 1600))
    expect(messages).toEqual(['lg:mounted'])
  }))

  it('ignores startup listeners once the workspace has mounted', () => page(async ({ window }, messages) => {
    window.document.documentElement.dataset.desktopWorkspace = 'ready'
    await new Promise(resolve => window.setTimeout(resolve, 0))
    window.document.body.innerHTML = '<main data-desktop-startup-error="script">Later error</main>'
    window.dispatchEvent(new window.ErrorEvent('error', { message: 'Later error' }))
    await new Promise(resolve => window.setTimeout(resolve, 1600))
    expect(messages).toEqual(['lg:mounted'])
  }))
})

describe('workspace readiness lifecycle', () => {
  it('publishes readiness only after the route leaves Suspense and clears it on unmount', async () => {
    let resolveRoute!: () => void
    let ready = false
    const pending = new Promise<void>(resolve => { resolveRoute = () => { ready = true; resolve() } })
    function Route() { if (!ready) throw pending; return <button>发送</button> }
    const event = vi.fn()
    window.addEventListener('learngraph:workspace-ready', event)
    const view = render(<Suspense fallback={<main>正在载入工作区…</main>}>
      <DesktopWorkspaceReady><Route /></DesktopWorkspaceReady>
    </Suspense>)
    expect(document.documentElement.dataset.desktopWorkspace).toBeUndefined()
    expect(event).not.toHaveBeenCalled()
    await act(async () => { resolveRoute(); await pending })
    expect(document.documentElement.dataset.desktopWorkspace).toBe('ready')
    expect(event).toHaveBeenCalledOnce()
    view.unmount()
    expect(document.documentElement.dataset.desktopWorkspace).toBeUndefined()
    window.removeEventListener('learngraph:workspace-ready', event)
  })
})
