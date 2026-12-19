import { tx as translateUi, useI18n as useUiLocale, getLocale as uiLocale } from '@/lib/i18n'
import { ContextMenuProvider } from '@/components/shared/context-menu';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import "./graph-rail.css";
import { scheduleSessionRefresh } from "@/lib/session-refresh";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react"
import { lazy, memo, Suspense } from "react";
import { DesktopWorkspaceReady } from '@/components/shared/desktop-workspace-ready';
import { applyAppearance } from "@/lib/appearance";
import { applyLocale, useI18n } from "@/lib/i18n";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Link,
  NavLink,
  Outlet,
  useLocation,
  useNavigate,
  useParams,
} from "react-router-dom";
import {
  Archive,
  BadgeCheck,
  BookOpenText,
  Brain,
  CalendarDays,
  Cat,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Files,
  Focus,
  GraduationCap,
  Home,
  LoaderCircle,
  LogOut,
  Menu,
  MessageSquareText,
  MessagesSquare,
  MoreHorizontal,
  Network,
  PanelLeftClose,
  PanelRight,
  Pause,
  Package,
  Pencil,
  Play,
  Save,
  Search,
  Settings,
  ShieldCheck,
  Split,
  X,
} from "lucide-react";
import { toast } from '@/lib/notifications';

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { WorkspaceTabs } from "@/features/chat/workspace-tabs";
import { isNativeDesktop, useDesktopDeployment } from "@/lib/deployment-profile";
import { WORKSPACE_SPLIT_SESSION_PARAM } from "@/features/chat/workspace-tabs-state";
import { useModalDrawerFocus } from "./use-modal-drawer-focus";
import { useWidthResize, useWorkspaceRailResize } from "./use-workspace-rail-resize";
import { useSessionNavigator } from "./use-session-navigator";
import { SessionProjects } from "./session-projects";
const WorkspaceSearchDialog = lazy(() => import("./workspace-search-dialog").then(module => ({ default: module.WorkspaceSearchDialog })));
import { toSidebarSession, nestSidebarSessions, flattenSidebarSessions, type SidebarSession, type SidebarProject } from "./session-sidebar-model";
import { useSessionDetail, updateSessionCaches, removeSessionsFromCaches, summaryOf } from "@/lib/session-queries";
import { getSessionCounts, getSessionAncestors, listSessionPage, getSession } from "@/api/session-browser";
import { createGraphOpenCoordinator, graphVisit, rememberGraphVisit, pickGraphConversation } from "@/lib/graph-folder-navigation";
import { claimLearningNodeNavigation } from "@/lib/learning-node-binding";
import { openGraphFolder } from "@/api/workflow";
import { ActivityHeatmap } from "@/components/shared/activity-heatmap";
import { DeleteImpactDialog } from "@/components/shared/delete-impact-dialog";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { defaultUserAvatar } from "@/lib/user-avatar";
import { useCanLogOut } from "@/lib/deployment-profile";
import { NativeConnectionMenuItem } from "@/features/mobile/native-connection-menu-item";
import { workspaceQueryKey } from "@/lib/query-keys";
import {
  useSessionGraphBinding,
  publishLearningNodeContext,
  type LearningNodeContext,
} from "@/lib/session-graph-binding";
import { SettingsModal } from "@/components/layout/settings-modal";
import { SidebarVersion } from "@/components/layout/sidebar-version";
import { RouteMotion } from "@/components/shared/route-motion";
import { NativeActions } from "@/features/mobile/NativeActions";
import { PendingShareConsumer } from "@/features/mobile/PendingShareConsumer";
import {
  setDrawerLayerOpen,
  setDrawerProgress,
  setDrawerScrollLock,
  useDraggingDrawer,
  useMobileDrawerDrag,
  type DrawerSide,
} from "@/lib/mobile-shell";
import {
  pauseAllPreviews,
  resumeAllPreviews,
  useAllPreviewsPaused,
} from "@/lib/preview-pause-controller";
import {
  consumePendingSelectionExplanation,
  selectionExplanationOpenEventName,
  type SelectionExplanationOpenDetail,
} from "@/features/chat/selection-explanation";
import { useAuth } from "@/features/auth/auth-context-value";
import type { KnowledgeNode, KnowledgeGraphCanvasApi } from "@/components/graph/knowledge-graph";
import { findCurrentLearningNode, rememberLastLearnedNode } from "@/lib/current-learning-node";

// F1-1: keep @xyflow/react out of the first-screen entry chunk. KnowledgeGraph
// is a named export, so map it to the default shape React.lazy requires.
const KnowledgeGraph = lazy(() =>
  import("@/components/graph/knowledge-graph").then((module) => ({
    default: module.KnowledgeGraph,
  })),
);
import { NodeExploreChain } from "@/components/graph/node-explore";
const SessionFilePreviewRail = lazy(() => import("@/features/chat/right-rail-panels").then(module => ({ default: module.SessionFilePreviewRail })));
const MemoryProcessRail = lazy(() => import("@/features/memory/components/memory-process-rail").then(module => ({ default: module.MemoryProcessRail })));
const VoiceLatencyRail = lazy(() => import("@/features/voice/voice-debug-panel").then(module => ({ default: module.VoiceLatencyRail })));
import { SessionShareDialog } from "@/features/chat/session-share-dialog";
import {
  archiveProject,
  archiveSession,
  assignSessionProject,
  createProject as createProjectRecord,
  deleteProject as deleteProjectRecord,
  deleteSession as deleteSessionRecord,
  deleteSessionsBatch,
  getGraph,
  getMastery,
  getProjectDeleteImpact,
  getSessionDeleteImpact,
  getSessionBatchDeleteImpact,
  listGraphs,
  listNodeQuestions,
  listProjectPage,
  getProject,
  getProjectCounts,
  listSettings,
  reorderPinnedProjects,
  restoreProject,
  restoreSession,
  updateGraphNode,
  updateProject as updateProjectRecord,
  updateSession,
} from "@/api";
import { patchUiPreferences } from '@/api/settings';
import { preferenceScope } from '@/lib/user-preferences';
import { createSession } from "@/api/sessions";
import {
  clearDraftSessionId,
  getDraftSessionId,
  isDefaultDraftTitle,
  setDraftSessionId,
} from "@/lib/draft-session";
import {
  getSessionActivitySnapshot,
  markSessionViewed,
  subscribeSessionActivity,
} from "@/lib/session-activity";
import {
  defaultComposerPrefsForResponseMode,
  hasSessionComposerPrefs,
  setSessionComposerPrefs,
} from "@/lib/session-composer-prefs";
import { isLivingAgentExperimentEnabled, readChatDefaultResponseMode } from "@/lib/workspace-settings";
import {
  readProjectSortMode,
} from "@/lib/project-sorting";
import type { ProjectSortMode } from "@/types/workflow";
import { isVoiceDebugPanelEnabled } from "@/lib/workspace-settings";
import {
  readSidebarFolderState,
  readSidebarProjectFolders,
  SIDEBAR_FOLDER_STATE_EVENT,
  SIDEBAR_FOLDER_STATE_STORAGE_KEY,
  sidebarFolderStateKey,
  writeSidebarFolderState,
  type SidebarFolderKind,
  type SidebarFolderRef,
  type SidebarFolderState,
} from "@/lib/sidebar-folders";
import type { Session } from "@/types/sessions";
import type { Graph, GraphNode, GraphSummary } from "@/types/graphs";
import type { DeleteImpact } from "@/types/workflow";
import type { WorkspaceSetting } from "@/types/settings";

type NavItem = {
  label: string;
  labelEn: string;
  icon: typeof Home;
  path: string;
  aliases?: string[];
};

const primaryNav: NavItem[] = [
  {
    get label() { return translateUi("新对话", "New chat") },
    labelEn: "New chat",
    icon: MessageSquareText,
    // Action button only — never stay highlighted when a history session is open.
    // (Previously aliases ["/chat/", ...] made every chat route look "active".)
    path: "chat/new",
  },
  {
    get label() { return translateUi("图谱", "Graph") },
    labelEn: "Graphs",
    icon: Network,
    path: "graphs",
    aliases: ["/graphs/", "/capabilities"],
  },
  // 「路线」不再是一级入口：Roadmap 收敛为图谱内的「学习计划」时间行动层
  // （见 GraphWorkspacePage 的 plan 面板）。旧 /goals/:goalId/roadmap 仍可打开，
  // 会重定向到对应图谱的 ?panel=plan。
  { get label() { return translateUi("资料", "Sources") }, labelEn: "Sources", icon: Files, path: "sources" },
  { get label() { return translateUi("产物", "Artifact") }, labelEn: "Artifacts", icon: Package, path: "artifacts", aliases: ["/artifacts"] },
  { label: "渠道", labelEn: "Channels", icon: MessagesSquare, path: "channels", aliases: ["/channels/"] },
  { get label() { return translateUi("TA 的一生", "Companion") }, labelEn: "Companion", icon: Cat, path: "companion", aliases: ["/companion"] },
  { get label() { return translateUi("定时任务", "Scheduled tasks") }, labelEn: "Schedules", icon: CalendarDays, path: "schedules" },
];

const primaryMoreNav: NavItem[] = [
  // 「研究」入口已移除：联网搜索与网页获取页（research/search）对全部用户下线，
  // 直接访问该地址会被重定向到工作台首页（见 App.tsx 的 research/search 路由）。
  // 聊天内的联网搜索 / 网页抓取能力不受影响。
  {
    get label() { return translateUi("练习", "Practice") },
    labelEn: "Practice",
    icon: GraduationCap,
    path: "practice",
    aliases: ["/practice"],
  },
  {
    label: "回顾",
    labelEn: "Reflections",
    icon: BookOpenText,
    path: "reflections",
    aliases: ["/reflections"],
  },
  { get label() { return translateUi("记忆", "Memory") }, labelEn: "Memory", icon: Brain, path: "memory" },
];


type SidebarDeleteTarget =
  | { kind: "session"; session: SidebarSession }
  | { kind: "session_batch"; sessions: SidebarSession[] }
  | { kind: "project"; project: SidebarProject }
  | {
      kind: "mixed_batch";
      projects: SidebarProject[];
      sessions: SidebarSession[];
      projectImpacts: DeleteImpact[];
      sessionImpact?: DeleteImpact;
    };

type LearningProjectRequest = {
  graphId?: string;
  title?: string;
  nodeId?: string;
  nodeLabel?: string;
  prompt?: string;
  /** Study submits a turn, but may resume a conversation already bound to this node. */
  intent?: "study";
  /** When set, the new chat auto-send will request a graph change proposal. */
  graphAction?: "none" | "propose_create" | "propose_update";
  onError?: (message: string) => void;
};

function findProjectForSession(projects: SidebarProject[], sessionId?: string) {
  return projects.find((project) =>
    flattenSidebarSessions(project.sessions).some(
      (session) => session.id === sessionId,
    ),
  );
}

function mergeDeleteImpacts(
  title: string,
  impacts: DeleteImpact[],
): DeleteImpact {
  const merged = new Map<
    string,
    { resource_type: string; count: number; action: string }
  >();
  for (const impact of impacts) {
    for (const item of impact.impacts) {
      const key = `${item.resource_type}:${item.action}`;
      const existing = merged.get(key);
      if (existing) existing.count += item.count;
      else
        merged.set(key, {
          resource_type: item.resource_type,
          count: item.count,
          action: item.action,
        });
    }
  }
  return {
    resource_type: "mixed_batch",
    resource_id: "mixed-batch",
    title,
    confirmation_text: "mixed-batch",
    impacts: [...merged.values()],
  };
}


function pickDefaultLearningNode(graph: Graph): GraphNode | undefined {
  if (!graph.nodes.length) return undefined;
  // Prefer the first step after root (main trunk concept) rather than the root hub.
  const root =
    graph.nodes.find((node) => node.node_type === "root") ??
    graph.nodes.find(
      (node) => !graph.edges.some((edge) => edge.target_node_id === node.id),
    );
  if (root) {
    const firstChildId = graph.edges.find(
      (edge) =>
        edge.source_node_id === root.id &&
        (edge.relation === "contains" || edge.relation === "prerequisite"),
    )?.target_node_id;
    const firstChild = firstChildId
      ? graph.nodes.find((node) => node.id === firstChildId)
      : undefined;
    if (firstChild) return firstChild;
  }
  return (
    graph.nodes.find((node) => node.node_type !== "root") ?? graph.nodes[0]
  );
}

function isNavActive(pathname: string, item: NavItem) {
  return (
    pathname.endsWith(`/${item.path}`) ||
    item.aliases?.some((alias) => pathname.includes(alias))
  );
}

