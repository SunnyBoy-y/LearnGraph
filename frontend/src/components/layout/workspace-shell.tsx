import { tx as translateUi, useI18n as useUiLocale, getLocale as uiLocale } from '@/lib/i18n';
import { ContextMenuProvider } from '@/components/shared/context-menu';
import "./graph-rail.css";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { memo, Suspense } from "react";
import { DesktopWorkspaceReady } from '@/components/shared/desktop-workspace-ready';
import { applyAppearance } from "@/lib/appearance";
import { applyLocale } from "@/lib/i18n";
import { useQuery } from "@tanstack/react-query";
import { Outlet, useLocation, useNavigate, useParams } from "react-router-dom";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isNativeDesktop, useDesktopDeployment } from "@/lib/deployment-profile";
import { WORKSPACE_SPLIT_SESSION_PARAM } from "@/features/chat/workspace-tabs-state";
import { useWidthResize, useWorkspaceRailResize } from "./use-workspace-rail-resize";
import { cn } from "@/lib/utils";
import { workspaceQueryKey } from "@/lib/query-keys";
import { SettingsModal } from "@/components/layout/settings-modal";
import { RouteMotion } from "@/components/shared/route-motion";
import { NativeActions } from "@/features/mobile/NativeActions";
import { PendingShareConsumer } from "@/features/mobile/PendingShareConsumer";
import {
  setDrawerLayerOpen,
  setDrawerProgress,
  setDrawerScrollLock,
  useMobileDrawerDrag,
  type DrawerSide,
} from "@/lib/mobile-shell";
import { selectionExplanationOpenEventName, type SelectionExplanationOpenDetail } from "@/features/chat/selection-explanation";
import { listSettings } from "@/api";
import { MemoSidebarNav } from "./workspace-sidebar";
import { MobileNavTrigger, TopBar, MobileNavDrawer } from "./workspace-top-bar";
import { MemoContextRail } from "./workspace-context-rail";

export { ContextRail } from "./workspace-context-rail";

/**
 * 路由内容（当前页面）单独隔一层：抽屉开合、活动抽屉这类外壳状态变化时，
 * 当前页面不该跟着重渲染（首页 dashboard 的图表重渲染一次就是几十毫秒）。
 * 路由变化仍会经 RouteContext 让这里重新渲染。
 */
function ShellOutletFallback() {
  useUiLocale();
  return (
    <div
      aria-busy="true"
      aria-label={translateUi("正在加载页面", "Loading page")}
      className="mx-auto flex w-full max-w-[1180px] flex-col gap-5 px-5 pb-16 pt-14 sm:px-7 lg:pt-6"
    >
      <div className="h-7 w-48 animate-pulse rounded-md bg-muted" />
      <div className="h-32 animate-pulse rounded-2xl border bg-muted/35" />
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="h-40 animate-pulse rounded-2xl border bg-muted/35" />
        <div className="h-40 animate-pulse rounded-2xl border bg-muted/35" />
      </div>
    </div>
  );
}

const ShellOutlet = memo(function ShellOutlet() {
  return (
    <RouteMotion>
      <Suspense fallback={<ShellOutletFallback />}>
        <DesktopWorkspaceReady><Outlet /></DesktopWorkspaceReady>
      </Suspense>
    </RouteMotion>
  );
});

/**
 * The settings pages are route-level lazy chunks. Keep this fallback inside
 * the already-mounted settings window; the app-wide fallback says that the
 * whole workspace is loading and causes a visible flash between categories.
 */
function SettingsOutletFallback() {
  useUiLocale();
  return (
    <div
      aria-busy="true"
      aria-label={translateUi("正在打开设置", "Opening settings")}
      className="flex min-h-full flex-col gap-4 p-5"
      data-settings-route-loading="true"
    >
      <div className="h-6 w-2/5 animate-pulse rounded-md bg-muted" />
      <div className="h-4 w-4/5 animate-pulse rounded-md bg-muted" />
      <div className="grid gap-3 pt-3 sm:grid-cols-2">
        <div className="h-24 animate-pulse rounded-xl border bg-muted/40" />
        <div className="h-24 animate-pulse rounded-xl border bg-muted/40" />
      </div>
    </div>
  );
}

