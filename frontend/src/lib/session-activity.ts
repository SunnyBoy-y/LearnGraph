/**
 * Client-side session activity: concurrent generation tracking, unread-complete
 * dots, and sidebar sort order.
 *
 * Sort tiers (pinned groups first, then within each group):
 *   0. Recently active — real content activity (user sent a message, or the
 *      model finished while the user was viewing). Merely opening a session
 *      does NOT count, so the sidebar never reorders from navigation alone.
 *   1. Model finished while the user was elsewhere (black-dot / unread)
 *   2. Everything else by updated_at
 */

export type SessionActivity = {
  running: boolean;
  /** Model finished while this session was not the active view. */
  unreadCompleted: boolean;
  /** Generation failed or was interrupted unexpectedly while not viewed. */
  unreadError?: boolean;
  completedAt: number | null;
  /** Last real content activity (user sent / model finished while viewing). */
  lastTouchedAt: number;
};

export type SessionActivityMap = ReadonlyMap<string, SessionActivity>;
export type SessionActivityEvent =
  | { kind: 'running'; sessionId: string; running: boolean }
  | { kind: 'finished'; sessionId: string; viewing: boolean; at: number; error?: boolean }
  | { kind: 'touched'; sessionId: string; at: number }
  | { kind: 'viewed'; sessionId: string };
const eventListeners = new Set<(event: SessionActivityEvent) => void>();
export function subscribeSessionActivityEvents(listener: (event: SessionActivityEvent) => void): () => void {
  eventListeners.add(listener);
  return () => { eventListeners.delete(listener); };
}
function emitActivityEvent(event: SessionActivityEvent) { for (const listener of eventListeners) listener(event); }

const STORAGE_KEY = "learngraph:session-activity:v1";

function normalizeActivity(next: SessionActivity): SessionActivity {
  const normalized: SessionActivity = {
    running: next.running === true,
    unreadCompleted: next.unreadCompleted === true,
    completedAt: next.completedAt ?? null,
    lastTouchedAt: next.lastTouchedAt ?? 0,
  };
  if (next.unreadError === true) {
    normalized.unreadError = true;
  }
  return normalized;
}

function persistMap(map: ReadonlyMap<string, SessionActivity>): void {
  if (typeof window === "undefined") return;
  try {
    if (map.size === 0) {
      window.localStorage.removeItem(STORAGE_KEY);
      return;
    }
    const obj: Record<string, SessionActivity> = {};
    for (const [id, value] of map.entries()) {
      obj[id] = value;
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Ignore storage quota or restricted environment errors.
  }
}

function readPersistedMap(): Map<string, SessionActivity> {
  const result = new Map<string, SessionActivity>();
  if (typeof window === "undefined") return result;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return result;
  }
  if (!raw) return result;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return result;
    const now = Date.now();
    let migrated = false;
    for (const [sessionId, entry] of Object.entries(parsed)) {
      if (!sessionId || sessionId === "new" || !entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const lastTouchedAt =
        typeof item.lastTouchedAt === "number" && Number.isFinite(item.lastTouchedAt) && item.lastTouchedAt >= 0
          ? item.lastTouchedAt
          : 0;
      const completedAt =
        typeof item.completedAt === "number" && Number.isFinite(item.completedAt) && item.completedAt >= 0
          ? item.completedAt
          : null;
      if (item.running === true) {
        // Software was closed while this session was still running: surface an unread error dot on reopen.
        migrated = true;
        result.set(sessionId, {
          running: false,
          unreadCompleted: false,
          unreadError: true,
          completedAt: completedAt ?? now,
          lastTouchedAt,
        });
        continue;
      }
      const unreadCompleted = item.unreadCompleted === true;
      const unreadError = item.unreadError === true;
      if (!unreadCompleted && !unreadError && completedAt == null && lastTouchedAt === 0) {
        continue;
      }
      result.set(
        sessionId,
        normalizeActivity({
          running: false,
          unreadCompleted,
          unreadError,
          completedAt,
          lastTouchedAt,
        }),
      );
    }
    if (migrated) {
      persistMap(result);
    }
    return result;
  } catch {
    return result;
  }
}

/** Re-hydrate session activity from localStorage (converting any orphaned running state to unreadError). */
export function hydrateSessionActivityFromStorage(): void {
  byId = readPersistedMap();
  emit();
}

/** Host hydration updates the original sidebar store without echoing stream events. */
export function seedSessionActivity(entries: ReadonlyMap<string, SessionActivity>, preserveIds: readonly string[] = []): void {
  const next = new Map<string, SessionActivity>();
  for (const [id, value] of entries.entries()) {
    next.set(id, normalizeActivity(value));
  }
  for (const id of preserveIds) {
    const current = byId.get(id);
    if (current) next.set(id, current); else next.delete(id);
  }
  byId = next;
  persistMap(byId);
  emit();
}

export type SidebarSortableSession = {
  id: string;
  pinned: boolean;
  /** ISO timestamp or epoch ms; missing sorts last within a tier. */
  updated_at?: string | number | null;
};

const EMPTY: SessionActivity = {
  running: false,
  unreadCompleted: false,
  completedAt: null,
  lastTouchedAt: 0,
};

let byId = readPersistedMap();
const listeners = new Set<() => void>();
let snapshot: SessionActivityMap = byId;

function emit() {
  snapshot = byId;
  for (const listener of listeners) listener();
}

function read(sessionId: string): SessionActivity {
  return byId.get(sessionId) ?? EMPTY;
}