function SidebarNav({
  mobile = false,
  collapsed = false,
  onCollapse,
  onNavigate,
}: {
  mobile?: boolean;
  collapsed?: boolean;
  onCollapse?: () => void;
  onNavigate?: () => void;
}) {
  const { isSystemAdmin } = useAuth();
  const { pathname, search } = useLocation();
  const { workspaceId = "" } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [creatingConversation, setCreatingConversation] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [projects, setProjects] = useState<SidebarProject[]>([]);
  const [ungroupedSessions, setUngroupedSessions] = useState<SidebarSession[]>(
    [],
  );
  const [shareTarget, setShareTarget] = useState<SidebarSession | null>(null);
  // Subscribe so completion black-dots and activity-based sort re-render live.
  const sessionActivity = useSyncExternalStore(
    subscribeSessionActivity,
    getSessionActivitySnapshot,
    getSessionActivitySnapshot,
  );
  const settingsQueryKey = workspaceQueryKey(workspaceId, "settings");
  const settingsQuery = useQuery({
    queryKey: settingsQueryKey,
    queryFn: listSettings,
    staleTime: 30_000,
  });
  const projectSortMode = useMemo(
    () =>
      readProjectSortMode(
        settingsQuery.data as WorkspaceSetting[] | undefined,
        workspaceId,
      ),
    [settingsQuery.data, workspaceId],
  );
  /** The target for new conversations may be outside the first project page. */
  const [selectedProjectId, setSelectedProjectId] = useState<string>();
  const projectPages = useInfiniteQuery({
    queryKey: workspaceQueryKey(workspaceId, "projects", "sidebar-pages", projectSortMode),
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => listProjectPage(projectSortMode, pageParam, signal),
    getNextPageParam: (page, pages) => page.length === 5 ? pages.reduce((total, entry) => total + entry.length, 0) : undefined,
    staleTime: 30_000,
    retry: false,
  });
  const sessionNavigator = useSessionNavigator(workspaceId);
  const routedSessionId = new URLSearchParams(search).get("sidebarSession") ?? pathname.match(/\/chat\/([^/]+)/)?.[1];
  const routedSession = useSessionDetail(workspaceId, routedSessionId);
  const routedProjectId = routedSession.data?.project_id;
  const routedProject = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "projects", "detail", routedProjectId),
    queryFn: ({ signal }) => getProject(routedProjectId!, signal),
    enabled: Boolean(routedProjectId) && !projectPages.data?.pages.some(page => page.some(project => project.id === routedProjectId)),
    staleTime: 30_000,
  });
  const selectedProject = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "projects", "detail", selectedProjectId),
    queryFn: ({ signal }) => getProject(selectedProjectId!, signal),
    enabled: Boolean(selectedProjectId) && !projectPages.data?.pages.some(page => page.some(project => project.id === selectedProjectId)),
    staleTime: 30_000,
  });
  const loadedProjects = useMemo(() => {
    if (!projectPages.data) return undefined;
    const records = new Map(projectPages.data.pages.flat().map(project => [project.id, project]));
    if (routedProject.data && routedProject.data.id === routedProjectId && !records.has(routedProject.data.id)) records.set(routedProject.data.id, routedProject.data);
    if (selectedProject.data && selectedProject.data.id === selectedProjectId && !records.has(selectedProject.data.id)) records.set(selectedProject.data.id, selectedProject.data);
    return [...records.values()];
  }, [projectPages.data, routedProject.data, routedProjectId, selectedProject.data, selectedProjectId]);
  const projectsQuery = { data: loadedProjects };
  const ancestors = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "sessions", "ancestors", routedSessionId),
    queryFn: ({ signal }) => getSessionAncestors(routedSessionId!, { signal }),
    enabled: Boolean(routedSession.data?.parent_session_id), staleTime: 30_000, gcTime: 120_000,
  });
  const sessionRecords = useMemo(() => {
    const items = new Map(sessionNavigator.data.map(item => [item.id, item]));
    for (const ancestor of ancestors.data ?? []) items.set(ancestor.id, ancestor);
    if (routedSession.data) items.set(routedSession.data.id, summaryOf(routedSession.data, items.get(routedSession.data.id)?.has_children));
    return [...items.values()];
  }, [sessionNavigator.data, ancestors.data, routedSession.data]);
  const sessionsQuery = { data: sessionRecords, refetch: sessionNavigator.refetch };
  const workspaceDefaultResponseMode = useMemo(
    () =>
      readChatDefaultResponseMode(
        settingsQuery.data as WorkspaceSetting[] | undefined,
      ),
    [settingsQuery.data],
  );
  const [activeSessionId, setActiveSessionId] = useState("");
  const routedSessionIdRef = useRef("");
  /**
   * 项目文件夹和父会话文件夹共用一份前端本地状态。按 workspace 隔离，
   * 因此切换工作区不会把另一边的折叠偏好带过来。
   */
  const [folderState, setFolderState] = useState<SidebarFolderState>(() =>
    readSidebarFolderState(workspaceId),
  );
  const folderStateRef = useRef<SidebarFolderState>(folderState);

  useEffect(() => {
    const next = readSidebarFolderState(workspaceId);
    folderStateRef.current = next;
    setFolderState(next);
  }, [workspaceId]);

  // Migrate the previous server-backed project-folder preference once. New
  // interactions are local-only, but existing users should not lose the
  // layout they already chose when this version switches storage backends.
  useEffect(() => {
    const legacy = readSidebarProjectFolders(
      settingsQuery.data as WorkspaceSetting[] | undefined,
    );
    if (!Object.keys(legacy).length) return;
    const current = folderStateRef.current;
    const migrated = { ...current };
    let changed = false;
    for (const [projectId, open] of Object.entries(legacy)) {
      const key = sidebarFolderStateKey("project", projectId);
      if (typeof migrated[key] === "boolean") continue;
      migrated[key] = open;
      changed = true;
    }
    if (!changed) return;
    folderStateRef.current = migrated;
    setFolderState(migrated);
    writeSidebarFolderState(workspaceId, migrated);
    window.dispatchEvent(new Event(SIDEBAR_FOLDER_STATE_EVENT));
  }, [settingsQuery.data, workspaceId]);

  // 其它标签页修改折叠状态时同步当前侧栏；本页点击仍然走下面的同步
  // ref + state 路径，所以不会依赖 storage 事件（浏览器不会向发起页派发它）。
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (
        event.key !== null &&
        event.key !== SIDEBAR_FOLDER_STATE_STORAGE_KEY
      )
        return;
      const next = readSidebarFolderState(workspaceId);
      folderStateRef.current = next;
      setFolderState(next);
    };
    const handleLocalChange = () => {
      const next = readSidebarFolderState(workspaceId);
      folderStateRef.current = next;
      setFolderState(next);
    };
    window.addEventListener("storage", handleStorage);
    window.addEventListener(SIDEBAR_FOLDER_STATE_EVENT, handleLocalChange);
    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener(SIDEBAR_FOLDER_STATE_EVENT, handleLocalChange);
    };
  }, [workspaceId]);

  const setFolderOpen = useCallback(
    (kind: SidebarFolderKind, id: string, open: boolean) => {
      const next = {
        ...folderStateRef.current,
        [sidebarFolderStateKey(kind, id)]: open,
      };
      folderStateRef.current = next;
      setFolderState(next);
      writeSidebarFolderState(workspaceId, next);
      window.dispatchEvent(new Event(SIDEBAR_FOLDER_STATE_EVENT));
    },
    [workspaceId],
  );
  const setFoldersOpen = useCallback(
    (folders: SidebarFolderRef[], open: boolean) => {
      const next = { ...folderStateRef.current };
      for (const folder of folders) {
        next[sidebarFolderStateKey(folder.kind, folder.id)] = open;
      }
      folderStateRef.current = next;
      setFolderState(next);
      writeSidebarFolderState(workspaceId, next);
      window.dispatchEvent(new Event(SIDEBAR_FOLDER_STATE_EVENT));
    },
    [workspaceId],
  );
  /** Empty draft kept for reuse; hidden from the sidebar until the first message. */
  const [hiddenDraftSessionId, setHiddenDraftSessionId] = useState<string | null>(
    () => getDraftSessionId(),
  );
  const draftSessionId = useRef<string | null>(getDraftSessionId());
  const creatingConversationRef = useRef(false);
  const deleteRequestId = useRef(0);
  const deleteImpactAbortRef = useRef<AbortController | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SidebarDeleteTarget>();
  const [deleteImpact, setDeleteImpact] = useState<DeleteImpact>();
  const [deleteImpactError, setDeleteImpactError] = useState<string>();
  const [deleteImpactLoading, setDeleteImpactLoading] = useState(false);
  const [deleteConfirming, setDeleteConfirming] = useState(false);
  const base = `/w/${workspaceId}`;
  const nav = primaryNav.slice(0, 5);
  const showCompanion = !settingsQuery.isError && isLivingAgentExperimentEnabled(settingsQuery.data);
  const moreNav = [...primaryNav.slice(5), ...primaryMoreNav].filter((item) => item.path !== "companion" || showCompanion);
  const moreActive = moreNav.some((item) => isNavActive(pathname, item));
  const publishProjectContext = useCallback(
    (project: SidebarProject | undefined, sessionId?: string) => {
      window.dispatchEvent(
        new CustomEvent("learngraph:project-context", {
          detail: { workspaceId, project, sessionId },
        }),
      );
    },
    [workspaceId],
  );

  useEffect(() => {
    const currentSessionId =
      new URLSearchParams(search).get("sidebarSession") ??
      pathname.match(/\/chat\/([^/]+)/)?.[1];
    if (!currentSessionId) return;
    setActiveSessionId(currentSessionId);
    const draftProjectId = new URLSearchParams(search).get("project");
    const currentProject = currentSessionId === "new"
      ? projects.find((project) => project.id === draftProjectId)
      : findProjectForSession(projects, currentSessionId);
    publishProjectContext(currentProject, currentSessionId);
    // The blank canvas carries only its explicitly selected folder. It has no
    // persisted session or sidebar row until the user sends content.
    if (currentSessionId === "new") {
      routedSessionIdRef.current = currentSessionId;
      setSelectedProjectId(draftProjectId ?? undefined);
      return;
    }
    // A route change means the user selected a conversation, so its parent
    // folder becomes the next-create target. Do not overwrite a folder that
    // the user explicitly clicked merely because the project query refetched.
    const routedSession = sessionsQuery.data?.find(
      (session) => session.id === currentSessionId,
    );
    const projectReady =
      Boolean(routedSession) &&
      (!routedSession?.project_id || currentProject?.id === routedSession.project_id);
    if (routedSessionIdRef.current !== currentSessionId && projectReady) {
      routedSessionIdRef.current = currentSessionId;
      setSelectedProjectId(currentProject?.id);
    }
  }, [
    pathname,
    projects,
    publishProjectContext,
    search,
    sessionsQuery.data,
    workspaceId,
  ]);

  useEffect(() => {
    if (
      selectedProjectId &&
      projectsQuery.data &&
      !projectPages.hasNextPage &&
      !projectPages.isFetching &&
      !projects.some((project) => project.id === selectedProjectId)
    ) {
      setSelectedProjectId(undefined);
    }
  }, [projects, projectsQuery.data, selectedProjectId, projectPages.hasNextPage, projectPages.isFetching]);

  const trackDraftSession = useCallback(
    (sessionId: string, projectId: string | null = null) => {
      draftSessionId.current = sessionId;
      setDraftSessionId(sessionId, projectId);
      setHiddenDraftSessionId(sessionId);
    },
    [],
  );

  const releaseDraftSession = useCallback((sessionId?: string) => {
    if (sessionId && draftSessionId.current !== sessionId) return;
    draftSessionId.current = null;
    clearDraftSessionId(sessionId);
    setHiddenDraftSessionId(null);
  }, []);

  useEffect(() => {
    const markDraftStarted = (event: Event) => {
      const sessionId = (event as CustomEvent<{ sessionId?: string }>).detail
        ?.sessionId;
      if (!sessionId) return;
      // First real message turns the draft into a normal sidebar session.
      if (sessionId === draftSessionId.current) {
        releaseDraftSession(sessionId);
      }
      const nowIso = new Date().toISOString();
      setProjects((current) => {
        let changed = false;
        const next = current.map((project) => {
          const belongs = flattenSidebarSessions(project.sessions).some(
            (item) => item.id === sessionId,
          );
          if (!belongs) return project;
          changed = true;
          return { ...project, lastActivityAt: nowIso };
        });
        return changed ? next : current;
      });
    };
    window.addEventListener("learngraph:session-started", markDraftStarted);
    return () =>
      window.removeEventListener(
        "learngraph:session-started",
        markDraftStarted,
      );
  }, [releaseDraftSession]);

  useEffect(() => {
    if (!projectsQuery.data || !sessionsQuery.data) return;
    // Absence from a lazy page does NOT mean a draft was deleted.
    // Empty unused draft stays out of the list once the user leaves its chat route
    // without sending a message. Re-open via "新对话" reuses the same draft.
    const viewingDraft =
      Boolean(hiddenDraftSessionId) &&
      pathname.includes(`/chat/${hiddenDraftSessionId}`);
    const hideDraftId = viewingDraft ? null : hiddenDraftSessionId;
    // One pass over loaded summaries, not one full filter per project.
    const grouped = new Map<string, SidebarSession[]>();
    for (const session of sessionsQuery.data) {
      if (session.status === "archived" || session.id === hideDraftId) continue;
      const key = session.project_id ?? "";
      const group = grouped.get(key) ?? [];
      group.push(toSidebarSession(session));
      grouped.set(key, group);
    }
    setProjects(projectsQuery.data.map(project => ({
      id: project.id, title: project.title, status: project.status,
      localPath: project.local_path ?? undefined,
      graphId: project.primary_graph_id ?? undefined,
      graphTitle: project.primary_graph_id ? project.title : undefined,
      goalId: project.primary_goal_id ?? undefined,
      isPinned: Boolean(project.is_pinned),
      position: project.position,
      lastActivityAt: project.last_activity_at ?? null,
      createdAt: project.created_at,
      sessions: nestSidebarSessions(grouped.get(project.id) ?? [], sessionActivity),
    })));
    setUngroupedSessions(nestSidebarSessions(grouped.get("") ?? [], sessionActivity));
  }, [
    hiddenDraftSessionId,
    pathname,
    projectsQuery.data,
    releaseDraftSession,
    sessionActivity,
    sessionsQuery.data,
  ]);

  useEffect(() => {
    const addCreatedSession = (event: Event) => {
      const session = (event as CustomEvent<{ session?: Session }>).detail
        ?.session;
      if (!session) return;
      queryClient.setQueryData<Session[]>(workspaceQueryKey(workspaceId, "sessions"), (current) => [
        session,
        ...(current ?? []).filter((item) => item.id !== session.id),
      ]);
      // Empty default-titled drafts stay out of the sidebar until used
      // (or while the user is still viewing that draft route).
      if (
        !session.project_id &&
        isDefaultDraftTitle(session.title) &&
        session.status === "active"
      ) {
        trackDraftSession(session.id);
        if (
          pathname.includes(`/chat/${session.id}`) ||
          pathname.includes("/chat/new")
        ) {
          setUngroupedSessions((current) =>
            current.some((item) => item.id === session.id)
              ? current
              : nestSidebarSessions(
                  [
                    toSidebarSession(session),
                    ...flattenSidebarSessions(current).map(
                      ({ children: _children, ...item }) => item,
                    ),
                  ],
                  sessionActivity,
                ),
          );
        }
        return;
      }
      const sidebarSession = toSidebarSession(session);
      if (session.project_id) {
        setProjects((current) =>
          current.map((project) =>
            project.id === session.project_id
              ? {
                  ...project,
                  sessions: nestSidebarSessions(
                    [
                      sidebarSession,
                      ...flattenSidebarSessions(project.sessions)
                        .filter((item) => item.id !== session.id)
                        .map(({ children: _children, ...item }) => item),
                    ],
                    sessionActivity,
                  ),
                }
              : project,
          ),
        );
        return;
      }
      setUngroupedSessions((current) =>
        nestSidebarSessions(
          [
            sidebarSession,
            ...flattenSidebarSessions(current)
              .filter((item) => item.id !== session.id)
              .map(({ children: _children, ...item }) => item),
          ],
          sessionActivity,
        ),
      );
    };
    window.addEventListener("learngraph:session-created", addCreatedSession);
    return () =>
      window.removeEventListener(
        "learngraph:session-created",
        addCreatedSession,
      );
  }, [pathname, queryClient, sessionActivity, trackDraftSession, workspaceId]);

  useEffect(() => {
    const bindProjectGraph = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          projectId?: string;
          graphId?: string;
          graphTitle?: string;
        }>
      ).detail;
      if (!detail?.projectId || !detail.graphId) return;
      setProjects((current) =>
        current.map((project) =>
          project.id === detail.projectId
            ? {
                ...project,
                graphId: detail.graphId,
                graphTitle:
                  detail.graphTitle?.trim() ||
                  project.graphTitle ||
                  project.title,
              }
            : project,
        ),
      );
      void updateProjectRecord(detail.projectId, {
        primary_graph_id: detail.graphId,
      })
        .then(() => queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "projects") }))
        .catch((error: Error) => toast.error(error));
      window.dispatchEvent(
        new CustomEvent("learngraph:project-graph-bound", {
          detail: { ...detail, workspaceId },
        }),
      );
    };
    window.addEventListener("learngraph:bind-project-graph", bindProjectGraph);
    return () =>
      window.removeEventListener(
        "learngraph:bind-project-graph",
        bindProjectGraph,
      );
  }, [queryClient, workspaceId]);

  const createConversation = useCallback(
    async (
      input?:
        | string
        | {
            projectId?: string;
            pendingPrompt?: string;
            project?: SidebarProject;
            learningNode?: LearningNodeContext;
            pendingGraphAction?: "none" | "propose_create" | "propose_update";
            /** Identifies the pinned top-level button from project-row actions. */
            fromNewConversationNav?: boolean;
            onError?: (message: string) => void;
            /** When true, always create a fresh session (project / learning entry). */
            forceNew?: boolean;
            canNavigate?: () => boolean;
          },
    ) => {
      const options =
        typeof input === "string" ? { projectId: input } : (input ?? {});
      const projectId = options.projectId;
      const project = options.project ?? projects.find((entry) => entry.id === projectId);
      const isEmptyDraftRequest = Boolean(
        !options.forceNew &&
          !options.pendingPrompt &&
          !options.learningNode,
      );
      if (isEmptyDraftRequest) {
        const currentParams = new URLSearchParams(search);
        // Repeated clicks keep the same canvas and any unsent input intact.
        if (
          pathname === `${base}/chat/new` &&
          (currentParams.get("project") ?? undefined) === projectId &&
          !currentParams.has("mode")
        ) {
          if (project?.localPath) {
            navigate(`${base}/chat/new?project=${encodeURIComponent(project.id)}`, { replace: true });
          }
          onNavigate?.();
          return;
        }
        window.dispatchEvent(new CustomEvent("learngraph:new-conversation"));
        releaseDraftSession();
        setActiveSessionId("new");
        setSelectedProjectId(projectId);
        publishProjectContext(project, "new");
        const query = projectId ? `?project=${encodeURIComponent(projectId)}` : "";
        navigate(`${base}/chat/new${query}`);
        onNavigate?.();
        return;
      }
      // 「新会话」是一次会话切换，不是"在同一个会话里继续"：通话属于它所在的那个会话，
      // 必须先挂断再建新的。不这么做，新会话会被上一通电话的自动拨号带走（语音页
      // 监听这个事件做挂断与退出语音模式）。
      window.dispatchEvent(new CustomEvent("learngraph:new-conversation"));
      if (creatingConversationRef.current) return;
      creatingConversationRef.current = true;
      setCreatingConversation(true);
      try {
        const payload = {
          memory_enabled: true,
          title: translateUi("新会话", "New chat"),
          goal_id: project?.goalId ?? null,
          graph_id: project?.graphId ?? null,
          current_node_id: options.learningNode?.nodeId ?? null,
          project_id: project?.id ?? null,
        };
        const session = await createSession(payload);
        updateSessionCaches(queryClient, workspaceId, session);
        // Seed the workspace default response mode before the chat canvas
        // hydrates, so a new draft does not inherit another session's "极速".
        // If the workspace setting is still loading (e.g. the user clicked
        // "新对话" before /settings resolved), fetch it first — otherwise the
        // seed would silently fall back to the product default (agentic) and
        // a workspace default of 思考/极速 would never take effect on new
        // chats because the chat canvas treats the seeded prefs as final.
        if (!hasSessionComposerPrefs(session.id)) {
          let resolvedMode = workspaceDefaultResponseMode;
          if (settingsQuery.isPending) {
            try {
              const settings =
                (await queryClient.fetchQuery({
                  queryKey: workspaceQueryKey(workspaceId, "settings"),
                  queryFn: listSettings,
                  staleTime: 30_000,
                })) as WorkspaceSetting[] | undefined;
              resolvedMode = readChatDefaultResponseMode(settings);
            } catch {
              // Keep the memoized value; settings may still resolve later
              // and the chat canvas restore-effect will re-seed.
            }
          }
          setSessionComposerPrefs(
            session.id,
            defaultComposerPrefsForResponseMode(resolvedMode),
          );
        }
        queryClient.setQueryData<Session[]>(workspaceQueryKey(workspaceId, "sessions"), (current) => [
          session,
          ...(current ?? []).filter((item) => item.id !== session.id),
        ]);
        const sidebarSession = toSidebarSession(session);
        if (projectId) {
          // Project-scoped chats appear immediately under the project.
          setProjects((current) =>
            current.map((entry) =>
              entry.id === projectId
                ? {
                    ...entry,
                    sessions: nestSidebarSessions(
                      [
                        sidebarSession,
                        ...flattenSidebarSessions(entry.sessions)
                          .filter((item) => item.id !== session.id)
                          .map(({ children: _children, ...item }) => item),
                      ],
                      sessionActivity,
                    ),
                  }
                : entry,
            ),
          );
        } else if (
          options.pendingPrompt ||
          options.learningNode
        ) {
          // Learning-entry paths already have content intent — list them.
          releaseDraftSession();
          setUngroupedSessions((current) =>
            nestSidebarSessions(
              [
                sidebarSession,
                ...flattenSidebarSessions(current)
                  .filter((item) => item.id !== session.id)
                  .map(({ children: _children, ...item }) => item),
              ],
              sessionActivity,
            ),
          );
        }
        if (options.canNavigate && !options.canNavigate()) return;
        if (options.learningNode) {
          rememberGraphVisit(workspaceId, options.learningNode.graphId, session.id);
          if (options.learningNode.nodeId) rememberGraphVisit(workspaceId, `${options.learningNode.graphId}/${options.learningNode.nodeId}`, session.id);
        }
        setActiveSessionId(session.id);
        setSelectedProjectId(project?.id);
        publishProjectContext(project, session.id);
        if (options.learningNode)
          publishLearningNodeContext({
            ...options.learningNode,
            sessionId: session.id,
          });
        const navigationState =
          options.pendingPrompt || options.learningNode
            ? {
                state: {
                  ...(options.pendingPrompt
                    ? { pendingPrompt: options.pendingPrompt }
                    : {}),
                  ...(options.learningNode
                    ? { learningNode: options.learningNode }
                    : {}),
                  ...(options.pendingGraphAction
                    ? { pendingGraphAction: options.pendingGraphAction }
                    : {}),
                },
              }
            : undefined;
        navigate(`${base}/chat/${session.id}`, navigationState);
        onNavigate?.();
      } catch (error) {
        const message = error instanceof Error ? error.message : translateUi("无法创建新对话", "Unable to create conversation");
        options.onError?.(message);
        toast.error(message);
      } finally {
        creatingConversationRef.current = false;
        setCreatingConversation(false);
      }
    },
    [
      base,
      navigate,
      onNavigate,
      pathname,
      projects,
      publishProjectContext,
      queryClient,
      releaseDraftSession,
      settingsQuery.isPending,
      sessionActivity,
      search,
      workspaceId,
      workspaceDefaultResponseMode, uiLocale()],
  );

  const graphRoute = useRef(`${pathname}${search}`);
  graphRoute.current = `${pathname}${search}`;
  const graphOpens = useRef(createGraphOpenCoordinator());
  useEffect(() => { graphOpens.current.invalidate(); }, [pathname, search]);
  const graphCreates = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => { const coordinator = graphOpens.current; return () => coordinator.invalidate(); }, [workspaceId]);
  const openLearningProject = useCallback(
    (request: LearningProjectRequest) => {
      const graphId = request.graphId?.trim();
      if (!graphId) return Promise.resolve();
      const openKey = JSON.stringify([workspaceId, graphId, request.nodeId, request.prompt, request.graphAction, request.intent]);
      const originRoute = graphRoute.current;
      return graphOpens.current.run(openKey, async (latestRequest) => {
        const isLatest = () => latestRequest() && graphRoute.current === originRoute;
        const record = await openGraphFolder(graphId);
        if (!isLatest()) return;
        queryClient.setQueryData<import("@/types/workflow").Project[]>(workspaceQueryKey(workspaceId, "projects"), current =>
          [record, ...(current ?? []).filter(item => item.id !== record.id)]);
        const project: SidebarProject = {
          id: record.id, title: record.title, status: record.status,
          graphId, graphTitle: request.title ?? record.title,
          goalId: record.primary_goal_id ?? undefined,
          isPinned: Boolean(record.is_pinned),
          position: record.position,
          lastActivityAt: record.last_activity_at ?? null,
          createdAt: record.created_at,
          sessions: [],
        };
        setProjects(current => current.some(item => item.id === project.id)
          ? current.map(item => item.id === project.id ? { ...item, ...project, sessions: item.sessions } : item)
          : [...current, project]);
        const remembered = graphVisit(workspaceId, request.nodeId ? `${graphId}/${request.nodeId}` : graphId)?.sessionId;
        const page = await listSessionPage({ project_id: project.id, graph_id: graphId, node_id: request.nodeId, session_kind: "main", roots_only: false, pinned_first: false });
        if (!isLatest()) return;
        // The server filters node_id; summaries intentionally omit current_node_id.
        // Validate the durable binding on the fetched detail below instead.
        const recent = pickGraphConversation(page.items, project.id, graphId, { rememberedSessionId: remembered });
        let detail: Session | undefined;
        const candidateIds = [...new Set([remembered, recent?.id].filter((id): id is string => Boolean(id)))];
        for (const candidateId of candidateIds) {
          let candidate: Session;
          try { candidate = await getSession(candidateId); } catch (error) {
            if (error instanceof Error && "status" in error && error.status === 404) continue;
            throw error;
          }
          if (!isLatest()) return;
          if (candidate.project_id === project.id && candidate.graph_id === graphId
            && candidate.status !== "archived" && candidate.session_kind !== "side"
            && (!request.nodeId || candidate.current_node_id === request.nodeId)) { detail = candidate; break; }
        }
        if (!isLatest()) return;
        setFolderOpen("project", project.id, true);
        setSelectedProjectId(project.id);
        window.dispatchEvent(new CustomEvent("learngraph:graph-folder-selected", { detail: { workspaceId, graphId, projectId: project.id } }));
        rememberGraphVisit(workspaceId, graphId, detail?.id);
        const explicitTask = Boolean(request.prompt || request.graphAction && request.graphAction !== "none");
        if (detail && (!explicitTask || request.intent === "study")) {
          window.dispatchEvent(new CustomEvent("learngraph:new-conversation"));
          updateSessionCaches(queryClient, workspaceId, detail);
          setActiveSessionId(detail.id);
          publishProjectContext(project, detail.id);
          if (request.nodeId) rememberGraphVisit(workspaceId, `${graphId}/${request.nodeId}`, detail.id);
          // Reused and newly-created destinations use the same one-shot route
          // contract; a context event alone only prefills the composer.
          navigate(`${base}/chat/${detail.id}`, request.prompt ? { state: {
            pendingPrompt: request.prompt.trim(),
            learningNode: { graphId, nodeId: request.nodeId, nodeLabel: request.nodeLabel },
            ...(request.graphAction ? { pendingGraphAction: request.graphAction } : {}),
          } } : undefined);
          onNavigate?.();
          return;
        }
        if (!request.nodeId && !explicitTask) {
          await createConversation({ projectId: project.id, project });
          return;
        }
        const creation = graphCreates.current.then(async () => {
          if (!isLatest()) return;
          await createConversation({
          projectId: project.id, project, pendingPrompt: request.prompt?.trim(), pendingGraphAction: request.graphAction,
          learningNode: { graphId, nodeId: request.nodeId, nodeLabel: request.nodeLabel },
          onError: request.onError, canNavigate: isLatest,
          });
        });
        graphCreates.current = creation.catch(() => undefined);
        await creation;
      });
    },
    [base, createConversation, navigate, onNavigate, publishProjectContext, queryClient, setFolderOpen, workspaceId],
  );

  useEffect(() => {
    const open = (event: Event) => {
      const detail = (event as CustomEvent<LearningProjectRequest>).detail ?? {};
      if (!detail.graphId?.trim() || !claimLearningNodeNavigation(event)) return;
      void openLearningProject(detail).catch((error) => {
        const message = error instanceof Error ? error.message : translateUi("无法打开学习对话", "Unable to open learning conversation");
        detail.onError?.(message);
        toast.error(message);
      });
    };
    window.addEventListener("learngraph:open-learning-project", open);
    return () =>
      window.removeEventListener("learngraph:open-learning-project", open);
  }, [openLearningProject]);

  async function moveSession(sessionId: string, projectId?: string) {
    const session =
      flattenSidebarSessions(ungroupedSessions).find(
        (item) => item.id === sessionId,
      ) ??
      projects
        .flatMap((project) => flattenSidebarSessions(project.sessions))
        .find((item) => item.id === sessionId);
    if (!session) return;
    // Moving detaches the session as a root in the target group; children stay
    // nested via parent_session_id and re-nest after the sessions refetch.
    const moved: SidebarSession = {
      ...session,
      children: undefined,
      parent_session_id: session.parent_session_id ?? null,
    };
    setProjects((current) =>
      current.map((project) => {
        const remaining = nestSidebarSessions(
          flattenSidebarSessions(project.sessions)
            .filter((item) => item.id !== sessionId)
            .map(({ children: _children, ...item }) => item),
          sessionActivity,
        );
        if (project.id !== projectId) return { ...project, sessions: remaining };
        return {
          ...project,
          lastActivityAt: new Date().toISOString(),
          sessions: nestSidebarSessions(
            [
              moved,
              ...flattenSidebarSessions(remaining).map(
                ({ children: _children, ...item }) => item,
              ),
            ],
            sessionActivity,
          ),
        };
      }),
    );
    setUngroupedSessions((current) => {
      const remaining = nestSidebarSessions(
        flattenSidebarSessions(current)
          .filter((item) => item.id !== sessionId)
          .map(({ children: _children, ...item }) => item),
        sessionActivity,
      );
      if (projectId) return remaining;
      return nestSidebarSessions(
        [
          moved,
          ...flattenSidebarSessions(remaining).map(
            ({ children: _children, ...item }) => item,
          ),
        ],
        sessionActivity,
      );
    });
    if (draftSessionId.current === sessionId) releaseDraftSession(sessionId);
    if (sessionId === activeSessionId)
      publishProjectContext(
        projectId
          ? projects.find((project) => project.id === projectId)
          : undefined,
        sessionId,
      );
    try {
      await assignSessionProject(sessionId, projectId ?? null);
      await scheduleSessionRefresh(queryClient, workspaceId);
    } catch (error) {
      toast.error(error instanceof Error ? error : translateUi("移动对话失败", "Failed to move conversation"));
      await sessionsQuery.refetch();
    }
  }

  function closeDeleteDialog() {
    deleteRequestId.current += 1;
    deleteImpactAbortRef.current?.abort();
    deleteImpactAbortRef.current = null;
    setDeleteTarget(undefined);
    setDeleteImpact(undefined);
    setDeleteImpactError(undefined);
    setDeleteImpactLoading(false);
  }

  async function requestDeletion(target: SidebarDeleteTarget) {
    const requestId = deleteRequestId.current + 1;
    deleteRequestId.current = requestId;
    deleteImpactAbortRef.current?.abort();
    const abortController = new AbortController();
    deleteImpactAbortRef.current = abortController;
    setDeleteTarget(target);
    setDeleteImpact(undefined);
    setDeleteImpactError(undefined);
    setDeleteImpactLoading(true);
    try {
      if (target.kind === "mixed_batch") {
        const projectImpacts = await Promise.all(
          target.projects.map((project) =>
            getProjectDeleteImpact(project.id, { signal: abortController.signal }),
          ),
        );
        const sessionImpact = target.sessions.length
          ? await getSessionBatchDeleteImpact(
              target.sessions.map((session) => session.id),
              { signal: abortController.signal },
            )
          : undefined;
        const impact = mergeDeleteImpacts(
          [
            target.projects.length
              ? translateUi("{v0} 个项目", "{v0} projects", { v0: String(target.projects.length) })
              : null,
            target.sessions.length
              ? translateUi("{v0} 个对话", "{v0} conversations", { v0: String(target.sessions.length) })
              : null,
          ]
            .filter(Boolean)
            .join(" + "),
          [
            ...projectImpacts,
            ...(sessionImpact ? [sessionImpact] : []),
          ],
        );
        if (deleteRequestId.current === requestId) {
          setDeleteTarget({
            ...target,
            projectImpacts,
            sessionImpact,
          });
          setDeleteImpact(impact);
        }
        return;
      }
      const impact =
        target.kind === "session"
          ? await getSessionDeleteImpact(target.session.id, {
              signal: abortController.signal,
            })
          : target.kind === "session_batch"
            ? await getSessionBatchDeleteImpact(
                target.sessions.map((session) => session.id),
                { signal: abortController.signal },
              )
            : await getProjectDeleteImpact(target.project.id, {
                signal: abortController.signal,
              });
      if (deleteRequestId.current === requestId) setDeleteImpact(impact);
    } catch (error) {
      if (deleteRequestId.current === requestId && !abortController.signal.aborted)
        setDeleteImpactError(
          error instanceof Error ? error.message : translateUi("无法检查删除影响", "Unable to check deletion impact"),
        );
    } finally {
      if (deleteRequestId.current === requestId) {
        if (deleteImpactAbortRef.current === abortController) {
          deleteImpactAbortRef.current = null;
        }
        setDeleteImpactLoading(false);
      }
    }
  }

  async function confirmDeletion() {
    if (!deleteTarget || !deleteImpact || deleteConfirming) return;
    setDeleteConfirming(true);
    setDeleteImpactError(undefined);
    try {
      const removedSessionIds = new Set(
        deleteTarget.kind === "session"
          ? [deleteTarget.session.id]
          : deleteTarget.kind === "session_batch"
            ? deleteTarget.sessions.map((session) => session.id)
            : deleteTarget.kind === "mixed_batch"
              ? [
                  ...deleteTarget.sessions.map((session) => session.id),
                  ...deleteTarget.projects.flatMap((project) =>
                    flattenSidebarSessions(project.sessions).map(
                      (session) => session.id,
                    ),
                  ),
                ]
              : flattenSidebarSessions(deleteTarget.project.sessions).map(
                  (session) => session.id,
                ),
      );
      const removedProjectIds = new Set(
        deleteTarget.kind === "project"
          ? [deleteTarget.project.id]
          : deleteTarget.kind === "mixed_batch"
            ? deleteTarget.projects.map((project) => project.id)
            : [],
      );
      const deletingActiveSession = removedSessionIds.has(activeSessionId);

      if (deleteTarget.kind === "session") {
        await deleteSessionRecord(
          deleteTarget.session.id,
          deleteImpact.confirmation_text,
        );
        if (draftSessionId.current === deleteTarget.session.id)
          releaseDraftSession(deleteTarget.session.id);
        setProjects((current) =>
          current.map((project) => ({
            ...project,
            sessions: nestSidebarSessions(
              flattenSidebarSessions(project.sessions)
                .filter((session) => session.id !== deleteTarget.session.id)
                .map(({ children: _children, ...session }) => session),
              sessionActivity,
            ),
          })),
        );
        setUngroupedSessions((current) =>
          nestSidebarSessions(
            flattenSidebarSessions(current)
              .filter((session) => session.id !== deleteTarget.session.id)
              .map(({ children: _children, ...session }) => session),
            sessionActivity,
          ),
        );
      } else if (deleteTarget.kind === "session_batch") {
        await deleteSessionsBatch(
          deleteTarget.sessions.map((session) => session.id),
          deleteImpact.confirmation_text,
        );
        if (
          draftSessionId.current &&
          removedSessionIds.has(draftSessionId.current)
        ) {
          releaseDraftSession(draftSessionId.current);
        }
        setProjects((current) =>
          current.map((project) => ({
            ...project,
            sessions: nestSidebarSessions(
              flattenSidebarSessions(project.sessions)
                .filter((session) => !removedSessionIds.has(session.id))
                .map(({ children: _children, ...session }) => session),
              sessionActivity,
            ),
          })),
        );
        setUngroupedSessions((current) =>
          nestSidebarSessions(
            flattenSidebarSessions(current)
              .filter((session) => !removedSessionIds.has(session.id))
              .map(({ children: _children, ...session }) => session),
            sessionActivity,
          ),
        );
      } else if (deleteTarget.kind === "mixed_batch") {
        // Projects first so their nested sessions are cleaned with the project API.
        for (let index = 0; index < deleteTarget.projects.length; index += 1) {
          const project = deleteTarget.projects[index];
          const impact = deleteTarget.projectImpacts[index];
          if (!impact) throw new Error(translateUi("缺少项目「{v0}」的删除确认。", "Deletion confirmation is missing for project “{v0}”.", { v0: String(project.title) }));
          await deleteProjectRecord(project.id, impact.confirmation_text);
        }
        if (deleteTarget.sessions.length && deleteTarget.sessionImpact) {
          await deleteSessionsBatch(
            deleteTarget.sessions.map((session) => session.id),
            deleteTarget.sessionImpact.confirmation_text,
          );
        }
        if (
          draftSessionId.current &&
          removedSessionIds.has(draftSessionId.current)
        ) {
          releaseDraftSession(draftSessionId.current);
        }
        setProjects((current) =>
          current
            .filter((project) => !removedProjectIds.has(project.id))
            .map((project) => ({
              ...project,
              sessions: nestSidebarSessions(
                flattenSidebarSessions(project.sessions)
                  .filter((session) => !removedSessionIds.has(session.id))
                  .map(({ children: _children, ...session }) => session),
                sessionActivity,
              ),
            })),
        );
        setUngroupedSessions((current) =>
          nestSidebarSessions(
            flattenSidebarSessions(current)
              .filter((session) => !removedSessionIds.has(session.id))
              .map(({ children: _children, ...session }) => session),
            sessionActivity,
          ),
        );
      } else {
        await deleteProjectRecord(
          deleteTarget.project.id,
          deleteImpact.confirmation_text,
        );
        setProjects((current) =>
          current.filter((project) => project.id !== deleteTarget.project.id),
        );
      }

      if (deletingActiveSession) {
        const nextSession = sessionsQuery.data?.find(
          (session) =>
            session.status !== "archived" &&
            !removedSessionIds.has(session.id) &&
            !(session.project_id && removedProjectIds.has(session.project_id)),
        );
        setActiveSessionId(nextSession?.id ?? "");
        publishProjectContext(
          findProjectForSession(projects, nextSession?.id),
          nextSession?.id,
        );
        navigate(
          nextSession ? `${base}/chat/${nextSession.id}` : `${base}/chat/new`,
          { replace: true },
        );
        onNavigate?.();
      }

      removeSessionsFromCaches(queryClient, workspaceId, removedSessionIds);
      if (removedProjectIds.size) {
        queryClient.setQueryData<Array<{ id: string }>>(
          workspaceQueryKey(workspaceId, "projects"),
          (previous) => previous?.filter((item) => !removedProjectIds.has(item.id)),
        );
      }

      window.dispatchEvent(new CustomEvent('learngraph:sessions-deleted', {
        detail: { workspaceId, sessionIds: [...removedSessionIds], projectIds: [...removedProjectIds] },
      }));
      toast.success(
        deleteTarget.kind === "session"
          ? translateUi("已删除对话「{v0}」", "Deleted conversation “{v0}”", { v0: String(deleteTarget.session.title) })
          : deleteTarget.kind === "session_batch"
            ? translateUi("已批量删除 {v0} 个对话", "Deleted {v0} conversations", { v0: String(deleteTarget.sessions.length) })
            : deleteTarget.kind === "mixed_batch"
              ? translateUi("已删除 {v0} 个项目与 {v1} 个对话", "Deleted {v0} projects and {v1} conversations", { v0: String(deleteTarget.projects.length), v1: String(deleteTarget.sessions.length) })
              : translateUi("已删除项目「{v0}」及相关影响", "Deleted project “{v0}” and related items", { v0: String(deleteTarget.project.title) }),
      );
      closeDeleteDialog();
      // Reconcile server caches asynchronously after closing the modal so a
      // slow background refresh never keeps the delete dialog locked.
      void Promise.allSettled([
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "projects") }),
        scheduleSessionRefresh(queryClient, workspaceId),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "memory") }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "memories") }),
        queryClient.invalidateQueries({ queryKey: ["memory-pending"] }),
        queryClient.invalidateQueries({ queryKey: ["memory-drafts"] }),
        queryClient.invalidateQueries({ queryKey: ["memory-episodes"] }),
        queryClient.invalidateQueries({ queryKey: ["memory-context-manifests"] }),
      ]);
    } catch (error) {
      setDeleteImpactError(
        error instanceof Error ? error.message : translateUi("删除失败，请稍后重试", "Deletion failed. Please try again later"),
      );
    } finally {
      setDeleteConfirming(false);
    }
  }

  const [projectRename, setProjectRename] = useState<{ project: SidebarProject; title: string } | null>(null);
  const [renamingProject, setRenamingProject] = useState(false);

  async function renameProject() {
    if (!projectRename || renamingProject) return;
    const { project } = projectRename;
    const title = projectRename.title.trim();
    if (!title || title === project.title) return;
    setRenamingProject(true);
    try {
      await updateProjectRecord(project.id, { title });
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "projects") });
      toast.success(translateUi("项目名称已更新", "Project renamed"));
      setProjectRename(null);
    } catch (error) {
      toast.error(error instanceof Error ? error : translateUi("项目改名失败", "Failed to rename project"));
    } finally {
      setRenamingProject(false);
    }
  }

  function patchSidebarSessionTree(
    sessions: SidebarSession[],
    sessionId: string,
    patch: Partial<SidebarSession>,
  ): SidebarSession[] {
    let changed = false;
    const next = sessions.map((session) => {
      if (session.id === sessionId) {
        changed = true;
        return { ...session, ...patch };
      }
      if (!session.children?.length) return session;
      const children = patchSidebarSessionTree(
        session.children,
        sessionId,
        patch,
      );
      if (children === session.children) return session;
      changed = true;
      return { ...session, children };
    });
    return changed ? next : sessions;
  }

  function patchSidebarSession(sessionId: string, patch: Partial<SidebarSession>) {
    setProjects(current => current.map(project => {
      const sessions = patchSidebarSessionTree(project.sessions, sessionId, patch);
      return sessions === project.sessions ? project : { ...project, sessions };
    }));
    setUngroupedSessions(current => patchSidebarSessionTree(current, sessionId, patch));
  }
  const pendingSessionMutations = useRef(new Set<string>());

  async function renameSession(session: SidebarSession, title: string) {
    const nextTitle = title.trim();
    if (!nextTitle || nextTitle === session.title) return true;
    try {
      const updated = await updateSession(session.id, { title: nextTitle });
      patchSidebarSession(session.id, { title: updated.title });
      updateSessionCaches(queryClient, workspaceId, updated);
      toast.success(translateUi("对话名称已更新", "Conversation renamed"));
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error : translateUi("对话改名失败", "Failed to rename conversation"));
      return false;
    }
  }

  async function toggleSessionPin(session: SidebarSession) {
    if (pendingSessionMutations.current.has(session.id)) return;
    pendingSessionMutations.current.add(session.id);
    patchSidebarSession(session.id, { pinned: !session.pinned });
    try {
      const updated = await updateSession(session.id, { pinned: !session.pinned });
      patchSidebarSession(session.id, { pinned: updated.pinned });
      updateSessionCaches(queryClient, workspaceId, updated);
      toast.success(updated.pinned ? translateUi("对话已置顶", "Conversation pinned") : translateUi("已取消置顶", "Unpinned"));
    } catch (error) {
      patchSidebarSession(session.id, { pinned: session.pinned });
      toast.error(error instanceof Error ? error : translateUi("置顶状态更新失败", "Failed to update pin status"));
    } finally {
      pendingSessionMutations.current.delete(session.id);
    }
  }

  async function toggleSessionArchive(session: SidebarSession) {
    try {
      const updated = session.status === "archived"
        ? await restoreSession(session.id)
        : await archiveSession(session.id);
      patchSidebarSession(session.id, {
        status: updated.status,
      });
      updateSessionCaches(queryClient, workspaceId, updated);
      void sessionNavigator.refetch();
      toast.success(session.status === "archived" ? translateUi("对话已恢复", "Conversation restored") : translateUi("对话已归档", "Conversation archived"));
    } catch (error) {
      toast.error(error instanceof Error ? error : translateUi("对话状态更新失败", "Failed to update conversation status"));
    }
  }

  async function shareSession(session: SidebarSession) {
    setShareTarget(session);
  }

  async function toggleProjectArchive(project: SidebarProject) {
    try {
      if (project.status === "archived") await restoreProject(project.id);
      else await archiveProject(project.id);
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "projects") });
      toast.success(
        project.status === "archived" ? translateUi("项目已恢复", "Project restored") : translateUi("项目已归档", "Project archived"),
      );
    } catch (error) {
      toast.error(error instanceof Error ? error : translateUi("项目状态更新失败", "Failed to update project status"));
    }
  }

  const savingProjectSort = useRef(false);
  async function changeProjectSortMode(mode: ProjectSortMode) {
    const scope = preferenceScope(workspaceId);
    if (!scope.enabled || savingProjectSort.current) return;
    savingProjectSort.current = true;
    try {
      await queryClient.cancelQueries({ queryKey: settingsQueryKey });
      const saved = await patchUiPreferences({ sidebar_project_sort: mode }, { headers: scope.headers });
      queryClient.setQueryData<WorkspaceSetting[]>(settingsQueryKey, (current) => {
        const existing = current?.find((item) => item.key === saved.key);
        if (existing && Date.parse(existing.updated_at) > Date.parse(saved.updated_at)) return current;
        return [...(current ?? []).filter((item) => item.key !== saved.key), saved];
      });
      void queryClient.invalidateQueries({ queryKey: settingsQueryKey });
    } catch (error) {
      toast.error(error instanceof Error ? error : translateUi("排序偏好保存失败", "Failed to save sort preference"));
    } finally {
      savingProjectSort.current = false;
    }
  }

  async function toggleProjectPin(project: SidebarProject) {
    const nextPinned = !project.isPinned;
    const nextPosition = nextPinned
      ? Math.max(-1, ...projects.filter((item) => item.isPinned).map((item) => item.position ?? 0)) + 1
      : 0;
    setProjects((current) =>
      current.map((item) =>
        item.id === project.id
          ? { ...item, isPinned: nextPinned, position: nextPosition }
          : item,
      ),
    );
    try {
      const updated = await updateProjectRecord(project.id, { is_pinned: nextPinned });
      setProjects((current) =>
        current.map((item) =>
          item.id === project.id
            ? {
                ...item,
                isPinned: Boolean(updated.is_pinned),
                position: updated.position,
                lastActivityAt: updated.last_activity_at ?? item.lastActivityAt,
              }
            : item,
        ),
      );
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "projects") });
      toast.success(nextPinned ? translateUi("项目已置顶", "Project pinned") : translateUi("已取消置顶", "Unpinned"));
    } catch (error) {
      setProjects((current) =>
        current.map((item) =>
          item.id === project.id
            ? { ...item, isPinned: project.isPinned, position: project.position }
            : item,
        ),
      );
      toast.error(error instanceof Error ? error : translateUi("置顶状态更新失败", "Failed to update pin status"));
    }
  }

  async function reorderPinnedProjectList(projectIds: string[]) {
    const previous = projects;
    const posById = new Map(projectIds.map((id, index) => [id, index]));
    setProjects((current) =>
      current.map((item) =>
        posById.has(item.id) ? { ...item, position: posById.get(item.id)! } : item,
      ),
    );
    try {
      const updated = await reorderPinnedProjects(projectIds);
      queryClient.setQueryData(
        workspaceQueryKey(workspaceId, "projects", projectSortMode),
        updated,
      );
    } catch (error) {
      setProjects(previous);
      toast.error(error instanceof Error ? error : translateUi("置顶排序更新失败", "Failed to update pin order"));
    }
  }

  async function batchArchiveSelection(targetProjects: SidebarProject[], targetSessions: SidebarSession[]) {
    const projectResults = await Promise.allSettled(
      targetProjects.map((project) =>
        project.status === "archived" ? restoreProject(project.id) : archiveProject(project.id),
      ),
    );
    const sessionResults = await Promise.allSettled(
      targetSessions.map(async (session) => {
        const updated =
          session.status === "archived"
            ? await restoreSession(session.id)
            : await archiveSession(session.id);
        patchSidebarSession(session.id, { status: updated.status });
        updateSessionCaches(queryClient, workspaceId, updated);
        return updated;
      }),
    );
    const total = projectResults.length + sessionResults.length;
    const failed = [...projectResults, ...sessionResults].filter((r) => r.status === "rejected").length;
    if (targetProjects.length) {
      await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "projects") });
    }
    await scheduleSessionRefresh(queryClient, workspaceId);
    if (failed === 0) toast.success(translateUi("已归档 {v0} 项", "Archived {v0} items", { v0: String(total) }));
    else if (failed < total) toast.warning(translateUi("已处理 {v0} 项，{v1} 项失败", "Processed {v0} items; {v1} failed", { v0: String(total - failed), v1: String(failed) }));
    else toast.error(translateUi("批量归档失败", "Failed to archive selection"));
  }

  async function batchMoveSessions(targetSessions: SidebarSession[], projectId?: string) {
    const results = await Promise.allSettled(
      targetSessions.map((session) => assignSessionProject(session.id, projectId ?? null)),
    );
    const failed = results.filter((r) => r.status === "rejected").length;
    await scheduleSessionRefresh(queryClient, workspaceId);
    if (failed === 0) {
      toast.success(projectId ? translateUi("已移动 {v0} 个对话", "Moved {v0} conversations", { v0: String(targetSessions.length) }) : translateUi("已移出 {v0} 个对话", "Removed {v0} conversations", { v0: String(targetSessions.length) }));
    } else if (failed < targetSessions.length) {
      toast.warning(translateUi("已移动 {v0} 个对话，{v1} 个失败", "Moved {v0} conversations; {v1} failed", { v0: String(targetSessions.length - failed), v1: String(failed) }));
    } else {
      toast.error(translateUi("批量移动对话失败", "Failed to move selected conversations"));
    }
  }

  async function batchToggleSessionPin(targetSessions: SidebarSession[], pinned: boolean) {
    const candidates = targetSessions.filter((session) => Boolean(session.pinned) !== pinned);
    const targets = candidates.length ? candidates : targetSessions;
    const results = await Promise.allSettled(
      targets.map(async (session) => {
        const updated = await updateSession(session.id, { pinned });
        patchSidebarSession(session.id, { pinned: updated.pinned });
        updateSessionCaches(queryClient, workspaceId, updated);
        return updated;
      }),
    );
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed === 0) {
      toast.success(pinned ? translateUi("已置顶 {v0} 个对话", "Pinned {v0} conversations", { v0: String(targets.length) }) : translateUi("已取消置顶 {v0} 个对话", "Unpinned {v0} conversations", { v0: String(targets.length) }));
    } else if (failed < targets.length) {
      toast.warning(translateUi("已更新 {v0} 个对话，{v1} 个失败", "Updated {v0} conversations; {v1} failed", { v0: String(targets.length - failed), v1: String(failed) }));
    } else {
      toast.error(translateUi("批量更新置顶状态失败", "Failed to update pin status for selection"));
    }
  }

  // Pin only "新对话"; remaining primary nav scrolls with the session list.
  const { isEn, tx } = useI18n();
  const pinnedNavItem = nav.find((item) => item.path === "chat/new");
  const scrollNav = nav.filter((item) => item.path !== "chat/new");

  function renderNavItem(item: NavItem) {
    const Icon = item.icon;
    const displayLabel = isEn ? item.labelEn : item.label;
    // "新对话" is a create action, not a route section — never keep the
    // selected chip when the user is browsing a historical session.
    const active =
      item.path === "chat/new" ? false : isNavActive(pathname, item);
    const className = cn(
      "flex w-full items-center gap-3 rounded-xl px-3 py-2 text-sm transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
      collapsed && !mobile && "h-10 px-0",
      active &&
        "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
    );
    if (item.path === "chat/new") {
      return (
        <button
          aria-label={tx("新建对话", "New chat")}
          className={className}
          data-nav-label={item.label}
          disabled={creatingConversation}
          key={`${item.label}-${item.path}`}
          onClick={() =>
            void createConversation({
              projectId: selectedProjectId,
              fromNewConversationNav: true,
            })
          }
          type="button"
        >
          <Icon
            className="size-4.5 shrink-0"
            strokeWidth={2.25}
          />
          <span className="sidebar-text">
            {creatingConversation ? tx("创建中…", "Creating…") : displayLabel}
          </span>
        </button>
      );
    }
    return (
      <NavLink
        aria-label={displayLabel}
        className={className}
        data-nav-label={item.label}
        key={`${item.label}-${item.path}`}
        onClick={onNavigate}
        to={`${base}/${item.path}`}
      >
        <Icon
          className={cn("size-4.5 shrink-0", active && "text-primary")}
          strokeWidth={2.25}
        />
        <span className="sidebar-text">{displayLabel}</span>
      </NavLink>
    );
  }

  return (
    <div
      className={cn(
        "sidebar-nav flex h-full flex-col bg-sidebar px-3 py-4 text-sidebar-foreground",
        collapsed && "is-collapsed",
        mobile && "is-mobile",
      )}
      data-sidebar-state={collapsed && !mobile ? "collapsed" : "expanded"}
    >
      <div className="sidebar-nav__top flex items-center justify-between">
        {collapsed && !mobile ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                aria-label={translateUi("展开侧边栏", "Expand sidebar")}
                aria-expanded={false}
                className="sidebar-brand flex items-center gap-2 px-2 py-2"
                data-sidebar-toggle="expand"
                onClick={onCollapse}
                variant="ghost"
              >
                <span aria-hidden="true" className="sidebar-brand__mark grid place-items-center rounded-full!">
                  <Network className="size-4" />
                </span>
                <span className="sidebar-text text-lg font-semibold">
                  LearnGraph
                </span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right">{translateUi("展开侧边栏", "Expand sidebar")}</TooltipContent>
          </Tooltip>
        ) : (
          <div className="sidebar-brand-group">
          <Link
            className="sidebar-brand flex items-center gap-2 px-2 py-2"
            onClick={onNavigate}
            to={`${base}/home`}
          >
            <span aria-hidden="true" className="sidebar-brand__mark grid place-items-center">
              <Network className="size-4" />
            </span>
            <span className="sidebar-text text-lg font-semibold">
              LearnGraph
            </span>
          </Link>
          <SidebarVersion isSystemAdmin={isSystemAdmin} />
          </div>
        )}
        <div className="sidebar-nav__top-actions">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button aria-label={tx("搜索文件、对话和消息", "Search files, chats, and messages")} aria-haspopup="dialog" className="sidebar-nav__search" onClick={() => setSearchOpen(true)} size="icon-sm" variant="ghost"><Search className="size-4.5" /></Button>
            </TooltipTrigger>
            <TooltipContent side={collapsed && !mobile ? "right" : "bottom"}>{tx("搜索文件、对话和消息", "Search files, chats, and messages")}</TooltipContent>
          </Tooltip>
          {!mobile && !collapsed ? (
            <Button
              aria-label={tx("折叠侧边栏", "Collapse sidebar")}
              aria-expanded={true}
              data-sidebar-toggle="collapse"
              onClick={onCollapse}
              size="icon-sm"
              title={tx("折叠侧边栏", "Collapse sidebar")}
              variant="ghost"
            >
              <PanelLeftClose />
            </Button>
          ) : null}
        </div>
      </div>
      {searchOpen ? <Suspense fallback={null}><WorkspaceSearchDialog open onOpenChange={setSearchOpen} onNavigate={onNavigate} workspaceId={workspaceId} /></Suspense> : null}

      {/* Only "新对话" stays pinned; remaining nav + sessions share one scroller. */}
      {pinnedNavItem ? (
        <div className="sidebar-nav__primary mt-4">
          {renderNavItem(pinnedNavItem)}
        </div>
      ) : null}

      <div className="sidebar-nav__scroll">
        {scrollNav.length || moreNav.length ? (
          <nav
            aria-label={tx("主导航", "Primary navigation")}
            className={cn("space-y-1", !pinnedNavItem && "mt-4")}
          >
            {scrollNav.map((item) => renderNavItem(item))}
            {moreNav.length ? (
              <div className="sidebar-nav__more mt-1">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      aria-label={tx("更多", "More")}
                      className={cn(
                        "w-full justify-start gap-3 rounded-xl px-3",
                        moreActive &&
                          "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
                      )}
                      size="sm"
                      variant="ghost"
                    >
                      <MoreHorizontal className="size-4.5" strokeWidth={2.25} />
                      <span className="sidebar-text">{tx("更多", "More")}</span>
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-52">
                    {moreNav.map((item) => {
                      const Icon = item.icon;
                      return (
                        <DropdownMenuItem
                          key={`${item.label}-${item.path}`}
                          onSelect={() => {
                            navigate(`${base}/${item.path}`);
                            onNavigate?.();
                          }}
                        >
                          <Icon className="size-4" strokeWidth={2.25} />
                          {isEn ? item.labelEn : item.label}
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            ) : null}
          </nav>
        ) : null}

        <SessionProjects
          projectPaging={{ hasMore: Boolean(projectPages.hasNextPage), pending: projectPages.isFetching, failed: projectPages.isError, load: () => { if (!projectPages.isFetching) void (projectPages.data ? projectPages.fetchNextPage() : projectPages.refetch()); } }}
          navigator={sessionNavigator}
          activeSessionId={activeSessionId}
          creatingConversation={creatingConversation}
          folderState={folderState}
          selectedProjectId={selectedProjectId}
          onToggleFolder={setFolderOpen}
          onToggleFolders={setFoldersOpen}
          workspaceId={workspaceId}
          onCreateConversation={(projectId) => {
            const targetProjectId = projectId === null ? undefined : projectId ?? selectedProjectId;
            return createConversation({
              projectId: targetProjectId,
            });
          }}
          onCreateProject={async (title, localPath) => {
            const created = await createProjectRecord({ title, ...(localPath ? { local_path: localPath } : {}) });
            await queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "projects") });
            return created.id;
          }}
          onRequestProjectDeletion={(project) =>
            void requestDeletion({ kind: "project", project })
          }
          onRenameProject={async (project) => setProjectRename({ project, title: project.title })}
          onToggleProjectArchive={toggleProjectArchive}
          onMoveSession={moveSession}
          onRequestSessionDeletion={(session) =>
            void requestDeletion({ kind: "session", session })
          }
          onRenameSession={renameSession}
          onToggleSessionPin={(session) => void toggleSessionPin(session)}
          onToggleSessionArchive={(session) => void toggleSessionArchive(session)}
          onShareSession={(session) => void shareSession(session)}
          onOpenSessionInSplit={(session) => {
            const inChat = pathname.includes("/chat/");
            const params = new URLSearchParams(inChat ? search : "");
            params.set(WORKSPACE_SPLIT_SESSION_PARAM, session.id);
            navigate({ pathname: inChat ? pathname : `/w/${encodeURIComponent(workspaceId)}/chat/new`, search: params.toString() });
            onNavigate?.();
          }}
          onRequestSessionBatchDeletion={(sessions) =>
            void requestDeletion({ kind: "session_batch", sessions })
          }
          onRequestMixedBatchDeletion={(projects, sessions) =>
            void requestDeletion({
              kind: "mixed_batch",
              projects,
              sessions,
              projectImpacts: [],
            })
          }
          onBatchArchive={batchArchiveSelection}
          onBatchMoveSessions={batchMoveSessions}
          onBatchToggleSessionPin={batchToggleSessionPin}
          onSelectSession={(sessionId, project) => {
            markSessionViewed(sessionId);
            setActiveSessionId(sessionId);
            setSelectedProjectId(project?.id);
            publishProjectContext(project, sessionId);
            navigate(`${base}/chat/${sessionId}`);
            onNavigate?.();
          }}
          onSelectProject={(projectId) => setSelectedProjectId(projectId)}
          projectSortMode={projectSortMode}
          onChangeProjectSortMode={(mode) => void changeProjectSortMode(mode)}
          onToggleProjectPin={(project) => void toggleProjectPin(project)}
          onReorderPinnedProjects={(ids) => void reorderPinnedProjectList(ids)}
          onOpenArchivedProjects={() => {
            navigate(`${base}/settings/archived-sessions?tab=projects`);
            onNavigate?.();
          }}
          projects={projects}
          ungroupedSessions={ungroupedSessions}
        />
      </div>

      <Dialog open={projectRename !== null} onOpenChange={(open) => { if (!open && !renamingProject) setProjectRename(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{translateUi("重命名项目", "Rename project")}</DialogTitle><DialogDescription>{translateUi("输入新的项目名称。", "Enter a new project name.")}</DialogDescription></DialogHeader>
          <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); void renameProject(); }}>
            <Label htmlFor="sidebar-project-new-name">{translateUi("项目名称", "Project name")}</Label>
            <Input id="sidebar-project-new-name" value={projectRename?.title ?? ""} onChange={(event) => { const title = event.currentTarget.value; setProjectRename((current) => current ? { ...current, title } : null); }} disabled={renamingProject} required />
            <DialogFooter>
              <Button type="button" variant="outline" disabled={renamingProject} onClick={() => setProjectRename(null)}>{translateUi("取消", "Cancel")}</Button>
              <Button type="submit" disabled={renamingProject || !projectRename?.title.trim() || projectRename.title.trim() === projectRename.project.title}>{renamingProject ? translateUi("保存中…", "Saving…") : translateUi("保存", "Save")}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <DeleteImpactDialog
        confirmLabel={
          deleteTarget?.kind === "project"
            ? translateUi("删除项目", "Delete project")
            : deleteTarget?.kind === "session_batch"
              ? translateUi("删除 {v0} 个对话", "Delete {v0} conversations", { v0: String(deleteTarget.sessions.length) })
              : deleteTarget?.kind === "mixed_batch"
                ? translateUi("删除选中项", "Delete selection")
                : translateUi("删除对话", "Delete conversation")
        }
        error={deleteImpactError}
        impact={deleteImpact}
        isConfirming={deleteConfirming}
        isLoading={deleteImpactLoading}
        objectLabel={
          deleteTarget?.kind === "project"
            ? deleteTarget.project.title
            : deleteTarget?.kind === "session_batch"
              ? translateUi("{v0} 个对话", "{v0} conversations", { v0: String(deleteTarget.sessions.length) })
              : deleteTarget?.kind === "mixed_batch"
                ? [
                    deleteTarget.projects.length
                      ? translateUi("{v0} 个项目", "{v0} projects", { v0: String(deleteTarget.projects.length) })
                      : null,
                    deleteTarget.sessions.length
                      ? translateUi("{v0} 个对话", "{v0} conversations", { v0: String(deleteTarget.sessions.length) })
                      : null,
                  ]
                    .filter(Boolean)
                    .join("、")
                : (deleteTarget?.session.title ?? translateUi("对话", "Conversation"))
        }
        onConfirm={confirmDeletion}
        onOpenChange={(open) => {
          if (!open && !deleteConfirming) closeDeleteDialog();
        }}
        open={Boolean(deleteTarget)}
        title={
          deleteTarget?.kind === "project"
            ? translateUi("永久删除项目「{v0}」？", "Permanently delete project “{v0}”?", { v0: String(deleteTarget.project.title) })
            : deleteTarget?.kind === "session_batch"
              ? translateUi("永久删除选中的 {v0} 个对话？", "Permanently delete {v0} selected conversations?", { v0: String(deleteTarget.sessions.length) })
              : deleteTarget?.kind === "mixed_batch"
                ? translateUi("永久删除选中的 {v0} 个项目与 {v1} 个对话？", "Permanently delete {v0} selected projects and {v1} conversations?", { v0: String(deleteTarget.projects.length), v1: String(deleteTarget.sessions.length) })
                : deleteTarget
                  ? translateUi("永久删除对话「{v0}」？", "Permanently delete conversation “{v0}”?", { v0: String(deleteTarget.session.title) })
                  : undefined
        }
      />
      <SessionShareDialog
        onOpenChange={(next) => {
          if (!next) setShareTarget(null);
        }}
        open={Boolean(shareTarget)}
        sessionId={shareTarget?.id ?? ""}
        sessionTitle={shareTarget?.title ?? ""}
      />
      <UserMenu
        collapsed={collapsed}
        mobile={mobile}
        onNavigate={onNavigate}
      />
    </div>
  );
}

