import { tx as translateUi, getLocale as uiLocale } from '@/lib/i18n';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { scheduleSessionRefresh } from "@/lib/session-refresh";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { lazy, memo, Suspense } from "react";
import { useI18n } from "@/lib/i18n";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, NavLink, useLocation, useNavigate, useParams } from "react-router-dom";
import {
  Archive,
  BookOpenText,
  Brain,
  CalendarDays,
  Cat,
  ChevronDown,
  Files,
  GraduationCap,
  Home,
  LogOut,
  MessageSquareText,
  MessagesSquare,
  MoreHorizontal,
  Network,
  PanelLeftClose,
  Package,
  Search,
  Settings,
} from "lucide-react";
import { toast } from '@/lib/notifications';
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { WORKSPACE_SPLIT_SESSION_PARAM } from "@/features/chat/workspace-tabs-state";
import { useSessionNavigator } from "./use-session-navigator";
import { SessionProjects } from "./session-projects";
import {
  toSidebarSession,
  nestSidebarSessions,
  flattenSidebarSessions,
  type SidebarSession,
  type SidebarProject,
} from "./session-sidebar-model";
import { useSessionDetail, updateSessionCaches, removeSessionsFromCaches, summaryOf } from "@/lib/session-queries";
import { getSessionAncestors, listSessionPage, getSession } from "@/api/session-browser";
import {
  createGraphOpenCoordinator,
  graphVisit,
  rememberGraphVisit,
  pickGraphConversation,
} from "@/lib/graph-folder-navigation";
import { claimLearningNodeNavigation } from "@/lib/learning-node-binding";
import { openGraphFolder } from "@/api/workflow";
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
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { defaultUserAvatar } from "@/lib/user-avatar";
import { useCanLogOut } from "@/lib/deployment-profile";
import { NativeConnectionMenuItem } from "@/features/mobile/native-connection-menu-item";
import { workspaceQueryKey } from "@/lib/query-keys";
import { publishLearningNodeContext, type LearningNodeContext } from "@/lib/session-graph-binding";
import { SidebarVersion } from "@/components/layout/sidebar-version";
import { useAuth } from "@/features/auth/auth-context-value";
import { SessionShareDialog } from "@/features/chat/session-share-dialog";
import {
  archiveProject,
  archiveSession,
  assignSessionProject,
  createProject as createProjectRecord,
  deleteProject as deleteProjectRecord,
  deleteSession as deleteSessionRecord,
  deleteSessionsBatch,
  getProjectDeleteImpact,
  getSessionDeleteImpact,
  getSessionBatchDeleteImpact,
  listProjectPage,
  getProject,
  listSettings,
  reorderPinnedProjects,
  restoreProject,
  restoreSession,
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
import { getSessionActivitySnapshot, markSessionViewed, subscribeSessionActivity } from "@/lib/session-activity";
import {
  defaultComposerPrefsForResponseMode,
  hasSessionComposerPrefs,
  setSessionComposerPrefs,
} from "@/lib/session-composer-prefs";
import { isLivingAgentExperimentEnabled, readChatDefaultResponseMode } from "@/lib/workspace-settings";
import { readProjectSortMode } from "@/lib/project-sorting";
import type { ProjectSortMode } from "@/types/workflow";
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
import type { DeleteImpact } from "@/types/workflow";
import type { WorkspaceSetting } from "@/types/settings";

const WorkspaceSearchDialog = lazy(() => import("./workspace-search-dialog").then(module => ({ default: module.WorkspaceSearchDialog })));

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
export const MemoSidebarNav = memo(SidebarNav);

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
