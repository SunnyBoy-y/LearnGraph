import { tx as translateUi } from '@/lib/i18n'
import type { ProjectSortMode } from "@/types/workflow";
import type { WorkspaceSetting } from "@/types/settings";
import { UI_PREFERENCES_SETTING_KEY } from "./sidebar-folders";

export const PROJECT_SORT_MODE_FIELD = "sidebar_project_sort";
export const DEFAULT_PROJECT_SORT_MODE: ProjectSortMode = "recent_activity";

export const PROJECT_SORT_OPTIONS: ReadonlyArray<{
  value: ProjectSortMode;
  label: string;
}> = [
  { value: "recent_activity", label: "最近活跃" },
  { value: "created_desc", label: "最新创建" },
  { value: "created_asc", label: "最早创建" },
  { value: "title_asc", get label() { return translateUi("项目名称", "Project name") } },
];

const VALID_SORT_MODES = new Set<ProjectSortMode>(
  PROJECT_SORT_OPTIONS.map((item) => item.value),
);

function localSortKey(workspaceId: string): string {
  return `learngraph:project-sort:${workspaceId}`;
}

export function normalizeProjectSortMode(value: unknown): ProjectSortMode | null {
  if (typeof value === "string" && VALID_SORT_MODES.has(value as ProjectSortMode)) {
    return value as ProjectSortMode;
  }
  return null;
}

export function readLocalProjectSortMode(workspaceId: string): ProjectSortMode {
  if (!workspaceId || typeof window === "undefined") return DEFAULT_PROJECT_SORT_MODE;
  try {
    const raw = window.localStorage.getItem(localSortKey(workspaceId));
    return normalizeProjectSortMode(raw) ?? DEFAULT_PROJECT_SORT_MODE;
  } catch {
    return DEFAULT_PROJECT_SORT_MODE;
  }
}

export function writeLocalProjectSortMode(
  workspaceId: string,
  mode: ProjectSortMode,
): void {
  if (!workspaceId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(localSortKey(workspaceId), mode);
  } catch {
    // Ignore private mode / quota errors.
  }
}

export function readProjectSortMode(
  settings: WorkspaceSetting[] | undefined,
  workspaceId: string,
): ProjectSortMode {
  if (Array.isArray(settings)) {
    const prefs = settings.find((item) => item.key === UI_PREFERENCES_SETTING_KEY)?.value;
    if (prefs && typeof prefs === "object" && !Array.isArray(prefs)) {
      const remote = normalizeProjectSortMode(
        (prefs as Record<string, unknown>)[PROJECT_SORT_MODE_FIELD],
      );
      if (remote) return remote;
    }
  }
  return readLocalProjectSortMode(workspaceId);
}

export function withProjectSortMode(
  preferences: unknown,
  mode: ProjectSortMode,
): Record<string, unknown> {
  const current =
    preferences && typeof preferences === "object" && !Array.isArray(preferences)
      ? (preferences as Record<string, unknown>)
      : {};
  return {
    ...current,
    [PROJECT_SORT_MODE_FIELD]: mode,
  };
}

function toMs(iso?: string | null): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export type SortableProject = {
  id: string;
  title: string;
  status: string;
  isPinned?: boolean;
  position?: number;
  lastActivityAt?: string | null;
  createdAt?: string | null;
};

export function sortSidebarProjects<T extends SortableProject>(
  projects: readonly T[],
  sortMode: ProjectSortMode = DEFAULT_PROJECT_SORT_MODE,
): T[] {
  const active = projects.filter((project) => project.status !== "archived");
  return [...active].sort((a, b) => {
    const aPinned = Boolean(a.isPinned);
    const bPinned = Boolean(b.isPinned);
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    if (aPinned && bPinned) {
      const posDiff = (a.position ?? 0) - (b.position ?? 0);
      if (posDiff !== 0) return posDiff;
    }

    const aCreated = toMs(a.createdAt);
    const bCreated = toMs(b.createdAt);
    if (sortMode === "created_desc") {
      if (bCreated !== aCreated) return bCreated - aCreated;
    } else if (sortMode === "created_asc") {
      if (aCreated !== bCreated) return aCreated - bCreated;
    } else if (sortMode === "title_asc") {
      const aTitle = a.title.toLowerCase();
      const bTitle = b.title.toLowerCase();
      if (aTitle !== bTitle) return aTitle < bTitle ? -1 : 1;
      if (bCreated !== aCreated) return bCreated - aCreated;
    } else {
      const aActivity = toMs(a.lastActivityAt ?? a.createdAt);
      const bActivity = toMs(b.lastActivityAt ?? b.createdAt);
      if (bActivity !== aActivity) return bActivity - aActivity;
      if (bCreated !== aCreated) return bCreated - aCreated;
    }

    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
