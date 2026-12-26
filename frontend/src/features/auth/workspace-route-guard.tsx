import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useRef, useState, type ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import { Navigate, useLocation, useParams } from "react-router-dom";

import { listWorkspaces } from "@/api/auth";
import { useAuth } from "./auth-context-value";

export function RouteLoading() {
  useUiLocale();
  return <main aria-live="polite" className="grid min-h-svh place-items-center bg-background"><div className="flex items-center gap-2 text-sm text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />{translateUi("正在载入工作区…", "Loading workspace…")}</div></main>
}

/**
 * Keeps the workspace named in the URL and the signed-in account's active
 * workspace in sync.
 *
 * Denial is recorded as *which* workspace was refused, never as a boolean flag.
 * The fallback is derived from the active workspace, so once the app sits on
 * `/w/<active>/chat/new` a boolean denial would keep rendering a `<Navigate>` aimed
 * at the URL it is already on: React Router still replaces the entry, the guard
 * re-renders, and the page stays empty with no error and nothing left to
 * re-render it (only a refresh resets the guard). A workspace id is
 * self-invalidating instead — a refused workspace is by definition not the
 * active one, so a URL that names the active workspace can never stay blank.
 */
export function WorkspaceRouteGuard({ children }: { children: ReactNode }) {
  const { userId, workspaceId: activeWorkspaceId, setWorkspaceId } = useAuth();
  const { workspaceId = "" } = useParams();
  const location = useLocation();
  const [deniedWorkspaceId, setDeniedWorkspaceId] = useState<string | null>(null);
  const selectWorkspaceRef = useRef(setWorkspaceId);

  // Profile/permission hydration changes the callback without changing the
  // requested workspace. Keep the latest callback without restarting selection.
  useEffect(() => {
    selectWorkspaceRef.current = setWorkspaceId;
  }, [setWorkspaceId]);

  useEffect(() => {
    setDeniedWorkspaceId(null);
    if (!workspaceId || workspaceId === activeWorkspaceId) return;
    let cancelled = false;
    // A bookmark or another account's URL can name an inaccessible workspace
    // (including demo-workspace). Check membership before issuing a select
    // request, so a stale link does not produce an avoidable 403.
    void listWorkspaces()
      .then(async (workspaces) => {
        if (cancelled) return;
        if (!workspaces.some((workspace) => workspace.id === workspaceId)) {
          setDeniedWorkspaceId(workspaceId);
          return;
        }
        await selectWorkspaceRef.current(workspaceId);
      })
      .catch(() => {
        if (!cancelled) setDeniedWorkspaceId(workspaceId);
      });
    return () => {
      cancelled = true;
    };
  }, [activeWorkspaceId, userId, workspaceId]);

  // Only a workspace this account cannot select can stay denied; a refusal for
  // the active workspace is stale by definition and must not block rendering.
  const denied =
    Boolean(workspaceId) &&
    workspaceId !== activeWorkspaceId &&
    deniedWorkspaceId === workspaceId;
  if (!workspaceId || denied) {
    const fallback = `/w/${activeWorkspaceId}/chat/new`;
    // Never redirect to the URL we are already on: that renders nothing, and
    // nothing is left to re-render it.
    return location.pathname === fallback ? <RouteLoading /> : <Navigate replace to={fallback} />;
  }
  if (workspaceId !== activeWorkspaceId) return <RouteLoading />;
  return children;
}
