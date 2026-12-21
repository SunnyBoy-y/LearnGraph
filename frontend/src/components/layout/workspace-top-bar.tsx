import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { useLocation } from "react-router-dom";
import { Brain, Menu, PanelRight, Pause, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useModalDrawerFocus } from "./use-modal-drawer-focus";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useDraggingDrawer } from "@/lib/mobile-shell";
import { pauseAllPreviews, resumeAllPreviews, useAllPreviewsPaused } from "@/lib/preview-pause-controller";
import { MemoSidebarNav } from "./workspace-sidebar";

/** 顶栏 / 阅读页头的导航按钮：只负责请求打开抽屉，状态由外壳持有。 */
export function MobileNavTrigger({ onOpen }: { onOpen: () => void }) {
  const { tx } = useI18n();
  return (
    <Button
      aria-label={tx("打开导航", "Open navigation")}
      className="topbar-menu-trigger lg:hidden"
      onClick={onOpen}
      size="icon"
      variant="ghost"
    >
      <Menu className="size-5" />
    </Button>
  );
}

/**
 * 左侧导航抽屉：常驻 DOM（收起时 visibility: hidden），位移由 CSS 变量
 * `--lg-left-drawer-progress` 驱动 —— 展开/收起补间、跟手拖拽、遮罩浓度共用
 * 同一个进度值。内容趁空闲预热后一直保留：现挂载一次要 100ms+（会话列表 +
 * 其查询），如果发生在跟手第一帧，抽屉会先空着、卡住，再突然跳出内容。
 */
