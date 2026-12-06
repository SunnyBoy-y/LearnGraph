import { useCallback, useSyncExternalStore } from 'react'

export type LocalePreference = 'system' | 'zh-CN' | 'en-US'
export type ResolvedLocale = 'zh-CN' | 'en-US'

export const LOCALE_STORAGE_KEY = 'lg-locale'

export type LocaleSnapshot = {
  preference: LocalePreference
  locale: ResolvedLocale
}

const listeners = new Set<() => void>()
let initialized = false
let currentPreference: LocalePreference = 'system'
let currentResolved: ResolvedLocale = 'zh-CN'
let currentSnapshot: LocaleSnapshot = {
  preference: currentPreference,
  locale: currentResolved,
}

export function detectSystemLocale(): ResolvedLocale {
  if (typeof navigator === 'undefined') return 'zh-CN'
  const candidates =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : [navigator.language]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const normalized = candidate.trim().toLowerCase()
    if (!normalized) continue
    if (normalized.startsWith('zh')) return 'zh-CN'
    return 'en-US'
  }
  return 'en-US'
}

export function normalizeLocalePreference(value: unknown): LocalePreference {
  if (typeof value !== 'string') return 'system'
  const normalized = value.trim().toLowerCase().replaceAll('_', '-')
  if (normalized === 'zh' || normalized === 'zh-cn' || normalized.startsWith('zh-')) {
    return 'zh-CN'
  }
  if (normalized === 'en' || normalized === 'en-us' || normalized.startsWith('en-')) {
    return 'en-US'
  }
  return 'system'
}

export function resolveLocale(preference: LocalePreference): ResolvedLocale {
  if (preference === 'system') return detectSystemLocale()
  return preference
}

export function readLocalLocalePreference(): LocalePreference {
  try {
    if (typeof window === 'undefined') return 'system'
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    if (!saved) return 'system'
    return normalizeLocalePreference(saved)
  } catch {
    return 'system'
  }
}

function writeLocalLocalePreference(preference: LocalePreference) {
  try {
    if (typeof window === 'undefined') return
    window.localStorage.setItem(LOCALE_STORAGE_KEY, preference)
  } catch {
    // Ignore storage errors.
  }
}

function syncDocumentLocale(resolved: ResolvedLocale) {
  if (typeof document === 'undefined') return
  document.documentElement.lang = resolved
  const descriptionMeta = document.querySelector('meta[name="description"]')
  if (descriptionMeta) {
    descriptionMeta.setAttribute(
      'content',
      resolved === 'en-US'
        ? 'LearnGraph: goal-driven learning graph workspace with traceable evidence'
        : 'LearnGraph 目标驱动、证据可追溯的学习图谱工作区',
    )
  }
}

function commitSnapshot(preference: LocalePreference, resolved: ResolvedLocale) {
  const changed = currentPreference !== preference || currentResolved !== resolved
  currentPreference = preference
  currentResolved = resolved
  syncDocumentLocale(resolved)
  if (changed) {
    currentSnapshot = { preference, locale: resolved }
    for (const listener of listeners) listener()
  }
}

export function applyLocale(input?: unknown): LocaleSnapshot {
  let nextPreference = readLocalLocalePreference()
  if (typeof input === 'string') {
    nextPreference = normalizeLocalePreference(input)
    writeLocalLocalePreference(nextPreference)
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    const record = input as Record<string, unknown>
    if ('locale' in record && record.locale !== undefined && record.locale !== null) {
      nextPreference = normalizeLocalePreference(record.locale)
      writeLocalLocalePreference(nextPreference)
    }
  }
  const resolved = resolveLocale(nextPreference)
  commitSnapshot(nextPreference, resolved)
  return currentSnapshot
}

export function setLocalePreference(preference: LocalePreference): LocaleSnapshot {
  const normalized = normalizeLocalePreference(preference)
  writeLocalLocalePreference(normalized)
  const resolved = resolveLocale(normalized)
  commitSnapshot(normalized, resolved)
  return currentSnapshot
}

export function initializeLocale(): LocaleSnapshot {
  const snapshot = applyLocale()
  if (!initialized && typeof window !== 'undefined') {
    initialized = true
    window.addEventListener('languagechange', () => {
      if (currentPreference === 'system') commitSnapshot('system', detectSystemLocale())
    })
  }
  return snapshot
}

export function getLocalePreference(): LocalePreference {
  return currentPreference
}

export function getLocale(): ResolvedLocale {
  return currentResolved
}

export function isEnglish(): boolean {
  return currentResolved === 'en-US'
}

function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in vars ? String(vars[key]) : match,
  )
}

export function tx(zh: string, en: string, vars?: Record<string, string | number>): string {
  return interpolate(currentResolved === 'en-US' ? en : zh, vars)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(): LocaleSnapshot {
  return currentSnapshot
}

export function useI18n() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const translate = useCallback(
    (zh: string, en: string, vars?: Record<string, string | number>) =>
      interpolate(snapshot.locale === 'en-US' ? en : zh, vars),
    [snapshot.locale],
  )
  return {
    preference: snapshot.preference,
    locale: snapshot.locale,
    isEn: snapshot.locale === 'en-US',
    setPreference: setLocalePreference,
    tx: translate,
  }
}
