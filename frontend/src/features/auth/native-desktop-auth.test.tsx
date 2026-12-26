import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as authApi from '@/api/auth'
import { authStore } from '@/api/auth-store'
import { getCurrentUser } from '@/api/control'
import * as authCache from '@/lib/auth-query-cache'
import type { CurrentUser } from '@/types/control'
import { AuthProvider, RequireAuth } from './auth-context'
import { useAuth, type AuthContextValue } from './auth-context-value'
import { NativeDesktopAuthRoutes } from './native-desktop-auth'

vi.mock('@/api/control', () => ({ getCurrentUser: vi.fn() }))
vi.mock('@/api/auth', () => ({
  listWorkspaces: vi.fn(), selectWorkspace: vi.fn(), login: vi.fn(), demoLogin: vi.fn(),
  register: vi.fn(), logout: vi.fn(), changePassword: vi.fn(), deleteAccount: vi.fn(),
}))

const storageValues = {
  'learngraph.access_token': 'local-compatibility', 'learngraph.workspace_id': 'local-workspace',
  'learngraph.user_id': 'local-user', 'learngraph.username': 'local',
  'learngraph.display_name': 'Local profile', 'learngraph.session_id': 'process-session',
  'learngraph.must_change_password': 'false',
}
const serverUser: CurrentUser = {
  id: 'local-user', tenant_id: 'local-tenant', username: 'local', email: null,
  display_name: 'Local profile', avatar_url: null, status: 'active', is_system_admin: true,
  // A legacy flag must not send the fixed desktop identity into password UI.
  must_change_password: true, session_id: 'process-session',
}
const sessionResponse = () => new Response(JSON.stringify(storageValues), { headers: { 'Content-Type': 'application/json' } })
const forbiddenPage = vi.fn(() => <p>Account page</p>)
let latestAuth: AuthContextValue

function LocalWorkspace() {
  latestAuth = useAuth()
  const location = useLocation()
  return <output data-testid="local-workspace">{String(latestAuth.authenticated)}|{latestAuth.userId}|{latestAuth.workspaceId}|{location.pathname}</output>
}

function renderSession(path = '/w/local-workspace/chat/new', strict = false) {
  const ForbiddenPage = forbiddenPage
  const content = <MemoryRouter initialEntries={[path]}><AuthProvider><NativeDesktopAuthRoutes><Routes>
    <Route path="/w/:workspaceId/chat/new" element={<RequireAuth><LocalWorkspace /></RequireAuth>} />
    <Route path="/w/:workspaceId/settings/general" element={<RequireAuth><LocalWorkspace /></RequireAuth>} />
    <Route path="*" element={<ForbiddenPage />} />
  </Routes></NativeDesktopAuthRoutes></AuthProvider></MemoryRouter>
  return render(strict ? <StrictMode>{content}</StrictMode> : content)
}