/**
 * 侧栏是一棵重树（项目 / 会话树 + 各自查询）。抽屉开合这类外壳状态变化不该让
 * 它整棵重渲染 —— 手机上它甚至是隐藏的，却要为此花掉几十毫秒。
 */
const MemoSidebarNav = memo(SidebarNav);


function UserMenu({
  mobile = false,
  collapsed = false,
  onNavigate,
}: {
  mobile?: boolean;
  collapsed?: boolean;
  /** 手机抽屉里由外壳传入：菜单项跳转前先收起抽屉，别让抽屉留在设置面板背后。 */
  onNavigate?: () => void;
}) {
  const { tx } = useI18n();
  const { logout, username, avatarUrl, workspaceId, workspaceName } = useAuth();
  const showLogout = useCanLogOut();
  const navigate = useNavigate();
  const defaultAvatar = defaultUserAvatar(username);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={tx(`打开用户菜单（${username}）`, `Open user menu (${username})`)}
          className={cn(
            "sidebar-user-menu mt-auto h-auto w-full shrink-0 justify-start gap-3 overflow-hidden rounded-xl px-2 py-2",
            collapsed && !mobile && "px-0",
          )}
          variant="ghost"
        >
          <Avatar
            className={cn(
              "shrink-0",
              collapsed && !mobile ? "size-6" : "size-8",
            )}
          >
            {avatarUrl ? <AvatarImage alt={translateUi("{v0}的头像", "{v0}'s avatar", { v0: String(username) })} src={avatarUrl} /> : null}
            <AvatarFallback className="sidebar-user-avatar text-xs font-semibold" data-avatar-tone={defaultAvatar.tone}>
              {defaultAvatar.initial}
            </AvatarFallback>
          </Avatar>
          <span className="sidebar-text min-w-0 flex-1 overflow-hidden text-left">
            <span
              className="block truncate text-sm font-medium"
              title={username}
            >
              {username}
            </span>
            <span
              className="block truncate text-xs font-normal text-muted-foreground"
              title={workspaceName}
            >
              {workspaceName}
            </span>
          </span>
          {!mobile && !collapsed ? (
            <ChevronDown className="size-3.5 text-muted-foreground" />
          ) : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56" side="top">
        <DropdownMenuLabel>{tx("个人工作区", "Personal workspace")}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            onNavigate?.();
            navigate(`/w/${workspaceId}/settings/general`);
          }}
        >
          <Settings />
          {tx("设置", "Settings")}
        </DropdownMenuItem>
        <NativeConnectionMenuItem onNavigate={onNavigate} />
        <DropdownMenuItem
          onSelect={() => {
            onNavigate?.();
            navigate(`/w/${workspaceId}/memory`);
          }}
        >
          <Archive />
          {tx("工作区记忆", "Workspace memory")}
        </DropdownMenuItem>
        {showLogout && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => {
                onNavigate?.();
                void logout();
              }}
              variant="destructive"
            >
              <LogOut />
              {tx("退出登录", "Log out")}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** 顶栏 / 阅读页头的导航按钮：只负责请求打开抽屉，状态由外壳持有。 */
