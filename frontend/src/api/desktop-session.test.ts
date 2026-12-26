import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authStore } from './auth-store'
import { restoreDesktopSession } from './desktop-session'

const values = {
  'learngraph.access_token': 'compatibility-token',
  'learngraph.workspace_id': 'local-workspace',
  'learngraph.user_id': 'local-user',
  'learngraph.username': 'local',
  'learngraph.display_name': 'Local profile',
  'learngraph.session_id': 'process-session',
  'learngraph.must_change_password': 'false',
}
const response = (body: unknown = values) => new Response(JSON.stringify(body), {
  headers: { 'Content-Type': 'application/json' },
})

beforeEach(() => { window.__LEARNGRAPH_DESKTOP__ = true })
afterEach(() => {
  delete window.__LEARNGRAPH_DESKTOP__
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('native session restoration', () => {
  it('restores empty storage from the cookie-protected host, without bearer or workspace headers', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response())
    vi.stubGlobal('fetch', fetcher)
    await expect(restoreDesktopSession()).resolves.toMatchObject({
      accessToken: 'compatibility-token', workspaceId: 'local-workspace',
      userId: 'local-user', sessionId: 'process-session', mustChangePassword: false,
    })
    expect(fetcher).toHaveBeenCalledWith('/__desktop/session', expect.objectContaining({
      method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    }))
    expect(fetcher.mock.calls[0]![1]?.headers).toBeUndefined()
    for (const [key, value] of Object.entries(values)) {
      expect(sessionStorage.getItem(key)).toBe(value)
      expect(localStorage.getItem(key)).toBe(value)
    }
  })

  it('replaces a stale browser identity with the fixed host identity', async () => {
    authStore.setSession({ accessToken: 'revoked', workspaceId: 'other', userId: 'other', mustChangePassword: true })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()))
    await restoreDesktopSession()
    expect(authStore.getSession()).toMatchObject({ accessToken: 'compatibility-token', workspaceId: 'local-workspace', userId: 'local-user', mustChangePassword: false })
  })

  it('works with rejected browser storage writes using the shared memory store', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage disabled') })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()))
    await restoreDesktopSession()
    expect(authStore.getSession()?.workspaceId).toBe('local-workspace')
  })

  it.each([null, [], {}, { ...values, 'learngraph.access_token': '' },
    { ...values, 'learngraph.workspace_id': '' }, { ...values, 'learngraph.user_id': '' },
    { ...values, 'learngraph.access_token': 42 },
  ])('rejects malformed host data without writing a partial identity: %j', async body => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(body)))
    await expect(restoreDesktopSession()).rejects.toThrow(/desktop session/)
    expect(authStore.getSession()).toBeNull()
  })

  it('surfaces a host rejection without clearing an existing store', async () => {
    authStore.setSession({ accessToken: 'old', workspaceId: 'local-workspace' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })))
    await expect(restoreDesktopSession()).rejects.toThrow('Desktop session unavailable')
    expect(authStore.getAccessToken()).toBe('old')
  })

  it('never writes from a cancelled attempt even if its fetch resolves late', async () => {
    let resolve!: (value: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(done => { resolve = done })))
    const controller = new AbortController()
    const pending = restoreDesktopSession(controller.signal)
    controller.abort()
    authStore.setSession({ accessToken: 'newer', workspaceId: 'local-workspace' })
    resolve(response())
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(authStore.getAccessToken()).toBe('newer')
  })

  it('times out a stalled host request so startup can offer retry', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn((_url, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    })))
    const assertion = expect(restoreDesktopSession()).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(15_000)
    await assertion
  })

  it('never calls the desktop endpoint from an ordinary web build', async () => {
    delete window.__LEARNGRAPH_DESKTOP__
    vi.stubEnv('MODE', 'production')
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    await expect(restoreDesktopSession()).rejects.toThrow('Native desktop host required')
    expect(fetcher).not.toHaveBeenCalled()
  })
})
