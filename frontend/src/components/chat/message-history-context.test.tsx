import { render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MagicCardHost } from './magic-card-host'
import { SandboxArtifact } from './sandbox-artifact'
import { UnifiedArtifactCard } from './unified-artifact-card'
import { SandboxedHtmlFrame } from '@/components/resources/sandboxed-html-frame'
import { MessageHistoryContext } from './message-history-context'
import { createSandboxRuntimeBridge } from '@/lib/sandbox-runtime-bridge'
import { createSubappChannel } from '@/lib/subapp-bridge'

vi.mock('@/lib/sandbox-runtime-bridge', () => ({
  createSandboxRuntimeBridge: vi.fn(() => ({ destroy: vi.fn() })),
}))
vi.mock('@/lib/subapp-bridge', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/subapp-bridge')>(),
  createSubappChannel: vi.fn(() => ({ destroy: vi.fn(), handleIframeLoad: vi.fn() })),
}))

const data = { title: 'History canvas', preview_html: '<h1>Saved canvas</h1>', mime_type: 'text/html', path: 'canvas.html' }
const hosts = [
  { name: 'magic card', element: (extra = {}) => <MagicCardHost data={{ ...data, ...extra }} /> },
  { name: 'sandbox artifact', element: (extra = {}) => <SandboxArtifact data={{ ...data, ...extra }} /> },
  { name: 'unified HTML artifact', element: (extra = {}) => <UnifiedArtifactCard part={{ id: 'html', type: 'sandbox_artifact', status: 'completed', data: { ...data, ...extra } }} /> },
]

describe('historical canvas host isolation', () => {
  beforeEach(() => vi.clearAllMocks())

  it('keeps file HTML previews local even when their viewer requests networking', () => {
    const { container } = render(<MessageHistoryContext.Provider value>
      <SandboxedHtmlFrame html="<button>Local interaction</button>" title="Historical HTML file" network />
    </MessageHistoryContext.Provider>)
    expect(container.querySelector('iframe')).toHaveAttribute('sandbox', 'allow-scripts')
    expect(createSandboxRuntimeBridge).not.toHaveBeenCalled()
  })

  it('preserves explicitly enabled networking outside historical previews', () => {
    render(<SandboxedHtmlFrame html="<button>Local interaction</button>" title="Normal HTML file" network />)
    expect(createSandboxRuntimeBridge).toHaveBeenCalledOnce()
  })

  it.each(hosts)('$name keeps the preview but never restarts a subapp or network relay', ({ element }) => {
    const { container } = render(<MessageHistoryContext.Provider value>
      {element({ artifact_version_id: 'old-version', subapp_mode: true })}
    </MessageHistoryContext.Provider>)
    expect(container.querySelector('iframe')).not.toBeNull()
    expect(createSubappChannel).not.toHaveBeenCalled()
    expect(createSandboxRuntimeBridge).not.toHaveBeenCalled()
  })

  it.each(hosts)('$name preserves the existing normal-chat runtime by default', ({ element }) => {
    const { container } = render(element())
    expect(container.querySelector('iframe')).not.toBeNull()
    expect(createSandboxRuntimeBridge).toHaveBeenCalledOnce()
  })
})
