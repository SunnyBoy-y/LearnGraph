import { useLayoutEffect, type ReactNode } from 'react'

/** Commit inside the route's Suspense boundary, after its real content mounts. */
export function DesktopWorkspaceReady({ children }: { children: ReactNode }) {
  useLayoutEffect(() => {
    document.documentElement.dataset.desktopWorkspace = 'ready'
    window.dispatchEvent(new Event('learngraph:workspace-ready'))
    return () => { delete document.documentElement.dataset.desktopWorkspace }
  }, [])
  return children
}