const SettingsOutlet = memo(function SettingsOutlet() {
  return (
    <Suspense fallback={<SettingsOutletFallback />}>
      <DesktopWorkspaceReady><Outlet /></DesktopWorkspaceReady>
    </Suspense>
  );
});

export function WorkspaceShell() {
  return <ContextMenuProvider><WorkspaceShellContent /></ContextMenuProvider>;
}

function WorkspaceShellContent() {
  useUiLocale();
  const { pathname, search, key: locationKey } = useLocation();
  const navigate = useNavigate();
  const { workspaceId = "" } = useParams();
  const settings = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "settings"),
    queryFn: listSettings,
    staleTime: 30_000,
  });
  const [collapsed, setCollapsed] = useState(
    () => window.localStorage.getItem("lg-sidebar-collapsed") !== "false",
  );
  const [railCollapsed, setRailCollapsed] = useState(
    () => window.localStorage.getItem("lg-rail-collapsed") === "true",
  );
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = Number(window.localStorage.getItem("lg-sidebar-width"));
    return saved >= 220 && saved <= 480 ? saved : 268;
  });
  const [railWidth, setRailWidth] = useState(360);
  // Narrow screens hide the context rail; this re-opens it as a right drawer.
  const [graphDrawerOpen, setGraphDrawerOpen] = useState(false);
  // 窄屏左侧导航抽屉：常驻 DOM，位移由 CSS 进度变量驱动。
  const [navOpen, setNavOpen] = useState(false);
  const isChat = pathname.includes("/chat/");
  const isChannels = pathname.includes("/channels");
  const isSources = /\/sources\/?$/.test(pathname);
  const isDocumentReader = pathname.includes("/documents/");
  const isSettings = pathname.includes("/settings/");
  const isMemory = pathname.includes("/memory");
  // Remember the last non-settings location so closing the modal can restore it,
  // even across a full page refresh while the settings modal is open.
  const settingsOriginStorageKey = workspaceId
    ? `learngraph:settings-origin:${workspaceId}`
    : null;
  const settingsOriginRef = useRef<string | null>(null);
  if (settingsOriginRef.current === null && settingsOriginStorageKey) {
    try {
      const stored = window.sessionStorage.getItem(settingsOriginStorageKey);
      if (stored && !stored.includes("/settings/")) {
        settingsOriginRef.current = stored;
      }
    } catch {
      // Ignore storage access errors.
    }
  }
  useEffect(() => {
    if (!pathname.includes("/settings/")) {
      const target = `${pathname}${search}`;
      settingsOriginRef.current = target;
      if (settingsOriginStorageKey) {
        try {
          window.sessionStorage.setItem(settingsOriginStorageKey, target);
        } catch {
          // Ignore storage access errors.
        }
      }
    }
  }, [pathname, search, settingsOriginStorageKey]);
  const isGoalClarify =
    pathname.includes("/goals/new/clarify") ||
    (isChat && new URLSearchParams(search).get("mode") === "goal");
  // The process rail is also useful on the memory report page. Keep it in the
  // same shell column as chat so it can be opened/collapsed consistently.
  const showContextRail = isChat || isGoalClarify || isMemory;
  const showRailToggle = (isChat || isMemory) && !isGoalClarify;
  const previewParams = new URLSearchParams(search);
  const railSessionId = previewParams.get("sidebarSession") ?? pathname.match(/\/chat\/([^/]+)/)?.[1];
  const previewFileRequested = isChat && (previewParams.has("previewFile") || previewParams.has("previewArtifact") || previewParams.has(WORKSPACE_SPLIT_SESSION_PARAM));
  const deployment = useDesktopDeployment();
  const draftFilesProjectId = isNativeDesktop(deployment.data) && pathname.endsWith("/chat/new") &&
    !isGoalClarify && !previewParams.has("sidebarSession") ? previewParams.get("project") || undefined : undefined;
  useEffect(() => {
    setGraphDrawerOpen(false);
  }, [pathname]);
  useEffect(() => {
    if (!previewFileRequested && !draftFilesProjectId) return;
    setRailCollapsed(false);
    if (window.matchMedia("(max-width: 1120px)").matches) setGraphDrawerOpen(true);
  }, [locationKey, previewFileRequested, draftFilesProjectId]);
  useEffect(() => {
    if (!graphDrawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setGraphDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [graphDrawerOpen]);
  useEffect(() => {
    // A new selection opens the rail once; the active tab doesn't control visibility.
    const revealSelection = (event: Event) => {
      const detail = (
        event as CustomEvent<SelectionExplanationOpenDetail & { sessionId?: string }>
      ).detail;
      if (!detail || !isChat || !railSessionId || (detail.parentSessionId || detail.sessionId) !== railSessionId) return;
      if (!detail.selectedText?.trim() && !detail.recordId) return;
      if (window.matchMedia("(max-width: 1120px)").matches) {
        setGraphDrawerOpen(true);
      } else if (railCollapsed) {
        setRailCollapsed(false);
        window.localStorage.setItem("lg-rail-collapsed", "false");
      }
    };
    window.addEventListener(selectionExplanationOpenEventName(), revealSelection);
    return () =>
      window.removeEventListener(selectionExplanationOpenEventName(), revealSelection);
  }, [isChat, railCollapsed, railSessionId]);
  useEffect(() => {
    const value = settings.data?.find(
      (item) => item.key === "ui.preferences",
    )?.value;
    if (settings.isSuccess) {
      applyAppearance(value);
      applyLocale(value);
    }
  }, [settings.data, settings.isSuccess]);
  const toggleSidebar = useCallback(() => {
    setCollapsed((current) => {
      window.localStorage.setItem("lg-sidebar-collapsed", String(!current));
      return !current;
    });
  }, []);
  function toggleRail() {
    setRailCollapsed((current) => {
      const next = !current;
      window.localStorage.setItem("lg-rail-collapsed", String(next));
      return next;
    });
  }
  const collapseRailFromResize = useCallback(() => {
    setRailCollapsed(true);
    window.localStorage.setItem("lg-rail-collapsed", "true");
  }, []);
  const shellRef = useRef<HTMLDivElement>(null);
  const resizerRef = useRef<HTMLDivElement>(null);
  const previewRailWidth = useCallback((nextWidth: number) => {
    shellRef.current?.style.setProperty("--rail-width", `${nextWidth}px`);
    const separator = resizerRef.current;
    if (separator) {
      const rounded = Math.round(nextWidth);
      separator.setAttribute("aria-valuenow", String(rounded));
      separator.setAttribute("aria-valuetext", translateUi("{v0} 像素", "{v0} pixels", { v0: String(rounded) }));
    }
  }, [uiLocale()]);
  const railCollapsedEffective = showRailToggle && railCollapsed;
  const railResize = useWorkspaceRailResize({
    width: railWidth, sidebarWidth: collapsed ? 50 : sidebarWidth,
    disabled: railCollapsedEffective,
    setWidth: setRailWidth, onPreviewWidth: previewRailWidth, collapse: collapseRailFromResize,
  });
  const railAvailable = showContextRail && !isSettings;
  const railVisible = railAvailable && !railCollapsedEffective && railResize.viewportWidth > 1120;
  const sidebarMaximum = railVisible
    ? Math.max(220, Math.min(480, railResize.viewportWidth - railResize.value - 360))
    : 480;
  const previewSidebarWidth = useCallback((width: number) => {
    shellRef.current?.style.setProperty("--sidebar-width", `${width}px`);
  }, []);
  const commitSidebarWidth = useCallback((width: number) => {
    if (collapsed && width < 100) {
      previewSidebarWidth(50);
      return;
    }
    const next = Math.max(220, Math.round(width));
    previewSidebarWidth(next);
    setSidebarWidth(next);
    window.localStorage.setItem("lg-sidebar-width", String(next));
    if (collapsed) toggleSidebar();
  }, [collapsed, previewSidebarWidth, toggleSidebar]);
  const sidebarResize = useWidthResize({
    edge: "sidebar", width: collapsed ? 50 : sidebarWidth,
    minimum: collapsed ? 50 : 220, maximum: sidebarMaximum,
    disabled: railResize.viewportWidth <= 1024,
    setWidth: commitSidebarWidth, onPreviewWidth: previewSidebarWidth,
    collapse: collapsed ? undefined : toggleSidebar,
  });
  const shellStyle = {
    "--sidebar-width": `${sidebarResize.value}px`,
    "--rail-width": `${railResize.value}px`,
  } as CSSProperties;
  // Keep the rail mounted while collapsing so CSS can animate width / slide.
  // Only pages without a context rail use --no-inspector (true unmount).
  const closeGraphDrawer = useCallback(() => setGraphDrawerOpen(false), []);
  const openNavDrawer = useCallback(() => setNavOpen(true), []);
  useEffect(() => {
    const onOpenMobileNav = () => openNavDrawer();
    window.addEventListener("learngraph:open-mobile-nav", onOpenMobileNav);
    return () => window.removeEventListener("learngraph:open-mobile-nav", onOpenMobileNav);
  }, [openNavDrawer]);
  // 抽屉位移统一由 CSS 变量承载：展开/收起补间、跟手拖拽、遮罩浓度共用一个进度。
  useEffect(() => {
    setDrawerProgress("left", navOpen ? 1 : 0);
  }, [navOpen]);
  useEffect(() => {
    setDrawerProgress("right", graphDrawerOpen ? 1 : 0);
  }, [graphDrawerOpen]);
  useEffect(() => {
    setDrawerScrollLock(navOpen);
    return () => setDrawerScrollLock(false);
  }, [navOpen]);
  // 抽屉展开期间把 Radix 的 portal 弹层抬到抽屉之上：抽屉面板是 z-index
  // 74/70，而弹层（头像菜单、「更多」、会话操作、确认弹窗）都 portal 到 body
  // 且层级写死 z-50，不标记就会被抽屉整个盖住，看起来就是「点了没反应」。
  useEffect(() => {
    setDrawerLayerOpen("left", navOpen);
    return () => setDrawerLayerOpen("left", false);
  }, [navOpen]);
  useEffect(() => {
    setDrawerLayerOpen("right", graphDrawerOpen);
    return () => setDrawerLayerOpen("right", false);
  }, [graphDrawerOpen]);
  const commitDrawerDrag = useCallback((side: DrawerSide, open: boolean) => {
    if (side === "left") {
      setNavOpen(open);
      return;
    }
    setGraphDrawerOpen(open);
  }, []);
  // 全屏手势：右滑拉出左侧导航，左滑拉出右侧图谱抽屉；在面板/遮罩上反向拖拽收起。
  useMobileDrawerDrag({
    leftAvailable: true,
    onCommit: commitDrawerDrag,
    rightAvailable: railAvailable,
  });
  return (
    <div
      className={cn(
        "workspace-shell",
        collapsed && "workspace-shell--collapsed",
        !railAvailable && "workspace-shell--no-inspector",
        railAvailable &&
          railCollapsedEffective &&
          "workspace-shell--rail-collapsed",
        showContextRail && graphDrawerOpen && "workspace-shell--graph-open",
      )}
      data-rail-state={railAvailable ? (railCollapsedEffective ? "collapsed" : "expanded") : "unavailable"}
      data-sidebar-state={collapsed ? "collapsed" : "expanded"}
      ref={shellRef}
      style={shellStyle}
    >
      <aside
        aria-label={translateUi("主导航", "Primary navigation")}
        className="workspace-sidebar min-h-svh overflow-hidden bg-sidebar"
        data-sidebar-state={collapsed ? "collapsed" : "expanded"}
      >
        <div className="sticky top-0 h-svh w-full">
          <MemoSidebarNav collapsed={collapsed} onCollapse={toggleSidebar} />
        </div>
      </aside>
      <div
        className="width-handle sidebar-width-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label={translateUi("调整侧边栏宽度", "Resize sidebar")}
        aria-valuemin={sidebarResize.minimum}
        aria-valuemax={sidebarResize.maximum}
        aria-valuenow={sidebarResize.value}
        tabIndex={0}
        onPointerDown={sidebarResize.begin}
        onKeyDown={collapsed ? (event) => {
          if (event.key === "ArrowRight" || event.key === "End") {
            event.preventDefault();
            toggleSidebar();
          }
        } : sidebarResize.onKeyDown}
      />
      <main
        className={cn(
          "workspace-main relative min-h-svh",
          isChat && "workspace-main--chat",
          isGoalClarify && "workspace-main--goal",
          isChannels && "workspace-main--channels",
          isSources && "workspace-main--sources",
        )}
      >
        {isSettings ? (
          <SettingsModal
            open
            onClose={() => {
              navigate(
                settingsOriginRef.current || `/w/${workspaceId}/home`,
              );
            }}
          >
            <SettingsOutlet />
          </SettingsModal>
        ) : (
          <>
            {isDocumentReader ? (
              <header className="sticky top-0 z-30 flex min-h-14 items-center gap-2 border-b bg-background/98 px-3 lg:hidden">
                <MobileNavTrigger onOpen={openNavDrawer} />
                <span className="text-sm font-semibold">LearnGraph</span>
              </header>
            ) : isChannels || isSources ? null : (
              <TopBar
                graphOpen={graphDrawerOpen}
                onOpenNav={openNavDrawer}
                onToggleGraph={
                  showContextRail
                    ? () => setGraphDrawerOpen((current) => !current)
                    : undefined
                }
                onToggleRail={showRailToggle ? toggleRail : undefined}
                railCollapsed={showRailToggle ? railCollapsed : undefined}
              />
            )}
            <ShellOutlet />
          </>
        )}
      </main>
      {/* 左侧导航抽屉：常驻 DOM，位移由 --lg-left-drawer-progress 驱动 */}
      <MobileNavDrawer onOpenChange={setNavOpen} open={navOpen} />
      {railAvailable ? (
        <>
          <div
            aria-hidden={railCollapsedEffective || undefined}
            aria-label={isMemory ? translateUi("调整 AI 导师过程栏宽度", "Resize AI tutor activity panel") : translateUi("调整图谱栏宽度", "Resize graph panel")}
            aria-orientation="vertical"
            className="workspace-resizer"
            onPointerDown={railResize.begin}
            onKeyDown={railResize.onKeyDown}
            ref={resizerRef}
            tabIndex={railCollapsedEffective ? -1 : 0}
            aria-valuemin={railResize.minimum}
            aria-valuemax={railResize.maximum}
            aria-valuenow={railResize.value}
            aria-valuetext={translateUi("{v0} 像素", "{v0} pixels", { v0: String(railResize.value) })}
            role="separator"
          />
          {/* Backdrop / close stay mounted so narrow layouts can fade them out. */}
          <div
            aria-hidden="true"
            className="graph-drawer-backdrop"
            data-drawer-surface="graph"
            onClick={closeGraphDrawer}
          />
          <MemoContextRail
            draftFilesProjectId={draftFilesProjectId}
            // Desktop fold, or narrow drawer closed: keep mounted for CSS but not interactive.
            collapsed={railCollapsedEffective && !graphDrawerOpen}
            onBack={closeGraphDrawer}
          />
          <Button
            aria-label={isMemory ? translateUi("收起 AI 导师过程面板", "Collapse AI tutor activity") : translateUi("收起图谱面板", "Collapse graph panel")}
            className="graph-drawer-close"
            onClick={closeGraphDrawer}
            size="icon-sm"
            variant="secondary"
          >
            <X className="size-4" />
          </Button>
        </>
      ) : null}
      <PendingShareConsumer />
      <NativeActions />
    </div>
  );
}
