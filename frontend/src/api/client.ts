import { readByteRange } from "@/lib/byte-range"
import { isNativeDesktopHost } from '@/lib/native-desktop'
import {
  adaptiveTimeoutMs,
  computeJitteredBackoffMs,
  networkQualityStore,
} from '@/lib/network-quality'
import type { ApiErrorEnvelope, ValidationIssue } from '@/types/common'

import { authStore } from './auth-store'
import { clearAuthenticatedClientState } from '@/lib/auth-query-cache'
import { clearSelectionExplanations } from '@/features/chat/selection-explanation'
import { clearQuestionChoiceState } from '@/lib/question-choice-state'
import { parseSseResponse } from './sse'
import type { SseEvent, SseParseOptions } from './sse'

export type QueryValue = string | number | boolean | null | undefined
export type QueryParams = Record<string, QueryValue | QueryValue[]>

export interface ApiRequestOptions {
  signal?: AbortSignal
  headers?: HeadersInit
  query?: QueryParams
  auth?: boolean
  workspace?: boolean
  /** Request timeout in milliseconds; scales on weak networks. Pass `0` to disable. */
  timeoutMs?: number
  /** Disable automatic retry even for idempotent requests. */
  noRetry?: boolean
}

export interface ApiStreamOptions extends ApiRequestOptions, SseParseOptions {}

export interface ApiClientConfig {
  baseUrl?: string
  fetch?: typeof fetch
  accessToken?: () => string | null | undefined
  workspaceId?: () => string | null | undefined
}

interface RequestBody {
  value: unknown
  kind: 'json' | 'raw'
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: unknown
  readonly method: string
  readonly url: string
  readonly responseBody: unknown

  constructor(input: {
    status: number
    code: string
    message: string
    details?: unknown
    method: string
    url: string
    responseBody?: unknown
    cause?: unknown
  }) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause })
    this.name = 'ApiError'
    this.status = input.status
    this.code = input.code
    this.details = input.details
    this.method = input.method
    this.url = input.url
    this.responseBody = input.responseBody
  }
}

export function resolveApiBaseUrl(value?: string): string {
  const configured = value?.trim()
  if (!configured) return '/api/v1'
  const normalized = configured === '/' ? '' : configured.replace(/\/+$/, '')
  if (!normalized || normalized.endsWith('/api/v1')) return normalized || '/api/v1'
  return `${normalized}/api/v1`
}

function appendQuery(url: string, query?: QueryParams): string {
  if (!query) return url
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    const values = Array.isArray(value) ? value : [value]
    for (const item of values) {
      if (item !== null && item !== undefined) params.append(key, String(item))
    }
  }
  const serialized = params.toString()
  if (!serialized) return url
  return `${url}${url.includes('?') ? '&' : '?'}${serialized}`
}

function joinUrl(baseUrl: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return `${baseUrl}${normalizedPath}` || '/'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

async function readResponseBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) return undefined
  return parseResponseText(await response.text())
}

function parseResponseText(text: string): unknown {
  if (!text) return undefined

  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

function appError(body: unknown): ApiErrorEnvelope['error'] | null {
  if (!isRecord(body) || !isRecord(body.error)) return null
  if (typeof body.error.code !== 'string' || typeof body.error.message !== 'string') return null
  return {
    code: body.error.code,
    message: body.error.message,
    details: body.error.details,
  }
}

function validationIssues(body: unknown): ValidationIssue[] | null {
  if (!isRecord(body) || !Array.isArray(body.detail)) return null
  const issues = body.detail.filter(
    (item): item is ValidationIssue => isRecord(item) && typeof item.msg === 'string',
  )
  return issues.length > 0 ? issues : null
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error instanceof DOMException && error.name === 'AbortError')
}

/**
 * Retry policy for requests that are safe to replay.
 *
 * GET/HEAD are idempotent, so a transient 502/503/504 (typically the backend
 * restarting under `uvicorn --reload`, or the Vite proxy briefly refusing the
 * target) is retried with a short backoff. Mutating methods are never retried,
 * and neither are 4xx responses (a 401 must run its session-expiry flow once).
 */