function write(sessionId: string, next: SessionActivity) {
  if (!sessionId || sessionId === "new") return;
  const normalized = normalizeActivity(next);
  const prev = byId.get(sessionId);
  if (
    prev &&
    prev.running === normalized.running &&
    prev.unreadCompleted === normalized.unreadCompleted &&
    Boolean(prev.unreadError) === Boolean(normalized.unreadError) &&
    prev.completedAt === normalized.completedAt &&
    prev.lastTouchedAt === normalized.lastTouchedAt
  ) {
    return;
  }
  const map = new Map(byId);
  if (
    !normalized.running &&
    !normalized.unreadCompleted &&
    !normalized.unreadError &&
    normalized.completedAt == null &&
    normalized.lastTouchedAt === 0
  ) {
    map.delete(sessionId);
  } else {
    map.set(sessionId, normalized);
  }
  byId = map;
  persistMap(byId);
  emit();
}

export function getSessionActivity(sessionId: string): SessionActivity {
  return read(sessionId);
}

export function getSessionActivitySnapshot(): SessionActivityMap {
  return snapshot;
}

export function subscribeSessionActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Mark generation in flight for a session (sidebar spinner / concurrent runs). */
export function markSessionRunning(sessionId: string, running: boolean): void {
  if (!sessionId || sessionId === "new") return;
  const prev = read(sessionId);
  write(sessionId, {
    ...prev,
    running,
    ...(running ? { unreadError: false } : {}),
  });
  emitActivityEvent({ kind: 'running', sessionId, running });
}

/**
 * Model finished. If the user is still viewing this session, clear unread and
 * bump recency (a reply landing IS real content activity); otherwise set the
 * unread dot reminder (blue for complete, red for error) and stamp completion time for sort.
 */
export function markSessionGenerationFinished(
  sessionId: string,
  options: { viewing: boolean; at?: number; error?: boolean } = { viewing: false },
): void {
  if (!sessionId || sessionId === "new") return;
  const prev = read(sessionId);
  const at = options.at ?? Date.now();
  if (options.viewing) {
    write(sessionId, {
      ...prev,
      running: false,
      unreadCompleted: false,
      unreadError: false,
      completedAt: null,
      lastTouchedAt: Math.max(prev.lastTouchedAt, at),
    });
    emitActivityEvent({ kind: 'finished', sessionId, viewing: true, at, ...(options.error ? { error: true } : {}) });
    return;
  }
  write(sessionId, {
    ...prev,
    running: false,
    unreadCompleted: !options.error,
    unreadError: options.error === true,
    completedAt: at,
  });
  emitActivityEvent({ kind: 'finished', sessionId, viewing: false, at, ...(options.error ? { error: true } : {}) });
}

/**
 * User opened / focused a session — clear the unread/error dot and completion stamp.
 *
 * This intentionally does NOT bump `lastTouchedAt`: viewing alone must never
 * reorder the sidebar (opening an old session would otherwise jump it to the
 * top on every click). Only real content activity — a sent message or a model
 * reply finishing — moves a session up.
 */
export function markSessionViewed(sessionId: string): void {
  if (!sessionId || sessionId === "new") return;
  const prev = read(sessionId);
  write(sessionId, {
    ...prev,
    unreadCompleted: false,
    unreadError: false,
    completedAt: null,
  });
  emitActivityEvent({ kind: 'viewed', sessionId });
}

/** User sent a message — bump recency so the session sorts to the front. */
export function markSessionTouched(
  sessionId: string,
  at: number = Date.now(),
): void {
  if (!sessionId || sessionId === "new") return;
  const prev = read(sessionId);
  write(sessionId, {
    ...prev,
    lastTouchedAt: Math.max(prev.lastTouchedAt, at),
  });
  emitActivityEvent({ kind: 'touched', sessionId, at });
}

function toEpoch(value: string | number | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/**
 * Sort tier within a pin group:
 * 0 = recently active (real content activity: sent message / reply finished
 *     while viewing)
 * 1 = model finished while the user was elsewhere (black-dot)
 * 2 = everything else
 */
export function sessionSortTier(
  activity: SessionActivity | undefined,
): 0 | 1 | 2 {
  const state = activity ?? EMPTY;
  // Unread completion or error wins over stale touch so dot sessions gather under
  // pinned and above idle history, ordered by completedAt.
  if (state.unreadCompleted || state.unreadError) return 1;
  if (state.lastTouchedAt > 0) return 0;
  return 2;
}

export function compareSidebarSessions(
  left: SidebarSortableSession,
  right: SidebarSortableSession,
  activity: SessionActivityMap = snapshot,
): number {
  const leftPinned = left.pinned === true;
  const rightPinned = right.pinned === true;
  if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;

  const leftActivity = activity.get(left.id);
  const rightActivity = activity.get(right.id);
  const leftTier = sessionSortTier(leftActivity);
  const rightTier = sessionSortTier(rightActivity);
  if (leftTier !== rightTier) return leftTier - rightTier;

  if (leftTier === 1) {
    const completedDelta =
      (rightActivity?.completedAt ?? 0) - (leftActivity?.completedAt ?? 0);
    if (completedDelta !== 0) return completedDelta;
  }
  if (leftTier === 0) {
    const touchDelta =
      (rightActivity?.lastTouchedAt ?? 0) - (leftActivity?.lastTouchedAt ?? 0);
    if (touchDelta !== 0) return touchDelta;
  }

  const updatedDelta = toEpoch(right.updated_at) - toEpoch(left.updated_at);
  if (updatedDelta !== 0) return updatedDelta;
  return left.id.localeCompare(right.id);
}

export function sortSidebarSessions<T extends SidebarSortableSession>(
  sessions: readonly T[],
  activity: SessionActivityMap = snapshot,
): T[] {
  return [...sessions].sort((left, right) =>
    compareSidebarSessions(left, right, activity),
  );
}
