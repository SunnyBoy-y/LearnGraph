import { tx as translateUi, useI18n as useUiLocale, getLocale as uiLocale } from '@/lib/i18n';
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { lazy, memo, Suspense } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useParams } from "react-router-dom";
import { ShieldCheck } from "lucide-react";
import { type SidebarProject } from "./session-sidebar-model";
import { useSessionDetail } from "@/lib/session-queries";
import { getSessionCounts } from "@/api/session-browser";
import { ActivityHeatmap } from "@/components/shared/activity-heatmap";
import { workspaceQueryKey } from "@/lib/query-keys";
import {
  consumePendingSelectionExplanation,
  selectionExplanationOpenEventName,
  type SelectionExplanationOpenDetail,
} from "@/features/chat/selection-explanation";
import { getProject, getProjectCounts } from "@/api";
import { type GoalGraphPreview, initialGoalGraphPreview } from "./workspace-graph-state";
import { GoalGraphPreviewRail, GraphWorkspaceRail, ChatGraphRail } from "./workspace-graph-rails";

const MemoryProcessRail = lazy(() => import("@/features/memory/components/memory-process-rail").then(module => ({ default: module.MemoryProcessRail })));

export function ContextRail({
  collapsed = false,
  draftFilesProjectId,
  onBack,
  drawerSwipe = "ignore",
}: {
  collapsed?: boolean;
  draftFilesProjectId?: string;
  onBack?: () => void;
  drawerSwipe?: "ignore" | "allow";
} = {}) {
  useUiLocale();
  const { pathname, search } = useLocation();
  const { workspaceId = "" } = useParams();
  const [projectContext, setProjectContext] = useState<{
    project?: SidebarProject;
    sessionId?: string;
  }>();
  const [selectionExplanation, setSelectionExplanation] =
    useState<SelectionExplanationOpenDetail | null>(null);
  const [contentMounted, setContentMounted] = useState(!collapsed);
  useEffect(() => { if (!collapsed) setContentMounted(true); }, [collapsed]);
  const railProjectCounts = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "projects", "counts"),
    queryFn: ({ signal }) => getProjectCounts(signal),
    staleTime: 30_000,
    enabled: !collapsed && !pathname.includes("/chat/") && !pathname.includes("/settings/"),
  });
  const railCounts = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "sessions", "counts"),
    queryFn: ({ signal }) => getSessionCounts({ signal }),
    staleTime: 30_000, enabled: !collapsed && !pathname.includes("/chat/") && !pathname.includes("/settings/"),
  });
  const isSettings = pathname.includes("/settings/");
  const isMemory = pathname.includes("/memory");
  const isGoalClarify = pathname.includes("/goals/new/clarify");
  const isGraph = pathname.includes("/graphs/");
  const isChat = pathname.includes("/chat/");
  const params = new URLSearchParams(search);
  const chatRouteSessionId = pathname.match(/\/chat\/([^/]+)/)?.[1];
  const sessionId = params.get("sidebarSession") ?? chatRouteSessionId;
  const goalPreviewScope = isChat
    ? `${workspaceId}:${chatRouteSessionId}${chatRouteSessionId === "new" ? `:${params.get("project") ?? "root"}` : ""}`
    : undefined;
  const [goalPreview, setGoalPreview] = useState<(GoalGraphPreview & { scopeKey: string }) | null>(null);
  useLayoutEffect(() => {
    setGoalPreview(null);
    if (!goalPreviewScope) return;
    const updatePreview = (event: Event) => {
      const detail = (event as CustomEvent<Partial<GoalGraphPreview> & { scopeKey: string }>).detail;
      if (detail?.scopeKey !== goalPreviewScope) return;
      setGoalPreview({ ...initialGoalGraphPreview, ...detail });
    };
    window.addEventListener("learngraph:goal-graph-preview", updatePreview);
    return () => window.removeEventListener("learngraph:goal-graph-preview", updatePreview);
  }, [goalPreviewScope]);
  const activeGoalPreview = goalPreview && goalPreview.scopeKey === goalPreviewScope &&
    (goalPreview.phase !== "draft" || goalPreview.graphNodes.length) ? goalPreview : null;
  const railSession = useSessionDetail(workspaceId, sessionId);
  const railProjectId = railSession.data?.project_id ?? (sessionId === "new" ? params.get("project") : undefined);
  const railProject = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "projects", "detail", railProjectId),
    queryFn: ({ signal }) => getProject(railProjectId!, signal),
    enabled: Boolean(railProjectId) && !collapsed,
    staleTime: 30_000,
  });
  const activeSession = railSession.data;
  const creationParentSessionId = activeSession?.parent_session_id ?? sessionId;
  const showActivity = [
    "/sources",
    "/evidence/",
    "/research/",
    "/practice",
  ].some((route) => pathname.includes(route));
  const items = useMemo(
    () =>
      isSettings
        ? [
            ["作用域", translateUi("仅当前工作区", "This workspace only")],
            ["密钥", translateUi("浏览器不保存明文", "No plaintext stored in the browser")],
            ["审计", translateUi("敏感操作留痕", "Sensitive actions are audited")],
            [translateUi("远程能力", "Remote capabilities"), translateUi("默认关闭", "Off by default")],
          ]
        : [
            [
              translateUi("学习项目", "Learning projects"),
              translateUi("{v0} 个活跃项目", "{v0} active projects", { v0: String(railProjectCounts.data?.active ?? "—") }),
            ],
            [
              translateUi("会话", "Conversation"),
              translateUi("{v0} 个活跃会话", "{v0} active conversations", { v0: String(railCounts.data?.active ?? "—") }),
            ],
            [
              translateUi("学习记忆", "Learning memory"),
              translateUi("{v0} 个会话已启用", "Enabled in {v0} conversations", { v0: String(railCounts.data?.memory_enabled ?? "—") }),
            ],
            [translateUi("当前范围", "Current scope"), sessionId ? translateUi("当前会话", "Current conversation") : translateUi("当前工作区", "Current workspace")],
          ],
    [isSettings, railProjectCounts.data, railCounts.data, sessionId, uiLocale()],
  );

  useEffect(() => {
    const project = railProject.data?.id === railProjectId ? railProject.data : undefined;
    setProjectContext({
      project: project
        ? {
            id: project.id,
            title: project.title,
            status: project.status,
            graphId: project.primary_graph_id ?? undefined,
            graphTitle: project.title,
            sessions: [],
          }
        : undefined,
      sessionId,
    });
  }, [railProject.data, railProjectId, sessionId]);

  useEffect(() => {
    const update = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          workspaceId?: string;
          project?: SidebarProject;
          sessionId?: string;
        }>
      ).detail;
      if (!detail || detail.workspaceId !== workspaceId) return;
      setProjectContext({
        project: detail.project,
        sessionId: detail.sessionId,
      });
    };
    window.addEventListener("learngraph:project-context", update);
    return () => {
      window.removeEventListener("learngraph:project-context", update);
    };
  }, [sessionId, workspaceId]);

  useEffect(() => {
    setSelectionExplanation(null);

    const applyDetail = (
      detail: (SelectionExplanationOpenDetail & { sessionId?: string }) | null,
    ) => {
      if (!detail) return;
      const parentSessionId = detail.parentSessionId || detail.sessionId;
      if (!parentSessionId || parentSessionId !== sessionId) return;
      if (!detail.selectedText?.trim() && !detail.recordId) return;
      setSelectionExplanation({
        ...detail,
        parentSessionId,
        sourceMessageId: detail.sourceMessageId || "",
        selectedText: detail.selectedText?.trim() || "",
      });
    };

    // Claim any open that fired while this rail was unmounted (collapsed).
    applyDetail(consumePendingSelectionExplanation(sessionId));

    const openExplanation = (event: Event) => {
      applyDetail(
        consumePendingSelectionExplanation(sessionId) ?? (event as CustomEvent<SelectionExplanationOpenDetail & {
          sessionId?: string;
        }>).detail,
      );
    };
    window.addEventListener(
      selectionExplanationOpenEventName(),
      openExplanation,
    );
    return () =>
      window.removeEventListener(
        selectionExplanationOpenEventName(),
        openExplanation,
      );
  }, [sessionId]);

  const activeProject =
    projectContext && projectContext.sessionId === sessionId
      ? projectContext.project
      : undefined;
  const effectiveDraftProjectId =
    draftFilesProjectId ??
    (sessionId === "new" && !isGoalClarify && !params.has("sidebarSession")
      ? params.get("project") || undefined
      : undefined);

  return (
    <aside
      aria-hidden={collapsed || undefined}
      className="context-rail min-h-svh bg-card px-4 py-5"
      data-rail-state={collapsed ? "collapsed" : "expanded"}
      data-drawer-swipe={drawerSwipe}
      // Collapsed rail stays mounted for CSS slide; inert keeps it out of tab order.
      inert={collapsed || undefined}
    >
      {contentMounted && ((isGoalClarify || activeGoalPreview) && !selectionExplanation ? (
        <GoalGraphPreviewRail preview={activeGoalPreview ?? initialGoalGraphPreview} />
      ) : isGraph ? (
        <GraphWorkspaceRail railVisible={!collapsed} />
      ) : isChat ? (
        <ChatGraphRail
          railVisible={!collapsed}
          draftFilesProjectId={effectiveDraftProjectId}
          autoOpenProjectFiles={Boolean(draftFilesProjectId)}
          onBack={onBack}
          selectionExplanation={selectionExplanation}
          onCloseExplanation={() => setSelectionExplanation(null)}
          creationParentSessionId={creationParentSessionId}
          project={activeProject}
          session={activeSession}
          sessionId={sessionId}
          workspaceId={workspaceId}
        />
      ) : isMemory ? (
        <Suspense fallback={<div role="status">{translateUi("正在打开导师过程…", "Opening tutor activity…")}</div>}><MemoryProcessRail workspaceId={workspaceId} /></Suspense>
      ) : showActivity ? (
        <ActivityRail />
      ) : (
        <div className="sticky top-5 space-y-5">
          <div>
            <p className="text-sm font-semibold">
              {isSettings ? translateUi("安全边界", "Security boundaries") : translateUi("当前上下文", "Current context")}
            </p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {isSettings
                ? translateUi("当前设置适用于此工作区。", "These settings apply to this workspace.")
                : translateUi("回答仅注入明确选择的资源。", "Only explicitly selected resources are included in responses.")}
            </p>
          </div>
          <dl className="space-y-3">
            {items.map(([label, value]) => (
              <div className="border-b pb-3" key={label}>
                <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                  {label}
                </dt>
                <dd className="mt-1 text-sm font-medium">{value}</dd>
              </div>
            ))}
          </dl>
          <div className="rounded-xl border bg-muted/35 p-3">
            <p className="flex items-center gap-2 text-xs font-medium">
              <ShieldCheck className="size-4 text-primary" />
              {translateUi("能力边界", "Capability boundaries")}
            </p>
            <p className="mt-2 text-xs leading-5 text-muted-foreground">
              {translateUi("可以在回答中查看模型与搜索结果的来源。", "Model and search sources are available in responses.")}
            </p>
          </div>
        </div>
      ))}
    </aside>
  );
}

/** 图谱 / 上下文侧栏同样是重树：只在自身数据或抽屉开合相关 props 变化时更新。 */
export const MemoContextRail = memo(ContextRail);

function ActivityRail() {
  useUiLocale();
  return (
    <section className="activity-rail" aria-label={translateUi("学习活动日历", "Learning activity calendar")}>
      <ActivityHeatmap variant="rail" />
    </section>
  );
}