const RETRYABLE_METHODS = new Set(['GET', 'HEAD'])
const RETRYABLE_STATUSES = new Set([502, 503, 504])
const MAX_RETRY_ATTEMPTS = 3
const BASE_RETRY_DELAY_MS = 500
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_TRANSFER_TIMEOUT_MS = 120_000
const DEFAULT_SSE_CONNECT_TIMEOUT_MS = 45_000

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

export class ApiClient {
  readonly baseUrl: string
  private readonly fetcher: typeof fetch
  private readonly accessToken: () => string | null | undefined
  private readonly workspaceId: () => string | null | undefined

  constructor(config: ApiClientConfig = {}) {
    this.baseUrl = resolveApiBaseUrl(config.baseUrl ?? import.meta.env.VITE_API_BASE_URL)
    this.fetcher = config.fetch ?? globalThis.fetch.bind(globalThis)
    this.accessToken = config.accessToken ?? (() => authStore.getAccessToken())
    this.workspaceId = config.workspaceId ?? (() => authStore.getWorkspaceId())
  }

  private async fetchResponse(
    method: string,
    path: string,
    options: ApiRequestOptions,
    body?: RequestBody,
    allowNotModified = false,
  ): Promise<Response> {
    const url = appendQuery(joinUrl(this.baseUrl, path), options.query)
    const headers = new Headers(options.headers)
    if (options.auth !== false && !headers.has('Authorization')) {
      const token = this.accessToken()
      if (token) headers.set('Authorization', `Bearer ${token}`)
    }
    if (options.workspace !== false && !headers.has('X-Workspace-ID')) {
      const workspaceId = this.workspaceId()
      if (workspaceId) headers.set('X-Workspace-ID', workspaceId)
    }
    if (!headers.has('X-Device-ID')) {
      headers.set('X-Device-ID', authStore.getDeviceId())
    }

    let requestBody: BodyInit | undefined
    if (body?.kind === 'json' && body.value !== undefined) {
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
      requestBody = JSON.stringify(body.value)
    } else if (body?.kind === 'raw') {
      requestBody = body.value as BodyInit
    }

    const isSseStream = headers.get('Accept')?.includes('text/event-stream') ?? false
    // Safe to retry: GET/HEAD, or mutating requests explicitly guarded by an
    // Idempotency-Key (excluding SSE streams, which run their own Last-Event-ID loop).
    const retryable =
      !options.noRetry &&
      !isSseStream &&
      (RETRYABLE_METHODS.has(method) || headers.has('Idempotency-Key'))
    const defaultTimeout = isSseStream
      ? DEFAULT_SSE_CONNECT_TIMEOUT_MS
      : body?.kind === 'raw'
        ? DEFAULT_TRANSFER_TIMEOUT_MS
        : DEFAULT_REQUEST_TIMEOUT_MS
    let attempt = 0
    for (;;) {
      attempt += 1
      const hasMoreAttempts = attempt <= MAX_RETRY_ATTEMPTS
      const rawTimeout = options.timeoutMs === undefined ? defaultTimeout : options.timeoutMs
      const effectiveTimeoutMs = rawTimeout > 0 ? adaptiveTimeoutMs(rawTimeout) : 0
      const startedAt = nowMs()

      let attemptController: AbortController | null = null
      let timedOut = false
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined
      let detachCallerAbort: (() => void) | undefined

      if (effectiveTimeoutMs > 0) {
        attemptController = new AbortController()
        if (options.signal) {
          if (options.signal.aborted) {
            attemptController.abort(options.signal.reason)
          } else {
            const onCallerAbort = () => attemptController?.abort(options.signal?.reason)
            options.signal.addEventListener('abort', onCallerAbort, { once: true })
            detachCallerAbort = () => options.signal?.removeEventListener('abort', onCallerAbort)
          }
        }
        timeoutTimer = setTimeout(() => {
          timedOut = true
          attemptController?.abort(new DOMException('Request timeout', 'TimeoutError'))
        }, effectiveTimeoutMs)
      }

      const clearAttemptTimer = () => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer)
          timeoutTimer = undefined
        }
        detachCallerAbort?.()
        detachCallerAbort = undefined
      }

      try {
        const response = await this.fetcher(url, {
          method,
          headers,
          body: requestBody,
          signal: attemptController ? attemptController.signal : options.signal,
        })
        clearAttemptTimer()
        const durationMs = nowMs() - startedAt
        if (response.ok || (allowNotModified && response.status === 304)) {
          networkQualityStore.recordSample({ ok: true, durationMs })
          return response
        }

        if (RETRYABLE_STATUSES.has(response.status)) {
          networkQualityStore.recordSample({ ok: false, durationMs, networkError: true })
        }

        if (retryable && hasMoreAttempts && RETRYABLE_STATUSES.has(response.status)) {
          const backoff = computeJitteredBackoffMs(BASE_RETRY_DELAY_MS, attempt - 1, 8_000)
          await delayWithAbort(backoff, options.signal)
          continue
        }

        const responseBody = await readResponseBody(response)
        const known = appError(responseBody)
        const issues = validationIssues(responseBody)
        if (response.status === 401 && options.auth !== false && !isNativeDesktopHost()) {
          // R-017: drop the failed account's private selection history (partitioned
          // by user+workspace) while the auth store still resolves the partition.
          clearSelectionExplanations()
          clearQuestionChoiceState()
          await clearAuthenticatedClientState()
          authStore.clear()
          if (
            typeof window !== 'undefined' &&
            !window.location.pathname.startsWith('/auth/login')
          ) {
            window.location.replace('/auth/login?reason=session_expired')
          }
        }
        throw new ApiError({
          status: response.status,
          code: known?.code ?? (issues ? 'validation_error' : 'http_error'),
          message:
            known?.message ??
            issues?.[0]?.msg ??
            (response.status === 403 && responseBody === 'LearnGraph Desktop'
              ? '桌面本地会话校验未通过，请刷新或重启桌面端后重试。'
              : typeof responseBody === 'string'
                ? responseBody
                : response.statusText || `HTTP ${response.status}`),
          details: known?.details ?? issues,
          method,
          url,
          responseBody,
        })
      } catch (error) {
        clearAttemptTimer()
        const durationMs = nowMs() - startedAt
        if (error instanceof ApiError) throw error
        if (!timedOut && isAbort(error, options.signal)) throw error
        networkQualityStore.recordSample({
          ok: false,
          durationMs,
          networkError: !timedOut,
          timedOut,
        })
        if (retryable && hasMoreAttempts) {
          const backoff = computeJitteredBackoffMs(BASE_RETRY_DELAY_MS, attempt - 1, 8_000)
          await delayWithAbort(backoff, options.signal)
          continue
        }
        throw new ApiError({
          status: 0,
          code: timedOut ? 'request_timeout' : 'network_error',
          message: timedOut
            ? `请求超时（>${Math.round(effectiveTimeoutMs / 1000)}s），请检查网络连接`
            : error instanceof Error
              ? error.message
              : 'Network request failed',
          details: timedOut ? { timeout_ms: effectiveTimeoutMs } : null,
          method,
          url,
          cause: error,
        })
      }
    }
  }

  private async request<TResponse>(
    method: string,
    path: string,
    options: ApiRequestOptions,
    body?: RequestBody,
  ): Promise<TResponse> {
    const response = await this.fetchResponse(method, path, options, body)
    return (await readResponseBody(response)) as TResponse
  }

  get<TResponse>(path: string, options: ApiRequestOptions = {}): Promise<TResponse> {
    return this.request<TResponse>('GET', path, options)
  }

  /** A 304 is useful only with the caller's same-scope cached body. */
  async getConditional<TResponse>(path: string, etag?: string | null, options: ApiRequestOptions = {}): Promise<{ notModified: boolean; etag: string | null; data?: TResponse; bodyChars?: number }> {
    const headers = new Headers(options.headers)
    if (etag) headers.set('If-None-Match', etag)
    const response = await this.fetchResponse('GET', path, { ...options, headers }, undefined, true)
    const validator = response.headers.get('ETag')
    if (response.status === 304) return { notModified: true, etag: validator }
    const text = await response.text()
    return { notModified: false, etag: validator, data: parseResponseText(text) as TResponse, bodyChars: text.length }
  }

  async getBlob(path: string, options: ApiRequestOptions = {}, maxBytes?: number): Promise<Blob> {
    const response = await this.fetchResponse('GET', path, {
      timeoutMs: options.timeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS,
      ...options,
    })
    if (maxBytes === undefined) return response.blob()
    if (Number(response.headers.get('Content-Length')) > maxBytes) {
      await response.body?.cancel()
      throw new Error('文件超过直接预览限制，请刷新后使用分段阅读。')
    }
    const reader = response.body?.getReader()
    if (!reader) throw new Error('浏览器不支持流式文件读取')
    const chunks: Uint8Array<ArrayBuffer>[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        if (size > maxBytes) throw new Error('文件超过直接预览限制，请刷新后使用分段阅读。')
        chunks.push(value as Uint8Array<ArrayBuffer>)
      }
      return new Blob(chunks, { type: response.headers.get('Content-Type') ?? '' })
    } finally {
      await reader.cancel()
      reader.releaseLock()
    }
  }

  async postBlob<TBody>(path: string, body: TBody, options: ApiRequestOptions = {}): Promise<Blob> {
    const response = await this.fetchResponse(
      'POST',
      path,
      { timeoutMs: options.timeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS, ...options },
      { value: body, kind: 'json' },
    )
    return response.blob()
  }

  /** Authenticated downloads whose caller consumes the response as a stream. */
  async postDownload<TBody>(path: string, body: TBody, options: ApiRequestOptions = {}): Promise<Response> {
    return this.fetchResponse('POST', path, options, { value: body, kind: 'json' })
  }

  /** Read a bounded range, refusing servers that silently return the entire file. */
  async getByteRange(path: string, start: number, end: number, options: ApiRequestOptions = {}, maxBytes?: number) {
    const headers = new Headers(options.headers)
    headers.set('Range', `bytes=${start}-${end - 1}`)
    const response = await this.fetchResponse('GET', path, {
      ...options,
      headers,
    })
    return readByteRange(response, start, end, maxBytes)
  }

  /**
   * Download a byte range. Returns the blob for the requested range.
   * Pass null end to read from start to EOF.
   */
  async getBlobRange(
    path: string,
    start: number,
    end: number | null,
    options: ApiRequestOptions = {},
  ): Promise<Blob> {
    const response = await this.fetchResponse('GET', path, {
      ...options,
      headers: {
        ...options.headers,
        Range: `bytes=${start}-${end !== null ? end : ''}`,
      },
    })
    return response.blob()
  }

  post<TResponse, TBody = unknown>(
    path: string,
    body?: TBody,
    options: ApiRequestOptions = {},
  ): Promise<TResponse> {
    return this.request<TResponse>('POST', path, options, { value: body, kind: 'json' })
  }

  put<TResponse, TBody = unknown>(
    path: string,
    body?: TBody,
    options: ApiRequestOptions = {},
  ): Promise<TResponse> {
    return this.request<TResponse>('PUT', path, options, { value: body, kind: 'json' })
  }

  patch<TResponse, TBody = unknown>(
    path: string,
    body?: TBody,
    options: ApiRequestOptions = {},
  ): Promise<TResponse> {
    return this.request<TResponse>('PATCH', path, options, { value: body, kind: 'json' })
  }

  delete<TResponse>(path: string, options: ApiRequestOptions = {}): Promise<TResponse> {
    return this.request<TResponse>('DELETE', path, options)
  }

  upload<TResponse>(path: string, formData: FormData, options: ApiRequestOptions = {}): Promise<TResponse> {
    return this.request<TResponse>('POST', path, options, { value: formData, kind: 'raw' })
  }

  putRaw<TResponse>(path: string, body: BodyInit, options: ApiRequestOptions = {}): Promise<TResponse> {
    return this.request<TResponse>('PUT', path, options, { value: body, kind: 'raw' })
  }

  async *postSse<TData = unknown, TBody = unknown>(
    path: string,
    body: TBody,
    options: ApiStreamOptions = {},
  ): AsyncGenerator<SseEvent<TData>> {
    const headers = new Headers(options.headers)
    if (!headers.has('Accept')) headers.set('Accept', 'text/event-stream')
    const response = await this.fetchResponse('POST', path, { ...options, headers }, { value: body, kind: 'json' })
    yield* parseSseResponse<TData>(response, options)
  }
}

export const apiClient = new ApiClient()
