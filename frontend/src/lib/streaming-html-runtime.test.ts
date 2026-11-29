import { describe, expect, it } from 'vitest'

import {
  extractCommitPayloadFromHtml,
  streamingHtmlShellDocument,
} from './streaming-html-runtime'

describe('streaming-html-runtime', () => {
  it('builds a persistent CSP-hardened streaming iframe shell with LearnGraph base tokens', () => {
    const doc = streamingHtmlShellDocument({
      measureArtifact: true,
      transparentBackground: true,
      initialTheme: {
        dark: true,
        vars: {
          '--background': '#141417',
          '--foreground': '#f4f4f5',
          '--border': '#2e2e36',
        },
      },
    })

    expect(doc).toContain('Content-Security-Policy')
    expect(doc).toContain("connect-src 'none'")
    expect(doc).toContain('class="dark"')
    expect(doc).toContain('--border:#2e2e36')
    expect(doc).toContain('id="lg-stream-root"')
    expect(doc).toContain('html.stream.update')
    expect(doc).toContain('html.stream.patch')
    expect(doc).toContain('html.stream.commit')
    expect(doc).toContain('lg.artifact-size')
  })

  it('extracts styles, sanitized body html, and inline scripts for in-place commit', () => {
    const payload = extractCommitPayloadFromHtml(`
      <!doctype html>
      <html>
        <head><style>.card { border: 1px solid var(--border); }</style></head>
        <body class="demo">
          <div class="card"><h3>学习计划</h3><iframe src="https://evil.example"></iframe></div>
          <script>window.__ready = true;</script>
          <script src="https://cdn.example/remote.js"></script>
        </body>
      </html>
    `)

    expect(payload.styles).toContain('.card { border: 1px solid var(--border); }')
    expect(payload.bodyClass).toBe('demo')
    expect(payload.bodyHtml).toContain('<h3>学习计划</h3>')
    expect(payload.bodyHtml).not.toContain('<iframe')
    expect(payload.bodyHtml).not.toContain('<script')
    expect(payload.scripts).toHaveLength(1)
    expect(payload.scripts[0].code).toContain('window.__ready = true;')
  })
})
