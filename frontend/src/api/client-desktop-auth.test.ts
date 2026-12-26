import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as authCache from '@/lib/auth-query-cache'
import * as selectionHistory from '@/features/chat/selection-explanation'
import * as questionChoices from '@/lib/question-choice-state'
import { authStore } from './auth-store'
import { ApiClient } from './client'

const originalWindow = window
const replace = vi.fn()

beforeEach(() => {
  vi.stubEnv('MODE', 'production')
  vi.stubGlobal('window', {
    sessionStorage: originalWindow.sessionStorage, localStorage: originalWindow.localStorage,
    addEventListener: originalWindow.addEventListener.bind(originalWindow),
    removeEventListener: originalWindow.removeEventListener.bind(originalWindow),
    dispatchEvent: originalWindow.dispatchEvent.bind(originalWindow),
    location: { pathname: '/w/local-workspace/chat/new', replace },
    __LEARNGRAPH_DESKTOP__: true,
  })
  vi.spyOn(authCache, 'clearAuthenticatedClientState').mockResolvedValue()
  vi.spyOn(selectionHistory, 'clearSelectionExplanations').mockImplementation(() => undefined)
  vi.spyOn(questionChoices, 'clearQuestionChoiceState').mockImplementation(() => undefined)
  replace.mockClear()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function unauthorizedClient() {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({
    error: { code: 'unauthorized', message: 'expired or revoked' },
  }), { status: 401, headers: { 'Content-Type': 'application/json' } }))
  return { fetcher, client: new ApiClient({ fetch: fetcher }) }
}

describe('401 identity handling', () => {
  it.each(['expired', 'revoked', null])('keeps native identity and caches with bearer %s', async token => {
    authStore.setSession({ accessToken: token ?? 'compatibility', workspaceId: 'local-workspace', userId: 'local-user' })
    if (token === null) authStore.setAccessToken(null)
    const { client, fetcher } = unauthorizedClient()
    await expect(client.get('/auth/me')).rejects.toMatchObject({ status: 401 })
    expect(authStore.getAccessToken()).toBe(token)
    expect(authStore.getWorkspaceId()).toBe('local-workspace')
    expect(authCache.clearAuthenticatedClientState).not.toHaveBeenCalled()
    expect(selectionHistory.clearSelectionExplanations).not.toHaveBeenCalled()
    expect(questionChoices.clearQuestionChoiceState).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('protects desktop builds before the host marker is present', async () => {
    vi.stubEnv('MODE', 'desktop')
    delete window.__LEARNGRAPH_DESKTOP__
    authStore.setSession({ accessToken: 'expired', workspaceId: 'local-workspace' })
    const { client } = unauthorizedClient()
    await expect(client.get('/auth/me')).rejects.toMatchObject({ status: 401 })
    expect(authStore.getAccessToken()).toBe('expired')
    expect(replace).not.toHaveBeenCalled()
  })

  it('still clears and redirects an expired web/Docker session', async () => {
    delete window.__LEARNGRAPH_DESKTOP__
    authStore.setSession({ accessToken: 'expired', workspaceId: 'docker-workspace' })
    const { client, fetcher } = unauthorizedClient()
    await expect(client.get('/auth/me')).rejects.toMatchObject({ status: 401 })
    expect(authStore.getSession()).toBeNull()
    expect(authCache.clearAuthenticatedClientState).toHaveBeenCalledOnce()
    expect(selectionHistory.clearSelectionExplanations).toHaveBeenCalledOnce()
    expect(questionChoices.clearQuestionChoiceState).toHaveBeenCalledOnce()
    expect(replace).toHaveBeenCalledExactlyOnceWith('/auth/login?reason=session_expired')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('keeps web auth-false requests outside the expiry flow', async () => {
    delete window.__LEARNGRAPH_DESKTOP__
    authStore.setSession({ accessToken: 'valid', workspaceId: 'docker-workspace' })
    const { client } = unauthorizedClient()
    await expect(client.get('/auth/login', { auth: false })).rejects.toMatchObject({ status: 401 })
    expect(authStore.getAccessToken()).toBe('valid')
    expect(replace).not.toHaveBeenCalled()
  })
})
