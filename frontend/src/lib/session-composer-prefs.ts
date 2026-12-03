/**
 * Per-session composer preferences (response mode / thinking / search).
 * Stored in localStorage so switching sessions retains each session's last
 * selection without leaking across tabs of different sessions.
 */

import type { MessageCreateRequest } from "@/types/sessions";

export type ResponseMode = "fast" | "thinking" | "agentic";

/**
 * Response modes exposed in the UI. 「思考」(reasoning without tools) was
 * retired: legacy values collapse into 智能体 so stored prefs and workspace
 * defaults keep working while the recorded thinking effort is preserved.
 */
export type UiResponseMode = "fast" | "agentic";

export function normalizeResponseMode(value: unknown): UiResponseMode {
  return value === "fast" ? "fast" : "agentic";
}

export type ThinkingMode = NonNullable<MessageCreateRequest["thinking_mode"]>;
export type SearchRoute = NonNullable<MessageCreateRequest["search_route"]>;
export type GenerationMode = NonNullable<MessageCreateRequest["generation_mode"]>;

export interface SessionComposerPrefs {
  responseMode: ResponseMode;
  thinkingMode: ThinkingMode;
  searchRoute: SearchRoute;
  generationMode: GenerationMode;
  requireStreamSvg?: boolean;
  providerId?: string;
  modelId?: string;
  imageProviderId?: string;
  imageModelId?: string;
  thinkingMappingVersion?: number;
}

const STORAGE_KEY = "learngraph:session-composer-prefs";

/** Product fallback when no workspace setting is available. */
const PRODUCT_DEFAULT_RESPONSE_MODE: ResponseMode = "agentic";

/** New-session defaults: 智能体 + 联网 + 中等思维度 (D-CHAT composer). */
const DEFAULT_PREFS: SessionComposerPrefs = {
  responseMode: PRODUCT_DEFAULT_RESPONSE_MODE,
  thinkingMode: "medium",
  searchRoute: "auto",
  generationMode: "text",
};

type PrefsMap = Record<string, SessionComposerPrefs>;

function readAll(): PrefsMap {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as PrefsMap;
  } catch {
    return {};
  }
}

function writeAll(map: PrefsMap): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Quota / private mode — keep in-memory only for this call stack.
  }
}

function isThinkingMode(value: unknown): value is ThinkingMode {
  return (
    value === "off" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  );
}

function isSearchRoute(value: unknown): value is SearchRoute {
  return (
    value === "disabled" ||
    value === "model_native" ||
    value === "external" ||
    value === "local" ||
    value === "auto"
  );
}

function isGenerationMode(value: unknown): value is GenerationMode {
  return value === "text" || value === "image";
}

export function normalizeComposerPrefs(
  value: unknown,
): SessionComposerPrefs {
  if (!value || typeof value !== "object") return { ...DEFAULT_PREFS };
  const record = value as Record<string, unknown>;
  return {
    ...(record.thinkingMappingVersion === 2 ? { thinkingMappingVersion: 2 } : {}),
    responseMode: normalizeResponseMode(record.responseMode),
    thinkingMode: isThinkingMode(record.thinkingMode)
      ? record.thinkingMode
      : DEFAULT_PREFS.thinkingMode,
    searchRoute: isSearchRoute(record.searchRoute)
      ? record.searchRoute
      : DEFAULT_PREFS.searchRoute,
    generationMode: isGenerationMode(record.generationMode)
      ? record.generationMode
      : DEFAULT_PREFS.generationMode,
    ...(record.requireStreamSvg === true ? { requireStreamSvg: true } : {}),
    providerId:
      typeof record.providerId === "string" && record.providerId
        ? record.providerId
        : undefined,
    modelId:
      typeof record.modelId === "string" && record.modelId
        ? record.modelId
        : undefined,
    imageProviderId:
      typeof record.imageProviderId === "string" && record.imageProviderId
        ? record.imageProviderId
        : undefined,
    imageModelId:
      typeof record.imageModelId === "string" && record.imageModelId
        ? record.imageModelId
        : undefined,
  };
}

export function getSessionComposerPrefs(
  sessionId: string | null | undefined,
): SessionComposerPrefs {
  if (!sessionId || sessionId === "new") return { ...DEFAULT_PREFS };
  const map = readAll();
  return normalizeComposerPrefs(map[sessionId]);
}