function MobileNavTrigger({ onOpen }: { onOpen: () => void }) {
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
function MobileNavDrawer({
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

function TopBar({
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
          draftFilesProjectId={draftFilesProjectId}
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
const MemoContextRail = memo(ContextRail);

function ActivityRail() {
  useUiLocale();
  return (
    <section className="activity-rail" aria-label={translateUi("学习活动日历", "Learning activity calendar")}>
      <ActivityHeatmap variant="rail" />
    </section>
  );
}

function ChatGraphRail({
  railVisible,
  draftFilesProjectId,
  onBack,
  selectionExplanation,
  onCloseExplanation,
  creationParentSessionId,
  project,
  session,
  sessionId,
  workspaceId,
}: {
  railVisible: boolean;
  draftFilesProjectId?: string;
  onBack?: () => void;
  selectionExplanation?: SelectionExplanationOpenDetail | null;
  onCloseExplanation?: () => void;
  creationParentSessionId?: string;
  project?: SidebarProject;
  session?: Session;
  sessionId?: string;
  workspaceId: string;
}) {
  useUiLocale();
  const { binding: sessionBinding, boundNodeId } = useSessionGraphBinding(workspaceId, sessionId);
  const [bookshelfOpen, setBookshelfOpen] = useState(false);
  useEffect(() => {
    const opened = (event: Event) => {
      if ((event as CustomEvent<{ workspaceId: string }>).detail?.workspaceId === workspaceId) setBookshelfOpen(false);
    };
    window.addEventListener("learngraph:graph-folder-selected", opened);
    return () => window.removeEventListener("learngraph:graph-folder-selected", opened);
  }, [workspaceId]);
  useEffect(() => {
    setBookshelfOpen(false);
    if (session?.graph_id && sessionId && sessionId !== "new") {
      rememberGraphVisit(workspaceId, session.graph_id, sessionId);
      if (session.current_node_id) rememberGraphVisit(workspaceId, `${session.graph_id}/${session.current_node_id}`, sessionId);
    }
  }, [workspaceId, sessionId, session?.graph_id, session?.current_node_id]);
  const binding = sessionBinding ?? (!session && project?.graphId ? {
    graphId: project.graphId,
    graphTitle: project.graphTitle || project.title,
  } : undefined);

  const settings = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "settings"),
    queryFn: listSettings,
    staleTime: 30_000,
  });
  const voiceDebugEnabled = isVoiceDebugPanelEnabled(settings.data);

  const openGraph = (graph: GraphSummary) => {
    window.dispatchEvent(new CustomEvent("learngraph:open-learning-project", { detail: { graphId: graph.id, title: graph.title } }));
  };
  return <WorkspaceTabs key={workspaceId} workspaceId={workspaceId} sessionId={sessionId} session={session}
    projectId={draftFilesProjectId ?? session?.project_id ?? project?.id} projectTitle={project?.title}
    openProjectFiles={Boolean(draftFilesProjectId)}
    voiceEnabled={voiceDebugEnabled} settingsReady={settings.isSuccess} railVisible={railVisible} onBack={onBack}
    selection={selectionExplanation} selectionParentId={creationParentSessionId} onCloseSelection={onCloseExplanation}
    renderTool={(kind, openFile) => {
      if (kind === "files") return <Suspense fallback={<div role="status">{translateUi("正在打开会话文件…", "Opening conversation files…")}</div>}><SessionFilePreviewRail projectId={session?.project_id ?? project?.id} key={draftFilesProjectId} draftProjectId={draftFilesProjectId} sessionId={sessionId} workspaceId={workspaceId} onOpenFile={openFile} /></Suspense>;
      if (kind === "voice") return <Suspense fallback={null}><VoiceLatencyRail sessionId={sessionId} workspaceId={workspaceId} /></Suspense>;
      if (kind === "capability") return <CapabilityGraphRail workspaceId={workspaceId} />;
      return binding && !bookshelfOpen ? <BoundGraphRail graphId={binding.graphId} boundNodeId={boundNodeId ?? undefined} railVisible={railVisible} sessionId={sessionId} title={binding.graphTitle} folderTitle={project?.title} onSwitchGraph={() => setBookshelfOpen(true)} workspaceId={workspaceId} /> : <ProjectBookshelf onOpen={openGraph} onBack={binding ? () => setBookshelfOpen(false) : undefined} workspaceId={workspaceId} />;
    }} />;
}

function ProjectBookshelf({ onOpen, onBack, workspaceId }: {
  onOpen: (graph: GraphSummary) => void;
  onBack?: () => void;
  workspaceId: string;
}) {
  useUiLocale();
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const graphs = useQuery({ queryKey: workspaceQueryKey(workspaceId, "graphs"), queryFn: listGraphs, staleTime: 30_000 });
  const books = [...(graphs.data ?? [])].sort((a, b) =>
    (graphVisit(workspaceId, b.id)?.openedAt ?? 0) - (graphVisit(workspaceId, a.id)?.openedAt ?? 0)
    || a.title.localeCompare(b.title));
  const query = search.trim().toLocaleLowerCase();
  const matching = books.filter(graph => graph.title.toLocaleLowerCase().includes(query));
  const visible = query || showAll ? matching : matching.slice(0, 6);
  return <section aria-label={translateUi("图谱书架", "Graph library")} className="project-bookshelf chat-graph-rail__canvas">
    <div className="graph-rail-heading project-bookshelf__heading">
      <div className="project-bookshelf__identity"><strong>{translateUi("图谱书架", "Graph library")}</strong>{graphs.isSuccess ? <span>{books.length} {translateUi("个图谱", " graphs")}</span> : null}</div>
      {onBack ? <Button size="xs" variant="ghost" onClick={onBack}>{translateUi("返回当前学习", "Return to current learning")}</Button> : null}
    </div>
    <div className="project-bookshelf__search">
      <Search aria-hidden="true" />
      <Input aria-label={translateUi("搜索图谱", "Search graphs")} placeholder={translateUi("搜索图谱", "Search graphs")} value={search} onChange={event => setSearch(event.target.value)} />
      {search ? <Button aria-label={translateUi("清除图谱搜索", "Clear graph search")} size="icon-xs" variant="ghost" onClick={() => setSearch("")}><X aria-hidden="true" className="size-3.5" /></Button> : null}
    </div>
    {graphs.isPending ? <p className="project-bookshelf__message" role="status"><LoaderCircle aria-hidden="true" className="size-4 animate-spin" />{translateUi("正在读取图谱…", "Loading graph…")}</p> : null}
    {graphs.isError ? <div className="project-bookshelf__message" role="alert"><span>{translateUi("图谱读取失败", "Failed to load graph")}</span><Button size="xs" variant="outline" onClick={() => void graphs.refetch()}>{translateUi("重试", "Retry")}</Button></div> : null}
    <div className="project-bookshelf__list">
      {visible.map(graph => <button key={graph.id} onClick={() => onOpen(graph)} type="button" aria-label={translateUi("打开图谱文件夹 {v0}", "Open graph folder {v0}", { v0: String(graph.title) })}>
        <span aria-hidden="true" className="project-bookshelf__icon"><Network /></span>
        <span className="project-bookshelf__content"><strong title={graph.title}>{graph.title}</strong><small>{graph.status === "published" ? translateUi("已发布", "Published") : translateUi("候选图谱", "Candidate graph")}</small></span>
        <ChevronRight aria-hidden="true" className="project-bookshelf__chevron size-3.5" />
      </button>)}
    </div>
    {!graphs.isPending && !graphs.isError && !visible.length ? <p className="project-bookshelf__message" role="status">{query ? translateUi("没有匹配的图谱，试试其他关键词", "No matching graphs. Try other keywords") : translateUi("暂无图谱", "No graphs yet")}</p> : null}
    {!query && matching.length > 6 ? <Button className="project-bookshelf__more" aria-expanded={showAll} size="xs" variant="ghost" onClick={() => setShowAll(value => !value)}>{showAll ? translateUi("收起列表", "Collapse list") : translateUi("查看全部 {v0} 个图谱", "View all {v0} graphs", { v0: String(matching.length) })}</Button> : null}
  </section>;
}

function toRailKnowledgeGraph(
  graph: Graph,
  exploreCounts: Record<string, number> = {},
): {
  nodes: KnowledgeNode[];
  edges: Array<{
    id: string;
    source: string;
    target: string;
    label: string;
    type: "smoothstep";
  }>;
} {
  // Prefer contains as the teaching hierarchy (same as graph workbench).
  const containedNodeIds = new Set(
    graph.edges
      .filter((edge) => edge.relation === "contains")
      .map((edge) => edge.target_node_id),
  );
  const fallbackTargets = new Set(graph.edges.map((edge) => edge.target_node_id));
  const hasDeclaredRoot = graph.nodes.some((node) => node.node_type === "root");
  return {
    nodes: graph.nodes.map((node, index) => ({
      id: node.id,
      type: "knowledge",
      position: {
        x: 100 + Math.floor(index / 3) * 220,
        y: 90 + (index % 3) * 120,
      },
      data: {
        label: node.label,
        description: node.description,
        stars: node.mastery_stars,
      achievementScore: node.achievement_score,
        state: node.retrieval_state,
        evidence: node.evidence_state,
        focused: node.attention_state === "focused",
        nodeType: node.node_type,
        targetWeight: node.target_weight,
        exploreCount: exploreCounts[node.id] ?? 0,
        mastered: node.attention_state === "mastered",
        root:
          node.node_type === "root" ||
          (!hasDeclaredRoot &&
            !(containedNodeIds.size
              ? containedNodeIds.has(node.id)
              : fallbackTargets.has(node.id))),
      },
    })),
    edges: graph.edges.map((edge) => ({
      id: edge.id,
      source: edge.source_node_id,
      target: edge.target_node_id,
      label: edge.relation,
      type: "smoothstep" as const,
      data: { relation: edge.relation },
    })),
  };
}

function BoundGraphRail({
  boundNodeId,
  graphId,
  folderTitle,
  onSwitchGraph,
  railVisible,
  selectedNodeId: requestedNodeId,
  sessionId,
  title,
  workspaceId,
}: {
  boundNodeId?: string;
  graphId: string;
  folderTitle?: string;
  onSwitchGraph?: () => void;
  railVisible: boolean;
  selectedNodeId?: string;
  sessionId?: string;
  title: string;
  workspaceId: string;
}) {
  useUiLocale();
  const queryClient = useQueryClient();
  const graphQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graph", graphId),
    queryFn: () => getGraph(graphId),
    staleTime: 30_000,
    enabled: Boolean(graphId),
  });
  const [selectedNodeId, setSelectedNodeId] = useState<string>();
  const [nodeSearch, setNodeSearch] = useState("");
  const canvasApi = useRef<KnowledgeGraphCanvasApi | null>(null);
  const receiveCanvasApi = useCallback((api: KnowledgeGraphCanvasApi) => { canvasApi.current = api; }, []);
  const [editing, setEditing] = useState(false);
  const draftRef = useRef({ label: "", description: "" });
  const [explorePanelOpen, setExplorePanelOpen] = useState(false);
  const [validation, setValidation] = useState<{
    errors: string[];
    suggestions: string[];
  }>();

  const graph = graphQuery.data;
  const currentNode = graph ? findCurrentLearningNode(graph, boundNodeId) : undefined;
  const requestedNode = graph?.nodes.find((node) => node.id === requestedNodeId);
  const openingNode = requestedNode ?? currentNode;
  const openingNodeId = openingNode?.id;

  useEffect(() => {
    setSelectedNodeId(openingNodeId);
    setNodeSearch("");
    setEditing(false);
    setExplorePanelOpen(false);
    setValidation(undefined);
  }, [graphId, openingNodeId, railVisible, sessionId]);

  const selectedNode =
    graph?.nodes.find((node) => node.id === selectedNodeId) ??
    openingNode ??
    (graph ? pickDefaultLearningNode(graph) : undefined);
  const effectiveNodeId = selectedNode?.id;
  const questionsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "node-questions", graphId, effectiveNodeId),
    queryFn: () => listNodeQuestions(graphId, effectiveNodeId!),
    staleTime: 30_000,
    enabled: Boolean(effectiveNodeId),
    refetchOnWindowFocus: true,
  });
  // Accumulate explore counts as the user selects different cards so
  // previously visited nodes keep "深入 ×N" instead of flipping back to 未深入.
  const [exploreCounts, setExploreCounts] = useState<Record<string, number>>(
    {},
  );
  useEffect(() => {
    if (!effectiveNodeId || questionsQuery.data === undefined) return;
    const next = questionsQuery.data.length;
    setExploreCounts((current) =>
      current[effectiveNodeId] === next
        ? current
        : { ...current, [effectiveNodeId]: next },
    );
  }, [effectiveNodeId, questionsQuery.data]);
  // Keep every branch in the rail; selection only controls the inspector.
  const railGraph = useMemo(
    () => (graph ? toRailKnowledgeGraph(graph, exploreCounts) : undefined),
    [exploreCounts, graph],
  );
  const searchMatches = useMemo(() => nodeSearch.trim() ? graph?.nodes.filter(node =>
    node.label.toLocaleLowerCase().includes(nodeSearch.trim().toLocaleLowerCase())) ?? [] : [], [graph, nodeSearch]);
  // Same query key as chat completion invalidation so "未深入" flips live.
  const questions = questionsQuery.data ?? [];

  useEffect(() => {
    if (!selectedNode) return;
    draftRef.current = {
      label: selectedNode.label,
      description: selectedNode.description,
    };
  }, [selectedNode]);

  const update = useMutation({
    mutationFn: ({
      nodeId,
      label,
      description,
    }: {
      nodeId: string;
      label: string;
      description: string;
    }) =>
      updateGraphNode(graphId, nodeId, {
        expected_revision: graph?.revision,
        label,
        description,
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData<Graph>(workspaceQueryKey(workspaceId, "graph", graphId), (current) =>
        current
          ? {
              ...current,
              nodes: current.nodes.map((node) =>
                node.id === updated.id ? { ...node, ...updated } : node,
              ),
            }
          : current,
      );
      setEditing(false);
      setValidation(undefined);
      toast.success(translateUi("图谱节点已更新", "Graph node updated"));
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graph", graphId) });
    },
    onError: (error) => {
      toast.error(error);
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graph", graphId) });
    },
  });
  const focus = useMutation({
    mutationFn: (nodeId: string) =>
      updateGraphNode(graphId, nodeId, { attention_state: "focused" }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graph", graphId) });
      toast.success(translateUi("已设为重点节点", "Marked as focus node"));
    },
    onError: (error) => toast.error(error),
  });
  const masteryMark = useMutation({
    mutationFn: ({
      nodeId,
      mastered,
    }: {
      nodeId: string;
      mastered: boolean;
    }) =>
      updateGraphNode(graphId, nodeId, {
        attention_state: mastered ? "mastered" : "normal",
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData<Graph>(workspaceQueryKey(workspaceId, "graph", graphId), (current) =>
        current
          ? {
              ...current,
              nodes: current.nodes.map((node) =>
                node.id === updated.id ? { ...node, ...updated } : node,
              ),
            }
          : current,
      );
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graph", graphId) });
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "mastery") });
      toast.success(
        updated.attention_state === "mastered"
          ? translateUi("已标记为已掌握，将出现在能力成长图谱", "Marked as mastered and added to the growth graph")
          : translateUi("已取消已掌握标记", "Mastery mark removed"),
      );
    },
    onError: (error) => toast.error(error),
  });

  function startEditing() {
    if (!selectedNode) return;
    setEditing(true);
    setValidation(undefined);
  }

  function openExploreHistory(nodeId: string) {
    setSelectedNodeId(nodeId);
    setEditing(false);
    setExplorePanelOpen(true);
  }

  function assessDraft() {
    if (!selectedNode || !graph)
      return { errors: [translateUi("请选择一个节点。", "Select a node.")], suggestions: [] };
    const label = draftRef.current.label.trim();
    const description = draftRef.current.description.trim();
    const errors: string[] = [];
    const suggestions: string[] = [];
    if (label.length < 2) errors.push(translateUi("节点名称至少需要 2 个字符。", "Node names need at least 2 characters."));
    if (label.length > 32)
      suggestions.push(translateUi("建议将节点名称控制在 32 个字符以内，便于在树中扫描。", "Keep node names within 32 characters for easy scanning."));
    if (!description)
      suggestions.push(translateUi("建议补充一句定义或学习边界，AI 会据此组织追问。", "Add a definition or learning scope to help AI organize follow-up questions."));
    if (
      graph.nodes.some(
        (node) => node.id !== selectedNode.id && node.label.trim() === label,
      )
    )
      errors.push(translateUi("同一图谱中不能存在同名节点。", "Node names must be unique within a graph."));
    return { errors, suggestions };
  }

  function save(force = false) {
    if (!selectedNode || !graph) return;
    const next = assessDraft();
    setValidation(next);
    if (next.errors.length || (next.suggestions.length && !force)) return;
    const payload = {
      label: draftRef.current.label.trim(),
      description: draftRef.current.description.trim(),
    };
    update.mutate({ nodeId: selectedNode.id, ...payload });
  }

  if (graphQuery.isPending)
    return (
      <div className="chat-graph-rail__canvas grid place-items-center text-xs text-muted-foreground">
        {translateUi("正在读取会话图谱…", "Loading conversation graph…")}
      </div>
    );
  if (graphQuery.isError || !graph || !railGraph)
    return (
      <div className="chat-graph-rail__canvas grid place-items-center px-4 text-center text-xs text-muted-foreground">
        {translateUi("图谱暂时无法读取。", "The graph is unavailable.")}
        <Button
          className="mt-2"
          onClick={() => void graphQuery.refetch()}
          size="xs"
          variant="outline"
        >
          {translateUi("重试", "Retry")}
        </Button>
      </div>
    );

  const childNodes = selectedNode
    ? graph.edges
        .filter((edge) => edge.source_node_id === selectedNode.id)
        .map((edge) =>
          graph.nodes.find((node) => node.id === edge.target_node_id),
        )
        .filter((node): node is NonNullable<typeof node> => Boolean(node))
    : [];
  const parentNode = selectedNode
    ? (() => {
        const edge = graph.edges.find(
          (item) => item.target_node_id === selectedNode.id,
        );
        return edge
          ? graph.nodes.find((node) => node.id === edge.source_node_id)
          : undefined;
      })()
    : undefined;

  function askNode(question: string, graphAction?: "propose_update") {
    if (!selectedNode) return;
    window.dispatchEvent(new CustomEvent("learngraph:open-learning-project", { detail: {
      graphId, title: graph?.title ?? title, nodeId: selectedNode.id, nodeLabel: selectedNode.label,
      prompt: question, graphAction,
    } }));
  }

  async function studyNode() {
    if (!selectedNode) return;
    rememberLastLearnedNode(graphId, selectedNode.id);
    // Submit through the existing pendingPrompt route contract, not a draft-only
    // node selection. Preview clicks must never publish this intent.
    window.dispatchEvent(
      new CustomEvent("learngraph:open-learning-project", {
        detail: {
          graphId,
          title: graph?.title ?? selectedNode.label,
          nodeId: selectedNode.id,
          nodeLabel: selectedNode.label,
          prompt: translateUi("什么是 {v0}？", "What is {v0}?", { v0: String(selectedNode.label) }),
          intent: "study",
        },
      }),
    );
  }

  async function studyNextNode() {
    if (!selectedNode || !graph) return;
    const next =
      childNodes[0] ??
      graph.nodes.find(
        (node) =>
          node.id !== selectedNode.id &&
          node.node_type !== "root" &&
          (node.mastery_stars ?? 0) < 3,
      );
    if (!next) {
      toast.message(translateUi("当前没有更合适的下一个节点。", "No suitable next node is available."));
      return;
    }
    rememberLastLearnedNode(graphId, next.id);
    window.dispatchEvent(
      new CustomEvent("learngraph:open-learning-project", {
        detail: {
          graphId,
          title: graph?.title ?? next.label,
          nodeId: next.id,
          nodeLabel: next.label,
          prompt: translateUi("什么是 {v0}？", "What is {v0}?", { v0: String(next.label) }),
          intent: "study",
        },
      }),
    );
  }

  function compareWithParent() {
    if (!selectedNode || !parentNode) {
      toast.message(translateUi("当前节点没有父节点可对比。", "This node has no parent to compare with."));
      return;
    }
    askNode(
      translateUi("请对比「{v0}」与「{v1}」的定义、边界、前置关系与适用场景，用表格或要点列出异同。", "Compare the definitions, scope, prerequisites and use cases of “{v0}” and “{v1}”, listing similarities and differences.", { v0: String(parentNode.label), v1: String(selectedNode.label) }),
    );
  }

  async function splitNode() {
    if (!selectedNode) return;
    const childHint = childNodes.length
      ? translateUi("已有下级：{v0}。不要重复创建近义子节点。", "Existing child nodes: {v0}. Do not create duplicate or synonymous child nodes.", { v0: String(childNodes
          .slice(0, 8)
          .map((child) => child.label)
          .join("、")) })
      : translateUi("该节点目前还没有下级。", "This node has no children yet.");
    const prompt =
      translateUi("请对当前学习节点「{v0}」做图谱拆分细化：", "Refine the current learning node “{v0}” in the graph: ", { v0: String(selectedNode.label) }) +
      `在保持教学树 contains 结构的前提下，增加 2～5 个更具体的子概念/练习节点，` +
      translateUi("或修正本节点定义；与现有概念去重。{v0}", "Or revise this node's definition, without duplicating existing concepts. {v0}", { v0: String(childHint) }) +
      `输出需进入图谱变更审核，不要声称已写入正式图谱。`;
    askNode(prompt, "propose_update");
  }

  function toggleMastered() {
    if (!selectedNode) return;
    const mastered = selectedNode.attention_state === "mastered";
    masteryMark.mutate({ nodeId: selectedNode.id, mastered: !mastered });
  }

  return (
    <section
      aria-label={translateUi("{v0} 右侧图谱", "{v0} right graph", { v0: String(title) })}
      className="bound-graph-rail chat-graph-rail__canvas"
    >
      <div className="graph-rail-navigation">
        <div className="graph-rail-heading">
          <div className="graph-rail-heading__identity"><strong title={graph.title || title}>{graph.title || title}</strong>
            {folderTitle ? <span title={folderTitle}>{translateUi("文件夹：", "Folder: ")}{folderTitle}</span> : null}</div>
          {onSwitchGraph ? <Button size="xs" variant="ghost" onClick={onSwitchGraph}>{translateUi("切换图谱", "Switch graph")}</Button> : null}
        </div>
        <div className="graph-rail-navigation__tools">
          <Input aria-label={translateUi("搜索图谱节点", "Search graph nodes")} placeholder={translateUi("搜索节点", "Search nodes")} value={nodeSearch} onChange={event => setNodeSearch(event.target.value)} />
          <Button size="icon-xs" variant="ghost" aria-label={translateUi("回到当前学习节点", "Return to current learning node")} title={translateUi("回到当前学习节点", "Return to current learning node")} onClick={() => {
            const target = currentNode?.id ?? requestedNode?.id ?? pickDefaultLearningNode(graph)?.id;
            if (target) { setSelectedNodeId(target); setNodeSearch(""); setEditing(false); setExplorePanelOpen(false); canvasApi.current?.focusNode(target); }
          }}><Focus className="size-3.5" /></Button>
          <Button size="xs" variant="ghost" asChild><Link to={`/w/${workspaceId}/graphs/${graphId}${currentNode ? `?node=${encodeURIComponent(currentNode.id)}` : ""}`}>{translateUi("完整图谱", "Full graph")}</Link></Button>
        </div>
        {nodeSearch.trim() ? <div className="graph-rail-search" aria-label={translateUi("节点搜索结果", "Node search results")}>
          <span role="status">{searchMatches.length ? translateUi("{v0} 个匹配节点", "{v0} matching nodes", { v0: String(searchMatches.length) }) : translateUi("没有匹配的节点", "No matching nodes")}</span>
          {searchMatches.slice(0, 30).map(node => <button type="button" key={node.id} onClick={() => {
            setSelectedNodeId(node.id); setNodeSearch(""); setEditing(false); setExplorePanelOpen(false); setValidation(undefined);
            canvasApi.current?.focusNode(node.id);
          }}>{node.label}</button>)}
          {searchMatches.length > 30 ? <span>{translateUi("继续输入可缩小范围", "Keep typing to narrow results")}</span> : null}
        </div> : null}
      </div>
      <Suspense fallback={<div className="grid min-h-56 place-items-center text-xs text-muted-foreground" role="status">{translateUi("正在打开图谱…", "Opening graph…")}</div>}><KnowledgeGraph
        key={`${graphId}:${sessionId ?? ""}`}
        cameraActive={railVisible}
        className="bound-graph-rail__canvas"
        currentId={currentNode?.id}
        compact
        highlightNeighborhood={false}
        edges={railGraph.edges}
        interactive
        layout="tree"
        maximumZoom={2.4}
        minimumZoom={0.01}
        initialFit={openingNodeId ? "focus" : "view"}
        initialFocusId={openingNodeId}
        onCanvasApi={receiveCanvasApi}
        showHeading={false}
        toolbarMode="minimal"
        nodes={railGraph.nodes}
        onOpenExplore={(node) => openExploreHistory(node.id)}
        onSelect={(node) => {
          // Selecting a card previews it; binding is explicit in page tools.
          setSelectedNodeId(node.id);
          setEditing(false);
          setExplorePanelOpen(false);
          setValidation(undefined);
        }}
        selectedId={selectedNode?.id}
        showZoomControls
        studyOnSelect={false}
        title={graph.title || title}
      /></Suspense>
      {selectedNode ? (
        <div className="bound-graph-rail__inspector">
          <div aria-label={translateUi("会话节点绑定", "Conversation node link")} className="graph-rail-selection" role="status">
            <strong>{selectedNode.label}</strong>
            <span className="graph-rail-context-badge">{selectedNode.id === currentNode?.id ? translateUi("当前学习", "Current learning") : translateUi("预览", "Preview")}</span>
            {currentNode && selectedNode.id !== currentNode.id ? <span className="graph-rail-selection__current">{translateUi("正在学：", "Learning: ")}{currentNode.label}</span> : null}
          </div>
          {selectedNode.description ? <p className="graph-rail-definition">{selectedNode.description}</p> : null}
          {explorePanelOpen && questions.length ? (
            <NodeExploreChain
              onClose={() => setExplorePanelOpen(false)}
              onJump={(round) => {
                const message = document.getElementById(
                  `conversation-jump-${round.id}`,
                );
                if (!message) {
                  toast.message(translateUi("这条历史问话不在当前会话中。", "This question is not in the current conversation."));
                  return;
                }
                window.dispatchEvent(
                  new CustomEvent("learngraph:conversation-jump", {
                    detail: { block: "center", messageId: round.id },
                  }),
                );
                setExplorePanelOpen(false);
              }}
              rounds={questions}
              title={translateUi("{v0} 的历史问话", "Previous questions about {v0}", { v0: String(selectedNode.label) })}
            />
          ) : null}
          {editing ? (
            <div className="graph-rail-editor">
              <label>
                {translateUi("节点名称", "Node name")}
                <Input
                  aria-label={translateUi("节点名称", "Node name")}
                  onChange={(event) =>
                    (draftRef.current = {
                      ...draftRef.current,
                      label: event.currentTarget.value,
                    })
                  }
                  defaultValue={draftRef.current.label}
                />
              </label>
              <label>
                {translateUi("学习说明", "Learning notes")}
                <Textarea
                  aria-label={translateUi("节点学习说明", "Node learning notes")}
                  onChange={(event) =>
                    (draftRef.current = {
                      ...draftRef.current,
                      description: event.currentTarget.value,
                    })
                  }
                  rows={3}
                  defaultValue={draftRef.current.description}
                />
              </label>
              {validation ? (
                <div
                  className={
                    validation.errors.length
                      ? "graph-rail-validation is-error"
                      : "graph-rail-validation"
                  }
                >
                  {validation.errors.map((item) => (
                    <p key={item}>• {item}</p>
                  ))}
                  {validation.suggestions.map((item) => (
                    <p key={item}>{translateUi("建议：", "Suggestion: ")}{item}</p>
                  ))}
                </div>
              ) : null}
              <div className="graph-rail-editor__actions">
                <Button
                  onClick={() => {
                    setEditing(false);
                    setValidation(undefined);
                  }}
                  size="xs"
                  variant="ghost"
                >
                  {translateUi("取消", "Cancel")}
                </Button>
                <Button onClick={() => save(false)} size="xs">
                  <Save className="size-3.5" />
                  {translateUi("保存并校验", "Save and validate")}
                </Button>
                {validation?.suggestions.length && !validation.errors.length ? (
                  <Button
                    onClick={() => save(true)}
                    size="xs"
                    variant="outline"
                  >
                    {translateUi("拒绝建议，强制更新", "Dismiss suggestion and force update")}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : (
            <>
              <div className="bound-graph-rail__actions">
                <Button onClick={(event) => { if (event.detail < 2) void studyNode(); }} size="xs"><Play className="size-3.5" />{selectedNode.id === currentNode?.id ? translateUi("继续学习", "Continue learning") : translateUi("学习此节点", "Learn this node")}</Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild><Button size="xs" variant="ghost" aria-label={translateUi("更多节点操作", "More node actions")}><MoreHorizontal className="size-3.5" />{translateUi("更多", "More")}</Button></DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuItem onSelect={() => void studyNextNode()}><GraduationCap className="size-3.5" />{translateUi("学习下一节点", "Learn next node")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => askNode(translateUi("请解释「{v0}」的定义、边界与典型例子。", "Explain the definition, scope and typical examples of “{v0}”.", { v0: String(selectedNode.label) }))}>{translateUi("百科讲解", "Concept explanation")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={compareWithParent} disabled={!parentNode}>{translateUi("对比上级", "Compare with parent")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => askNode(translateUi("围绕「{v0}」出 3 道由浅入深的自测题，并给出参考答案要点。", "Create 3 progressively harder self-test questions about “{v0}” with key answer points.", { v0: String(selectedNode.label) }))}>{translateUi("自测题", "Self-test")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => askNode(translateUi("「{v0}」常见误区有哪些？各给一个纠正方式。", "What are common misconceptions about “{v0}”? Explain how to correct each one.", { v0: String(selectedNode.label) }))}>{translateUi("常见误区", "Common misconceptions")}</DropdownMenuItem>
                    <DropdownMenuItem disabled={!questions.length} onSelect={() => setExplorePanelOpen(open => !open)}><MessageSquareText className="size-3.5" />{translateUi("历史提问", "Previous questions")}{questions.length ? `（${questions.length}）` : ""}</DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem disabled={masteryMark.isPending} onSelect={toggleMastered}><BadgeCheck className="size-3.5" />{selectedNode.attention_state === "mastered" ? translateUi("取消已掌握", "Remove mastery mark") : translateUi("标为已掌握", "Mark as mastered")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => focus.mutate(selectedNode.id)} disabled={focus.isPending || selectedNode.attention_state === "focused"}><Focus className="size-3.5" />{translateUi("设为重点", "Set as focus")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void splitNode()}><Split className="size-3.5" />{translateUi("拆分节点", "Split node")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={startEditing}><Pencil className="size-3.5" />{translateUi("编辑节点", "Edit node")}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

function CapabilityGraphRail({ workspaceId }: { workspaceId: string }) {
  useUiLocale();
  const [maxDepth, setMaxDepth] = useState(1);
  const mastery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "mastery"),
    queryFn: getMastery,
    staleTime: 30_000,
  });
  // Only user-declared mastered nodes enter the capability graph.
  const masteredNodes = useMemo(
    () =>
      (mastery.data ?? []).filter(
        (item) => item.attention_state === "mastered",
      ),
    [mastery.data],
  );
  const visible = useMemo(() => {
    const root: KnowledgeNode = {
      id: "capability-root",
      type: "knowledge",
      position: { x: 0, y: 0 },
      data: {
        label: translateUi("能力成长", "Learning growth"),
        root: true,
        stars: 0,
        state: translateUi("{v0} 个已掌握概念", "{v0} mastered concepts", { v0: String(masteredNodes.length) }),
      },
    };
    const children: KnowledgeNode[] = masteredNodes.map((item) => ({
      id: `capability-${item.node_id}`,
      type: "knowledge",
      position: { x: 0, y: 0 },
      data: {
        label: item.label,
        stars: item.mastery_stars,
        state: "mastered",
        mastered: true,
        evidence: translateUi("{v0} 条已接受证据", "{v0} accepted evidence items", { v0: String(item.accepted_evidence_count) }),
      },
    }));
    const nodes = maxDepth === 0 ? [root] : [root, ...children];
    return {
      nodes,
      edges:
        maxDepth === 0
          ? []
          : children.map((node) => ({
              id: `capability-root-${node.id}`,
              source: "capability-root",
              target: node.id,
              type: "smoothstep",
              style: { stroke: "#c7cbc7" },
            })),
    };
  }, [masteredNodes, maxDepth, uiLocale()]);
  return (
    <section
      aria-label={translateUi("能力成长图谱", "Learning growth graph")}
      className="capability-graph-rail chat-graph-rail__canvas"
    >
      <div className="capability-graph-rail__toolbar">
        <div>
          <p>{translateUi("能力成长图谱", "Learning growth graph")}</p>
          <span>
            {translateUi("仅展示已标记「已掌握」的节点 · 共", "Mastered nodes only · Total ")} {masteredNodes.length} {translateUi("个", " items")}
          </span>
        </div>
        <div role="group" aria-label={translateUi("能力层级", "Skill levels")}>
          <Button
            aria-pressed={maxDepth === 0}
            onClick={() => setMaxDepth(0)}
            size="xs"
            variant={maxDepth === 0 ? "secondary" : "ghost"}
          >
            {translateUi("根能力", "Root skill")}
          </Button>
          <Button
            aria-pressed={maxDepth > 0}
            onClick={() => setMaxDepth(1)}
            size="xs"
            variant={maxDepth > 0 ? "secondary" : "ghost"}
          >
            {translateUi("已掌握概念", "Mastered concepts")}
          </Button>
        </div>
      </div>
      <Suspense fallback={null}><KnowledgeGraph
        className="capability-graph-rail__canvas"
        compact
        edges={visible.edges}
        layout="tree"
        maximumZoom={2.4}
        minimumZoom={0.15}
        nodes={visible.nodes}
        showZoomControls
        title={
          maxDepth === 0
            ? translateUi("能力成长", "Learning growth")
            : masteredNodes.length
              ? translateUi("能力成长图谱", "Learning growth graph")
              : translateUi("暂无已掌握节点", "No mastered nodes yet")
        }
      /></Suspense>
    </section>
  );
}

type GoalGraphPreview = {
  composerText: string;
  submittedPrompt: string;
  title?: string;
  answers: string[];
  questionCount: number;
  phase: "draft" | "building" | "clarifying" | "reviewing" | "approved";
  graphNodes: Graph["nodes"];
  graphEdges: Graph["edges"];
};

const initialGoalGraphPreview: GoalGraphPreview = {
  composerText: "",
  submittedPrompt: "",
  answers: [],
  questionCount: 0,
  phase: "draft",
  graphNodes: [],
  graphEdges: [],
};

function GoalGraphPreviewRail({ preview }: { preview: GoalGraphPreview }) {
  useUiLocale();

  const graph = useMemo(() => {
    return {
      nodes: preview.graphNodes.map<KnowledgeNode>((node) => ({
        id: node.id,
        type: "knowledge",
        position: { x: 0, y: 0 },
        data: {
          label: node.label,
          description: node.description,
          root: node.node_type === "root",
          state: preview.phase === "approved" ? translateUi("已发布", "Published") : "待审核",
          evidence: translateUi("候选图谱", "Candidate graph"),
        },
      })),
      edges: preview.graphEdges.map((edge) => ({
        id: edge.id,
        source: edge.source_node_id,
        target: edge.target_node_id,
        type: "smoothstep",
      })),
    };
  }, [preview.graphEdges, preview.graphNodes, preview.phase, uiLocale()]);

  const phaseLabel =
    preview.phase === "building"
      ? translateUi("正在生成结构", "Generating structure")
      : preview.phase === "reviewing"
        ? translateUi("{v0} 个候选节点待审核", "{v0} candidate nodes awaiting review", { v0: String(preview.graphNodes.length) })
        : preview.phase === "approved"
          ? translateUi("目标图谱已发布", "Goal graph published")
      : preview.phase === "clarifying"
        ? preview.questionCount
          ? translateUi("{v0}/{v1} 项已确认", "{v0}/{v1} items confirmed", { v0: String(preview.answers.length), v1: String(preview.questionCount) })
          : translateUi("正在澄清学习目标", "Clarifying learning goal")
        : undefined;
  return (
    <div className="chat-graph-rail goal-graph-rail">
      <div className="goal-graph-rail__header">
        <div>
          <p>{translateUi("目标图谱预览", "Goal graph preview")}</p>
          {phaseLabel ? <span role="status">{phaseLabel}</span> : null}
        </div>
      </div>
      {graph.nodes.length ? (
        <Suspense fallback={<div className="grid min-h-48 place-items-center text-xs text-muted-foreground" role="status">{translateUi("正在加载目标图谱…", "Loading goal graph…")}</div>}><KnowledgeGraph
          className="chat-graph-rail__canvas"
          compact
          edges={graph.edges}
          interactive
          layout="tree"
          maximumZoom={2.4}
          minimumZoom={0.15}
          nodes={graph.nodes}
          showZoomControls
          title={translateUi("当前目标图谱", "Current goal graph")}
        /></Suspense>
      ) : null}
    </div>
  );
}

function graphIdFromPathname(pathname: string) {
  const segment = pathname.match(/\/graphs\/([^/?#]+)/)?.[1];
  if (!segment) return "";
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function GraphWorkspaceRail({ railVisible }: { railVisible: boolean }) {
  useUiLocale();
  const { graphId: paramGraphId = "", workspaceId = "" } = useParams();
  const { pathname, search } = useLocation();
  // ContextRail is rendered by the parent workspace route. Derive the child
  // graph id from the URL as well, so the rail never falls back to GET /graphs/.
  const graphId = paramGraphId || graphIdFromPathname(pathname);
  const [view, setView] = useState<"learning" | "capability">("learning");
  const graph = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graph", graphId),
    queryFn: () => getGraph(graphId),
    staleTime: 30_000,
    enabled: Boolean(graphId),
  });
  const selectedNodeId = new URLSearchParams(search).get("node") ?? undefined;
  const pendingGoalId = new URLSearchParams(search).get("pendingGoal");
  const isLearning = view === "learning";
  const railGraph = useMemo(() => {
    if (
      !graph.data ||
      !Array.isArray(graph.data.nodes) ||
      !Array.isArray(graph.data.edges)
    )
      return null;
    return toRailKnowledgeGraph(graph.data);
  }, [graph.data]);
  const title = graph.data?.title ?? translateUi("当前学习图谱", "Current learning graph");

  return (
    <div className="chat-graph-rail graph-workspace-rail">
      <div
        className="chat-graph-rail__switch"
        role="tablist"
        aria-label={translateUi("图谱视图", "Graph view")}
      >
        <Button
          aria-selected={isLearning}
          onClick={() => setView("learning")}
          role="tab"
          size="xs"
          variant={isLearning ? "secondary" : "ghost"}
        >
          {translateUi("当前学习图谱", "Current learning graph")}
        </Button>
        <Button
          aria-selected={!isLearning}
          onClick={() => setView("capability")}
          role="tab"
          size="xs"
          variant={!isLearning ? "secondary" : "ghost"}
        >
          {translateUi("能力成长图谱", "Learning growth graph")}
        </Button>
      </div>
      {isLearning ? (
        pendingGoalId ? (
          <div className="chat-graph-rail__canvas grid place-items-center px-5 text-center">
            <div>
              <CircleDot className="mx-auto size-5 text-muted-foreground" />
              <p className="mt-3 text-sm font-semibold">{translateUi("学习意向尚未生成图谱", "No graph generated for this learning intent yet")}</p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {translateUi("完成目标澄清和候选图谱审核后，Inspector 才会显示真实节点与关系。", "Nodes and relationships appear in the inspector after goal clarification and candidate graph review.")}
              </p>
            </div>
          </div>
        ) : railGraph ? (
          <BoundGraphRail
            graphId={graphId}
            railVisible={railVisible}
            selectedNodeId={selectedNodeId}
            title={title}
            workspaceId={workspaceId}
          />
        ) : (
          <div
            aria-live="polite"
            className="chat-graph-rail__canvas grid place-items-center px-4 text-center text-xs text-muted-foreground"
          >
            {!graphId || graph.isError || graph.data ? (
              <div>
                <p>
                  {!graphId
                    ? translateUi("当前路由没有绑定图谱。", "No graph is linked to this route.")
                    : translateUi("当前图谱读取失败，没有使用演示内容替代。", "The graph failed to load. No demo content was substituted.")}
                </p>
                <Button
                  disabled={!graphId}
                  className="mt-3"
                  onClick={() => void graph.refetch()}
                  size="xs"
                  variant="outline"
                >
                  {translateUi("重试", "Retry")}
                </Button>
              </div>
            ) : (
              translateUi("正在读取当前图谱…", "Loading current graph…")
            )}
          </div>
        )
      ) : (
        <CapabilityGraphRail workspaceId={workspaceId} />
      )}
    </div>
  );
}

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