export function MobileNavDrawer({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  useUiLocale();
  const dragging = useDraggingDrawer("left");
  const [contentMounted, setContentMounted] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const handleNavigate = useCallback(() => onOpenChange(false), [onOpenChange]);

  useEffect(() => {
    if (contentMounted) return;
    // 抽屉只在窄屏用得上；宽屏桌面侧栏常驻，不必再多挂一份。
    if (!window.matchMedia("(max-width: 1024px)").matches) return;
    const windowWithIdle = window as Window & {
      requestIdleCallback?: (
        callback: () => void,
        options?: { timeout: number },
      ) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (typeof windowWithIdle.requestIdleCallback === "function") {
      const handle = windowWithIdle.requestIdleCallback(
        () => setContentMounted(true),
        { timeout: 1500 },
      );
      return () => windowWithIdle.cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(() => setContentMounted(true), 600);
    return () => window.clearTimeout(timer);
  }, [contentMounted]);

  useEffect(() => {
    // 预热还没轮到时就被拉起：宁可卡一帧，也不能是空面板。
    if (open || dragging) setContentMounted(true);
  }, [dragging, open]);

  useModalDrawerFocus(panelRef, open, handleNavigate);

  return (
    <>
      <div
        aria-hidden="true"
        className={cn("mobile-nav-drawer-overlay", open && "is-open")}
        data-drawer-surface="nav"
        onClick={() => onOpenChange(false)}
      />
      <div
        aria-label={translateUi("LearnGraph 导航", "LearnGraph navigation")}
        aria-hidden={!open && !dragging}
        aria-modal={open ? true : undefined}
        className={cn("mobile-nav-drawer", open && "is-open")}
        data-drawer-state={open ? "open" : "closed"}
        data-drawer-surface="nav"
        inert={!open && !dragging ? true : undefined}
        ref={panelRef}
        role="dialog"
        tabIndex={-1}
      >
        {contentMounted ? (
          <MemoSidebarNav mobile onNavigate={handleNavigate} />
        ) : null}
      </div>
    </>
  );
}

export function TopBar({
  graphOpen,
  onOpenNav,
  onToggleGraph,
  railCollapsed,
  onToggleRail,
}: {
  graphOpen?: boolean;
  onOpenNav: () => void;
  onToggleGraph?: () => void;
  railCollapsed?: boolean;
  onToggleRail?: () => void;
}) {
  useUiLocale();
  const { pathname } = useLocation();
  const isChat = pathname.includes("/chat/");
  const isMemory = pathname.includes("/memory");
  // 页面预览的全局暂停只属于「产物」页，其它页面顶栏不再常驻该按钮。
  const isArtifacts = pathname.includes("/artifacts");
  const previewsPaused = useAllPreviewsPaused();
  useEffect(() => {
    // 信息密度固定为「舒适」，不再提供切换：清掉旧偏好与残留样式。
    delete document.documentElement.dataset.density;
    window.localStorage.removeItem("lg-information-density");
  }, []);
  return (
    <header className="workspace-topbar">
      <div className="workspace-topbar__left">
        <MobileNavTrigger onOpen={onOpenNav} />
        {isChat ? (
          // The chat page portals its model picker in here on phone widths.
          <div className="topbar-model-slot" id="topbar-model-slot" />
        ) : null}
      </div>
      <div className="workspace-topbar__actions">
        {isArtifacts ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                aria-pressed={previewsPaused}
                aria-label={previewsPaused ? translateUi("恢复全部页面预览", "Resume all page previews") : translateUi("暂停全部页面预览", "Pause all page previews")}
                className="shrink-0"
                onClick={() => (previewsPaused ? resumeAllPreviews() : pauseAllPreviews())}
                size="icon-sm"
                title={previewsPaused ? translateUi("恢复全部页面预览", "Resume all page previews") : translateUi("暂停全部页面预览", "Pause all page previews")}
                variant={previewsPaused ? "default" : "ghost"}
              >
                {previewsPaused ? <Play className="size-4" /> : <Pause className="size-4" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {previewsPaused ? translateUi("恢复全部页面预览", "Resume all page previews") : translateUi("暂停全部页面预览", "Pause all page previews")}
            </TooltipContent>
          </Tooltip>
        ) : null}
        {onToggleGraph ? (
          <Button
            aria-expanded={graphOpen}
            aria-label={
              graphOpen
                ? isMemory
                  ? translateUi("收起 AI 导师过程面板", "Collapse AI tutor activity")
                  : translateUi("收起右侧工作台", "Collapse right workspace")
                : isMemory
                  ? translateUi("展开 AI 导师过程面板", "Expand AI tutor activity")
                  : translateUi("展开右侧工作台（图谱、文件与副会话）", "Expand right workspace (graphs, files and side conversations)")
            }
            className="topbar-graph-toggle shrink-0"
            onClick={onToggleGraph}
            size="icon-sm"
            variant="ghost"
          >
            {isMemory ? <Brain className="size-4" /> : <PanelRight className="size-4" />}
          </Button>
        ) : null}
        <div className="hidden items-center gap-0.5 md:flex">
          {onToggleRail ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  aria-expanded={!railCollapsed}
                  aria-label={
                    railCollapsed
                      ? isMemory
                        ? translateUi("展开 AI 导师过程", "Expand AI tutor activity")
                        : translateUi("展开右侧工作台（图谱、文件与副会话）", "Expand right workspace (graphs, files and side conversations)")
                      : isMemory
                        ? translateUi("折叠 AI 导师过程", "Collapse AI tutor activity")
                        : translateUi("收起右侧工作台", "Collapse right workspace")
                  }
                  className="topbar-rail-toggle shrink-0"
                  data-rail-toggle={railCollapsed ? "expand" : "collapse"}
                  onClick={onToggleRail}
                  size="icon-sm"
                  title={
                    railCollapsed
                      ? isMemory
                        ? translateUi("展开 AI 导师过程", "Expand AI tutor activity")
                        : translateUi("展开右侧工作台（图谱、文件与副会话）", "Expand right workspace (graphs, files and side conversations)")
                      : isMemory
                        ? translateUi("折叠 AI 导师过程", "Collapse AI tutor activity")
                        : translateUi("收起右侧工作台", "Collapse right workspace")
                  }
                  variant="ghost"
                >
                  {isMemory ? <Brain className="size-4" /> : <PanelRight className="size-4" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {railCollapsed
                  ? isMemory
                    ? translateUi("展开 AI 导师过程", "Expand AI tutor activity")
                    : translateUi("展开右侧工作台（图谱、文件与副会话）", "Expand right workspace (graphs, files and side conversations)")
                  : isMemory
                    ? translateUi("折叠 AI 导师过程", "Collapse AI tutor activity")
                    : translateUi("收起右侧工作台", "Collapse right workspace")}
              </TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </div>
    </header>
  );
}
