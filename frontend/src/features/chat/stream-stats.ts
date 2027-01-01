import { tx as translateUi } from '@/lib/i18n'
import { isNarrationKind } from './chat-message-parts';
/**
 * Client-side live stream metrics: first-token latency (TTFT) and token/s.
 *
 * The backend reports authoritative `provider_trace` numbers (`first_token_ms`,
 * `output_tokens`, `generation_duration_ms`) only on the terminal
 * `message.completed` event. For a *live* readout during streaming we measure
 * on the client: the wall-clock time from request start to the first
 * `part.delta`, plus a lightweight character-based token estimate updated on
 * every delta. When the terminal event arrives the badge switches to the
 * backend's accurate output-token count.
 *
 * State is kept in a module-level registry keyed by the local message id so it
 * survives React re-renders and animation-frame batching. Entries are tiny and
 * overwritten on the next stream for the same message.
 */
import { apiClient } from '@/api/client';
import { toast } from '@/lib/notifications';
import { useUserPreference, type Preference } from '@/lib/user-preferences';

export interface StreamStats {
  timing?: { traceId: string; start: number; marks: Record<string, number> };
  /** Wall-clock ms when the stream request was dispatched (client-side). */
  startedAt: number;
  /** Wall-clock ms when the first text delta was applied (client-side TTFT). */
  firstDeltaAt: number | null;
  /** Last wall-clock ms a delta was applied (for the live rate window). */
  lastDeltaAt: number | null;
  /** Cumulative character counts used by the token estimator. */
  cjkChars: number;
  asciiChars: number;
}

const PERFORMANCE_PREFERENCE_PATH = '/user-preferences/chat-display';
type PerformancePreferences = { stream_stats?: boolean; cache_hit?: boolean };
const STREAM_STATS_MAX_ENTRIES = 200;

const registry = new Map<string, StreamStats>();

// CJK ideographs and their extension blocks dominate LearnGraph chat output.
const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\u3400-\u4dbf]/;

function registerStats(messageId: string, stats: StreamStats): void {
  // Bound memory: evict oldest entries before inserting a new stream.
  if (!registry.has(messageId) && registry.size >= STREAM_STATS_MAX_ENTRIES) {
    const oldest = registry.keys().next().value;
    if (oldest !== undefined) registry.delete(oldest);
  }
  registry.set(messageId, stats);
}

export function beginStreamStats(messageId: string, startedAt: number, timing?: StreamStats['timing']): void {
  registerStats(messageId, {
    timing,
    startedAt,
    firstDeltaAt: null,
    lastDeltaAt: null,
    cjkChars: 0,
    asciiChars: 0,
  });
}

// A retry keeps the message ID but has a new version and a different wait.
export function linkStreamStats(localId: string, persistedId: string, version: number): void {
  const stats = registry.get(localId);
  if (stats && persistedId) registerStats(`${persistedId}:${version}`, stats);
}

export function streamStatsKey(id: string, version: number): string {
  const key = `${id}:${version}`;
  return registry.has(key) ? key : id;
}

export function markTurn(messageId: string, phase: string): void {
  const timing = registry.get(messageId)?.timing;
  if (!timing || timing.marks[phase] !== undefined) return;
  timing.marks[phase] = performance.now() - timing.start;
  if (phase === 'commit' || phase === 'text') {
    // User Timing stays local to the browser. Keep a bounded history in long sessions.
    const name = `learngraph:chat:${phase}`;
    try {
      if (performance.getEntriesByName(name).length >= STREAM_STATS_MAX_ENTRIES) performance.clearMeasures(name);
      performance.measure(name, { start: timing.start, detail: { traceId: timing.traceId, ...timing.marks } });
    } catch { /* User Timing Level 3 is optional in embedded browsers. */ }
  }
}

export function recordStreamDelta(messageId: string, delta: string): void {
  if (!delta) return;
  const stats = registry.get(messageId);
  if (!stats) return;
  if (stats.firstDeltaAt === null && !hasBodyText(delta)) return;
  const now = Date.now();
  if (stats.firstDeltaAt === null) {
    stats.firstDeltaAt = now;
    markTurn(messageId, 'text');
  }
  stats.lastDeltaAt = now;
  for (const character of delta) {
    if (CJK_RE.test(character)) stats.cjkChars += 1;
    else stats.asciiChars += 1;
  }
}

export function lookupStreamStats(messageId: string): StreamStats | undefined {
  return registry.get(messageId);
}

export function hasBodyText(value: string | undefined): boolean {
  return !!value && /[^\s\u200b-\u200f\u2060\ufeff]/u.test(value);
}

/**
 * Extract the text delta from a raw SSE event data object (structural check,
 * mirroring `isMessagePart` without importing chat UI helpers). Returns an
 * empty string for non-delta events so callers can record unconditionally.
 */
export function deltaTextOf(data: Record<string, unknown>): string {
  const part = data.part;
  if (typeof part !== "object" || part === null) return "";
  if ('type' in part && part.type !== 'text') return '';
  const metadata = (part as Record<string, unknown>).data;
  if (metadata && typeof metadata === 'object' && 'kind' in metadata && isNarrationKind(metadata.kind)) return '';
  const delta = (part as Record<string, unknown>).content_delta;
  return typeof delta === "string" ? delta : "";
}

/**
 * Rough live token estimate: CJK characters are denser (~0.8 token/char) while
 * ASCII text averages roughly 4 chars/token. Only used for the *live* readout;
 * the completed badge uses the backend's real `output_tokens`.
 */
export function estimateStreamTokens(stats: StreamStats): number {
  return Math.round(stats.cjkChars * 0.8 + stats.asciiChars / 4);
}

export function formatMilliseconds(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "–";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}

export function formatTokensPerSecond(tokensPerSecond: number): string {
  if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return "–";
  if (tokensPerSecond >= 100) return `${Math.round(tokensPerSecond)} tok/s`;
  return `${tokensPerSecond.toFixed(1)} tok/s`;
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0 tok";
  return `${Math.round(tokens).toLocaleString("en-US")} tok`;
}

export function usePerformancePreferences(workspaceId?: string) {
  const query = useUserPreference<PerformancePreferences>(PERFORMANCE_PREFERENCE_PATH, workspaceId);
  const value = query.data?.value;
  async function save(key: keyof PerformancePreferences, enabled: boolean) {
    if (!query.scope.enabled) return;
    try {
      const saved = await apiClient.patch<Preference<PerformancePreferences>>(PERFORMANCE_PREFERENCE_PATH, { [key]: enabled }, { headers: query.scope.headers });
      query.accept(saved);
    } catch {
      toast.error(translateUi("显示设置保存失败，请重试。", "Failed to save display settings. Please retry."));
    }
  }
  return { showStreamStats: value?.stream_stats !== false, showCacheHit: value?.cache_hit !== false, save, ready: query.isSuccess };
}

export function useShowStreamStats(): [boolean] {
  return [usePerformancePreferences().showStreamStats];
}

export function useShowCacheHit(): [boolean] {
  return [usePerformancePreferences().showCacheHit];
}
