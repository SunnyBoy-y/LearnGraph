/**
 * 分享直连消费（APK 内）：
 *
 * 系统分享投递到原生收件箱后，本组件在网页版加载完成时一次性拉取并自动消费：
 *  - 文本 / 链接 → 填充到对话框文本
 *  - 文件（任意可上传类型）→ 上传后作为新会话附件挂载
 * 无需再进收件箱手动点击；桌面浏览器无 bridge，安全无副作用。
 */

import { useEffect, useRef } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { toast } from '@/lib/notifications'
import { createUuid } from '@/lib/uuid'

import { uploadFile } from '@/api/files'
import { useAuth } from '@/features/auth/auth-context-value'
import {
  clearInboxItem,
  dataUrlToFile,
  getInboxFileDataUrl,
  getInboxItems,
} from '@/lib/native-bridge'
import type { FileRecord } from '@/types/files'

export const PREFILL_COMPOSER_EVENT = 'learngraph:prefill-composer'
export const PREFILL_COMPOSER_READY_EVENT = 'learngraph:share-composer-ready'
export const PREFILL_COMPOSER_APPLIED_EVENT = 'learngraph:share-composer-applied'
export const SHARE_INBOX_EVENT = 'learngraph:share-inbox'

export interface SharedComposerPayload {
  deliveryId: string
  text: string
  files: FileRecord[]
}

function extFromMime(mime: string): string {
  const map: Record<string, string> = {
    'application/pdf': 'pdf',
    'text/plain': 'txt',
    'application/json': 'json',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
  }
  return map[mime.split(';')[0].toLowerCase()] ?? 'bin'
}

export function PendingShareConsumer() {
  const { workspaceId = '' } = useParams()
  const { workspaceId: activeWorkspaceId } = useAuth()
  const navigate = useNavigate()
  const navigateRef = useRef(navigate)
  navigateRef.current = navigate
  const location = useLocation()
  const wid = workspaceId || activeWorkspaceId
  const pathnameRef = useRef(location.pathname)
  const retryRef = useRef<(() => void) | null>(null)
  const busyRef = useRef(false)
  const requestedRef = useRef(false)
  const pendingRef = useRef<{ payload: SharedComposerPayload; ids: string[]; path: string } | null>(null)

  useEffect(() => {
    pathnameRef.current = location.pathname
    retryRef.current?.()
  }, [location.pathname])

  useEffect(() => {
    if (!wid) return
    let active = true
    const bridgeState = window as Window & { __lgShareConsumerReady?: boolean }
    bridgeState.__lgShareConsumerReady = true
    const path = `/w/${wid}/chat/new`
    const deliver = () => {
      const pending = pendingRef.current
      if (active && pending?.path === path && pathnameRef.current === path) {
        window.dispatchEvent(new CustomEvent(PREFILL_COMPOSER_EVENT, { detail: pending.payload }))
      }
    }
    retryRef.current = deliver
    const consume = async () => {
      requestedRef.current = true
      if (busyRef.current || pendingRef.current) return
      busyRef.current = true
      requestedRef.current = false
      try {
        const items = await getInboxItems()
        const textParts: string[] = []
        const files: FileRecord[] = []
        const ids: string[] = []
        for (const item of items) {
          if (!active) return
          if (item.kind === 'text') {
            if (item.text.trim()) { textParts.push(item.text.trim()); ids.push(item.id) }
            continue
          }
          const name = item.name || `share-${item.id}.${extFromMime(item.mime || '')}`
          try {
            const dataUrl = await getInboxFileDataUrl(item.id)
            if (!dataUrl) throw new Error('Shared file is unavailable')
            const record = await uploadFile(dataUrlToFile(dataUrl, name, item.mime || 'application/octet-stream'))
            if (!active) return
            files.push(record)
            ids.push(item.id)
          } catch {
            if (active) toast.error(`「${name}」上传失败，已保留分享，请联网后重新打开应用重试`)
          }
        }
        if (!active || !ids.length) return
        pendingRef.current = { path, ids, payload: { deliveryId: createUuid(), text: textParts.join('\n'), files } }
        navigateRef.current(path, { replace: true })
        deliver()
      } finally {
        busyRef.current = false
        if (!pendingRef.current && requestedRef.current) window.dispatchEvent(new Event(SHARE_INBOX_EVENT))
      }
    }
    const wake = () => { if (document.visibilityState !== 'hidden') void consume() }
    const applied = (event: Event) => {
      const pending = pendingRef.current
      if (!pending || (event as CustomEvent<string>).detail !== pending.payload.deliveryId) return
      pending.ids.forEach(clearInboxItem)
      pendingRef.current = null
      if (requestedRef.current) void consume()
    }
    window.addEventListener(SHARE_INBOX_EVENT, wake)
    window.addEventListener('focus', wake)
    window.addEventListener('online', wake)
    document.addEventListener('visibilitychange', wake)
    window.addEventListener(PREFILL_COMPOSER_READY_EVENT, deliver)
    window.addEventListener(PREFILL_COMPOSER_APPLIED_EVENT, applied)
    const timer = window.setInterval(deliver, 250)
    void consume()
    return () => {
      active = false
      pendingRef.current = null
      bridgeState.__lgShareConsumerReady = false
      retryRef.current = null
      window.clearInterval(timer)
      window.removeEventListener(SHARE_INBOX_EVENT, wake)
      window.removeEventListener('focus', wake)
      window.removeEventListener('online', wake)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener(PREFILL_COMPOSER_READY_EVENT, deliver)
      window.removeEventListener(PREFILL_COMPOSER_APPLIED_EVENT, applied)
    }
  }, [wid])

  return null
}
