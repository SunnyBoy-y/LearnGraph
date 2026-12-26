import type { ReactNode } from 'react'
import { LoaderCircle } from 'lucide-react'
import { Navigate, useLocation } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/lib/i18n'
import { isNativeDesktopHost } from '@/lib/native-desktop'
import { useAuth } from './auth-context-value'

export function DesktopSessionStartup({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  const { tx } = useI18n()
  return <main className="grid min-h-svh place-items-center bg-background p-6"
    data-desktop-startup-error={failed ? 'session' : undefined}>
    {failed ? <section role="alert" className="max-w-lg space-y-4">
      <h1 className="text-xl font-semibold">{tx('本机工作区暂时无法打开', 'Local workspace unavailable')}</h1>
      <p>{tx('无法读取桌面端的本机身份。请重试；如果仍然失败，请重新启动桌面端。', 'Could not restore the local desktop identity. Retry, or restart the desktop app if the problem persists.')}</p>
      <Button onClick={onRetry}>{tx('重试', 'Retry')}</Button>
    </section> : <div aria-live="polite" className="flex items-center gap-2 text-sm text-muted-foreground">
      <LoaderCircle className="size-4 animate-spin" />
      {tx('正在打开本机工作区…', 'Opening local workspace…')}
    </div>}
  </main>
}

/** Keep bookmarks and manually entered account URLs away from native account UI. */
export function NativeDesktopAuthRoutes({ children }: { children: ReactNode }) {
  const auth = useAuth()
  const location = useLocation()
  if (!isNativeDesktopHost()) return children

  let pathname = location.pathname
  try { pathname = decodeURIComponent(pathname) } catch { /* Leave malformed URLs to the normal 404. */ }
  const accountRoute = /^\/(?:auth|login|logout|register)(?:\/|$)/i.test(pathname)
  const accountSettings = /^\/w\/[^/]+\/settings\/(?:account|workspace|access|audit|session-sharing|sharing|session-shares)(?:\/|$)/i.test(pathname)
  if (accountRoute || accountSettings) {
    return <Navigate replace to={'/w/' + auth.workspaceId + '/' + (accountSettings ? 'settings/general' : 'chat/new')} />
  }
  return children
}