beforeEach(() => {
  window.__LEARNGRAPH_DESKTOP__ = true
  forbiddenPage.mockClear()
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async () => sessionResponse()))
  vi.mocked(authApi.listWorkspaces).mockResolvedValue([])
  vi.mocked(getCurrentUser).mockResolvedValue(serverUser)
})
afterEach(() => {
  delete window.__LEARNGRAPH_DESKTOP__
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('native desktop startup and account boundaries', () => {
  it('restores empty storage before mounting a deep-linked workspace, including StrictMode', async () => {
    renderSession('/w/local-workspace/chat/new', true)
    expect(screen.queryByTestId('local-workspace')).not.toBeInTheDocument()
    expect(forbiddenPage).not.toHaveBeenCalled()
    expect(authApi.listWorkspaces).not.toHaveBeenCalled()
    expect(getCurrentUser).not.toHaveBeenCalled()
    expect(await screen.findByTestId('local-workspace')).toHaveTextContent('true|local-user|local-workspace|/w/local-workspace/chat/new')
    expect(authStore.getAccessToken()).toBe('local-compatibility')
    await waitFor(() => expect(getCurrentUser).toHaveBeenCalled())
    expect(latestAuth.mustChangePassword).toBe(false)
    expect(forbiddenPage).not.toHaveBeenCalled()
  })

  it('shows a startup error and recovers through retry without rendering login', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(sessionResponse())
    renderSession('/auth/login')
    expect(await screen.findByRole('alert')).toHaveTextContent('本机工作区暂时无法打开')
    expect(document.querySelector('[data-desktop-startup-error="session"]')).toBeInTheDocument()
    expect(getCurrentUser).not.toHaveBeenCalled()
    expect(forbiddenPage).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByTestId('local-workspace')).toHaveTextContent('/w/local-workspace/chat/new')
    expect(document.querySelector('[data-desktop-startup-error]')).not.toBeInTheDocument()
    expect(forbiddenPage).not.toHaveBeenCalled()
  })

  it.each(['/auth/login', '/auth/register', '/auth/logout', '/auth/change-password', '/auth/sessions', '/login', '/logout', '/register', '/%61uth/login'])(
    'redirects native auth route %s before account UI mounts', async path => {
      renderSession(path)
      expect(await screen.findByTestId('local-workspace')).toHaveTextContent('/w/local-workspace/chat/new')
      expect(forbiddenPage).not.toHaveBeenCalled()
    },
  )

  it.each(['account', 'workspace', 'access', 'audit', 'session-sharing', 'sharing', 'session-shares', '%61ccount'])(
    'redirects native settings/%s to General before security/collaboration UI mounts', async page => {
      renderSession('/w/old-workspace/settings/' + page + '?tab=sessions')
      expect(await screen.findByTestId('local-workspace')).toHaveTextContent('/w/local-workspace/settings/general')
      expect(forbiddenPage).not.toHaveBeenCalled()
    },
  )

  it('keeps the restored workspace after a stale-token focus heartbeat fails', async () => {
    renderSession()
    await screen.findByTestId('local-workspace')
    await waitFor(() => expect(getCurrentUser).toHaveBeenCalledTimes(1))
    authStore.setAccessToken('expired')
    vi.mocked(getCurrentUser).mockRejectedValue({ status: 401 })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(getCurrentUser).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('local-workspace')).toHaveTextContent('true|local-user|local-workspace')
    expect(authStore.getWorkspaceId()).toBe('local-workspace')
    expect(forbiddenPage).not.toHaveBeenCalled()
  })

  it('rejects account and workspace-switch actions before any account API or cache mutation', async () => {
    renderSession()
    await screen.findByTestId('local-workspace')
    const clear = vi.spyOn(authCache, 'clearAuthenticatedClientState')
    const actions = [
      () => latestAuth.login('other', 'password'), () => latestAuth.demoLogin(),
      () => latestAuth.register({ username: 'other', display_name: 'Other', password: 'password' }),
      () => latestAuth.changePassword('old', 'new'), () => latestAuth.deleteAccount('password', 'DELETE'),
      () => latestAuth.logout(), () => latestAuth.setWorkspaceId('other-workspace'),
    ]
    for (const action of actions) await expect(action()).rejects.toThrow('fixed local identity')
    expect(clear).not.toHaveBeenCalled()
    for (const action of [authApi.login, authApi.demoLogin, authApi.register, authApi.logout, authApi.changePassword, authApi.deleteAccount, authApi.selectWorkspace]) {
      expect(action).not.toHaveBeenCalled()
    }
    expect(authStore.getSession()).toMatchObject({ accessToken: 'local-compatibility', workspaceId: 'local-workspace' })
  })

  it('leaves web login routing and storage untouched without contacting the host', () => {
    delete window.__LEARNGRAPH_DESKTOP__
    vi.stubEnv('MODE', 'production')
    renderSession('/auth/login')
    expect(screen.getByText('Account page')).toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
    expect(authStore.getSession()).toBeNull()
  })

  it('still sends an unauthenticated web deep link to login', async () => {
    delete window.__LEARNGRAPH_DESKTOP__
    vi.stubEnv('MODE', 'production')
    renderSession()
    expect(await screen.findByText('Account page')).toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })
})
