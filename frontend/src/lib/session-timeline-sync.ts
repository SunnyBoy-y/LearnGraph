import { apiClient, ApiError, type ApiClient } from '@/api/client'
import { authStore } from '@/api/auth-store'
import type { Message, MessageListPage } from '@/types/sessions'

export const VISIBLE_TIMELINE_POLL_MS = 2_000
const MAX_CACHED_PAGES = 64
const HISTORY_CHAR_BUDGET = 8 * 1024 * 1024

/** Page validators live only as long as the currently mounted chat surface. */
export class ConditionalSessionTimeline {
  private cached = new Map<string, { etag: string; page: MessageListPage; chars: number }>()
  private scope = ''
  private readonly client: Pick<ApiClient, 'getConditional'>
  private readonly identity: () => string
  constructor(client: Pick<ApiClient, 'getConditional'> = apiClient,
    identity: () => string = () => JSON.stringify([apiClient.baseUrl, authStore.getAccessToken(), authStore.getWorkspaceId()])) {
    this.client = client; this.identity = identity
  }

  private async page(sessionId: string, limit: number, beforeId: string | undefined, active: Set<string>, signal?: AbortSignal): Promise<MessageListPage> {
    const scope = this.identity(), path = `/sessions/${encodeURIComponent(sessionId)}/messages`
    if (this.scope !== scope) { this.cached.clear(); this.scope = scope }
    const key = JSON.stringify([path, limit, beforeId]), prior = this.cached.get(key)
    const response = await this.client.getConditional<MessageListPage>(path, prior?.etag, { signal, query: { limit, before_id: beforeId, compact: 'false' } })
    if (signal?.aborted || scope !== this.identity()) throw new DOMException('Conversation identity changed', 'AbortError')
    const page = response.notModified ? prior?.page : response.data
    if (!page) throw new Error('会话同步未返回可用内容，请刷新重试')
    const etag = response.notModified ? prior?.etag : response.etag
    const chars = response.notModified ? prior?.chars : response.bodyChars
    this.cached.delete(key)
    // Keep the newest window stable if one read spans more than the cache.
    if (!etag || active.size >= MAX_CACHED_PAGES) return page
    active.add(key)
    this.cached.set(key, { etag, page, chars: chars ?? 0 })
    if (this.cached.size > MAX_CACHED_PAGES) this.cached.delete(this.cached.keys().next().value!)
    return page
  }

  private trimInactive(active: ReadonlySet<string>) {
    // Use decoded response length, not compressed Content-Length or a second
    // JSON.stringify. Prefer visible pages over previously opened sessions.
    let chars = 0
    for (const entry of this.cached.values()) chars += entry.chars
    for (const [key, entry] of this.cached) {
      if (chars <= HISTORY_CHAR_BUDGET) break
      if (active.has(key)) continue
      this.cached.delete(key)
      chars -= entry.chars
    }
  }

  async read(sessionId: string, limit: number, signal?: AbortSignal, previous: readonly Message[] = [], retryMovedCursor = true): Promise<MessageListPage> {
    const active = new Set<string>()
    try {
      return await this.readWindow(sessionId, limit, signal, previous, retryMovedCursor, active)
    } finally {
      this.trimInactive(active)
    }
  }

  private async readWindow(sessionId: string, limit: number, signal: AbortSignal | undefined, previous: readonly Message[], retryMovedCursor: boolean, active: Set<string>): Promise<MessageListPage> {
    let page = await this.page(sessionId, limit, undefined, active, signal)
    if (!page.has_more_before || (page.items.length >= limit && (page.items === previous || !previous.length))) return page
    const pages = [page.items]
    let oldest = page.items[0]
    const ids = new Set(page.items.map(item => item.id))
    const known = new Set(previous.map(item => item.id))
    const target = Math.max(limit, previous.length + page.items.filter(item => !known.has(item.id)).length)
    // Revalidate only pages the user already opened. Latest-only comparisons
    // cannot observe an edit/deletion in the older visible part of the timeline.
    while (ids.size < target && page.has_more_before && oldest) {
      let older: MessageListPage
      try { older = await this.page(sessionId, limit, oldest.id, active, signal) }
      catch (error) {
        // A just-deleted page cursor is not proof that the conversation vanished.
        if (error instanceof ApiError && error.status === 404) {
          if (retryMovedCursor) return this.read(sessionId, limit, signal, previous, false)
          throw new DOMException('Timeline cursor moved', 'AbortError')
        }
        throw error
      }
      if (!older.items.length) { page = older; break }
      const additional = older.items.filter(item => {
        if (ids.has(item.id)) return false
        ids.add(item.id)
        return true
      })
      if (!additional.length) break
      pages.push(additional)
      oldest = additional[0]
      page = older
    }
    const items = pages.length === 1 ? pages[0] : pages.reverse().flat()
    return { ...page, items, oldest_id: items[0]?.id ?? null, newest_id: items.at(-1)?.id ?? null }
  }
}

export function timelinePollInterval(sessionId: string, localStreaming: boolean, status: string): number | false {
  return sessionId && sessionId !== 'new' && !localStreaming && status !== 'streaming' && status !== 'submitted'
    ? VISIBLE_TIMELINE_POLL_MS : false
}

/** A timeline response can arrive after the live stream has updated the query cache. */
export async function readVisibleSessionTimeline(timeline: ConditionalSessionTimeline, sessionId: string, limit: number, options: {
  signal?: AbortSignal
  previous: readonly Message[]
  isStreaming: () => boolean
  current: () => Message[] | undefined
  onPage: (page: MessageListPage) => void
}): Promise<Message[]> {
  const page = await timeline.read(sessionId, limit, options.signal, options.previous)
  const current = options.current()
  // The stream can finish and reconcile durable messages before this older GET returns.
  if (current !== undefined && current !== options.previous) return current
  // The live overlay can outlast the history cache when switching sessions.
  // Protect existing rows, but let an empty timeline hydrate during the stream.
  if (options.isStreaming() && options.previous.length > 0) {
    return current ?? [...options.previous]
  }
  options.onPage(page)
  return page.items
}
