import { afterEach, describe, expect, it, vi } from 'vitest'
import { isNativeDesktopHost } from './native-desktop'

afterEach(() => {
  delete window.__LEARNGRAPH_DESKTOP__
  vi.unstubAllEnvs()
})

describe('native desktop auth boundary', () => {
  it('recognizes desktop builds before any deployment request', () => {
    vi.stubEnv('MODE', 'desktop')
    expect(isNativeDesktopHost()).toBe(true)
  })

  it('recognizes a host-injected marker in a shared web build', () => {
    vi.stubEnv('MODE', 'production')
    window.__LEARNGRAPH_DESKTOP__ = true
    expect(isNativeDesktopHost()).toBe(true)
  })

  it('keeps a web build on loopback with stored desktop values in web auth', () => {
    vi.stubEnv('MODE', 'production')
    window.__LEARNGRAPH_DESKTOP__ = false
    localStorage.setItem('learngraph.deployment_profile', 'personal_desktop')
    localStorage.setItem('learngraph.workspace_id', 'admin-workspace')
    expect(isNativeDesktopHost()).toBe(false)
  })
})
