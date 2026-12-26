import { isNativeDesktopHost } from '@/lib/native-desktop'
import type { AuthSession } from '@/types/auth'
import { authStore } from './auth-store'

/** Restore compatibility values; the native cookie, not this token, identifies the user. */
export async function restoreDesktopSession(signal?: AbortSignal): Promise<AuthSession> {
  if (!isNativeDesktopHost()) throw new Error('Native desktop host required')

  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  const timer = setTimeout(abort, 15_000)
  try {
    // Bypass ApiClient: this host endpoint needs only the native cookie,
    // even when browser bearer/workspace values are stale or absent.
    const response = await fetch('/__desktop/session', {
      method: 'GET', credentials: 'same-origin', cache: 'no-store',
      redirect: 'error', signal: controller.signal,
    })
    if (!response.ok) throw new Error('Desktop session unavailable')
    const values: unknown = await response.json()
    if (!values || typeof values !== 'object' || Array.isArray(values) ||
        !Object.values(values).every(value => typeof value === 'string')) {
      throw new Error('Invalid desktop session')
    }
    const storage = values as Record<string, string>
    const accessToken = storage['learngraph.access_token']
    const workspaceId = storage['learngraph.workspace_id']
    const userId = storage['learngraph.user_id']
    if (!accessToken || !workspaceId || !userId) throw new Error('Incomplete desktop session')
    const session: AuthSession = {
      accessToken, workspaceId, userId,
      username: storage['learngraph.username'],
      displayName: storage['learngraph.display_name'],
      avatarUrl: storage['learngraph.avatar_url'] || null,
      sessionId: storage['learngraph.session_id'],
      mustChangePassword: false,
    }
    // A cancelled startup must never overwrite a later attempt's identity.
    if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
    authStore.setSession(session)
    return session
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}
