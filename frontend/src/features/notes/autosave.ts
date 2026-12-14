import { useCallback, useEffect, useRef, useState } from 'react'
import { apiClient, ApiError } from '@/api/client'
import { authStore } from '@/api/auth-store'
import { tx } from '@/lib/i18n'
import type { DocumentData } from './editor'

export function useAutosave(initial: DocumentData) {
  const key = `study-draft:${authStore.getSession()?.userId}:${authStore.getWorkspaceId()}:${initial.id}`
  const [draft] = useState<DocumentData>(() => {
    try {
      const previous = JSON.parse(localStorage.getItem(key) || 'null')
      if (!previous || (previous.title === initial.title && JSON.stringify(previous.blocks) === JSON.stringify(initial.blocks))) return initial
      return previous
    } catch { return initial }
  })
  const current = useRef(draft)
  const dirty = useRef(draft !== initial)
  const timer = useRef<number>(undefined)
  const saving = useRef<Promise<boolean> | null>(null)
  const [status, setStatus] = useState<'saving' | 'saved' | 'error' | 'conflict'>('saved')

  const cache = useCallback(() => {
    try {
      if (dirty.current) localStorage.setItem(key, JSON.stringify(current.current))
      else localStorage.removeItem(key)
    } catch { /* Browser storage can be unavailable. The server save still runs. */ }
  }, [key])

  const flush = useCallback((): Promise<boolean> => {
    window.clearTimeout(timer.current)
    if (saving.current) return saving.current
    if (!dirty.current) return Promise.resolve(true)
    async function drain() {
      try {
        setStatus('saving')
        while (dirty.current) {
          const sent = current.current
          const { revision } = await apiClient.put<{ revision: number }>(`/study-notes/${sent.id}`, sent, { noRetry: true })
          dirty.current = current.current !== sent
          current.current = { ...current.current, revision }
          cache()
        }
        setStatus('saved')
        return true
      } catch (error) {
        const conflict = error instanceof ApiError && error.status === 409
        setStatus(conflict ? 'conflict' : 'error')
        return false
      } finally { saving.current = null }
    }
    saving.current = drain()
    return saving.current
  }, [cache])

  function change(patch: Partial<DocumentData>) {
    current.current = { ...current.current, ...patch }
    dirty.current = true
    cache()
    window.clearTimeout(timer.current)
    setStatus('saving')
    timer.current = window.setTimeout(flush, 550)
  }

  useEffect(() => {
    function save() { void flush() }
    if (dirty.current) save()
    window.addEventListener('online', save)
    window.addEventListener('pagehide', save)
    return () => {
      window.removeEventListener('online', save)
      window.removeEventListener('pagehide', save)
      save()
    }
  }, [flush])
  const label = { saving: tx('保存中…', 'Saving…'), saved: tx('已保存', 'Saved'), error: tx('保存失败，重试', 'Retry save'), conflict: tx('版本冲突，另存副本', 'Conflict, save copy') }
  return { current, change, flush, status, label: label[status], discard: () => { dirty.current = false; cache() } }
}