/** True when this session has an explicit localStorage prefs entry. */
export function hasSessionComposerPrefs(
  sessionId: string | null | undefined,
): boolean {
  if (!sessionId || sessionId === "new") return false;
  const map = readAll();
  return Boolean(map[sessionId] && typeof map[sessionId] === "object");
}

export function setSessionComposerPrefs(
  sessionId: string | null | undefined,
  prefs: Partial<SessionComposerPrefs>,
): SessionComposerPrefs {
  if (!sessionId || sessionId === "new") {
    return normalizeComposerPrefs({ ...DEFAULT_PREFS, ...prefs });
  }
  const map = readAll();
  const next = normalizeComposerPrefs({
    ...getSessionComposerPrefs(sessionId),
    ...prefs,
  });
  map[sessionId] = next;
  writeAll(map);
  return next;
}

/** Copy prefs from a parent session onto a newly branched session. */
export function inheritSessionComposerPrefs(
  sourceSessionId: string | null | undefined,
  targetSessionId: string | null | undefined,
): SessionComposerPrefs {
  const source = getSessionComposerPrefs(sourceSessionId);
  return setSessionComposerPrefs(targetSessionId, source);
}

/**
 * Infer composer prefs from a durable server model_snapshot when no local
 * prefs exist yet (e.g. first open after refresh on another device).
 */
export function prefsFromModelSnapshot(
  snapshot: Record<string, unknown> | null | undefined,
): Partial<SessionComposerPrefs> {
  if (!snapshot || typeof snapshot !== "object") return {};
  const thinking = snapshot.thinking_mode;
  const agentMode = snapshot.agent_mode;
  const result: Partial<SessionComposerPrefs> = {};
  if (typeof snapshot.provider_id === "string" && snapshot.provider_id) {
    result.providerId = snapshot.provider_id;
  }
  if (typeof snapshot.model_id === "string" && snapshot.model_id) {
    result.modelId = snapshot.model_id;
  }
  if (isThinkingMode(thinking)) {
    result.thinkingMode = thinking;
  }
  if (isSearchRoute(snapshot.search_route)) {
    result.searchRoute = snapshot.search_route;
  }
  if (isGenerationMode(snapshot.generation_mode)) {
    result.generationMode = snapshot.generation_mode;
  }
  if (snapshot.require_stream_svg === true) {
    result.requireStreamSvg = true;
  }
  if (agentMode === true) {
    result.responseMode = "agentic";
  } else if (isThinkingMode(thinking) && thinking !== "off") {
    // 「思考」已下线：保留思考力度，响应模式落到智能体。
    result.responseMode = "agentic";
    result.thinkingMode = thinking;
  } else if (thinking === "off") {
    result.responseMode = "fast";
    result.thinkingMode = "off";
  }
  return result;
}

export function defaultComposerPrefs(
  overrides: Partial<SessionComposerPrefs> = {},
): SessionComposerPrefs {
  return normalizeComposerPrefs({ ...DEFAULT_PREFS, ...overrides });
}

/**
 * Build new-session defaults, optionally applying a workspace-level response
 * mode override (极速 / 智能体).
 */
export function defaultComposerPrefsForResponseMode(
  responseMode: ResponseMode | null | undefined,
): SessionComposerPrefs {
  const mode = normalizeResponseMode(responseMode);
  return defaultComposerPrefs({
    responseMode: mode,
    thinkingMode: mode === "fast" ? "off" : DEFAULT_PREFS.thinkingMode,
  });
}

/** True when prefs still match the product new-session defaults (no user override). */
export function isDefaultComposerPrefs(
  prefs: SessionComposerPrefs | null | undefined,
  workspaceDefaultResponseMode?: ResponseMode | null,
): boolean {
  if (!prefs) return true;
  const baseline = defaultComposerPrefsForResponseMode(
    workspaceDefaultResponseMode,
  );
  return (
    prefs.responseMode === baseline.responseMode &&
    prefs.thinkingMode === baseline.thinkingMode &&
    prefs.searchRoute === baseline.searchRoute &&
    prefs.generationMode === baseline.generationMode &&
    prefs.requireStreamSvg !== true
  );
}
