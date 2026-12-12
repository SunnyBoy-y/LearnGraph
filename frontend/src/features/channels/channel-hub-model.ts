import { getLocale as uiLocale } from '@/lib/i18n'
import { tx as translateUi } from '@/lib/i18n'
import type { ChannelConversationSummary, ChannelMessageItem, ChannelMessagePartItem } from '@/api/channels'

export type ResourceState = 'generated' | 'stored' | 'unavailable'
export type PreviewState = 'loading' | 'previewable' | 'unsupported' | 'failed'
export type ConversionState = 'none' | 'pending' | 'converting' | 'converted' | 'failed'
export type SyncState = 'pending' | 'synced' | 'error'

export interface PartStateSummary {
  resource: ResourceState
  preview: PreviewState
  conversion: ConversionState
  delivery: string
  sync: SyncState
}

export interface MessageSourceDisplay {
  kind: 'channel_chat' | 'agent_session' | 'scheduled_task' | 'direct_send' | 'system'
  label: string
  showHeader: boolean
  isDirectSend: boolean
  href: string | null
  archived: boolean
}

export interface GroupedChannelMessage {
  message: ChannelMessageItem
  showTimeDivider: boolean
  timeDividerLabel: string
  isGroupStart: boolean
  isGroupEnd: boolean
  source: MessageSourceDisplay
}

const RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
])

const RASTER_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])

const GROUP_WINDOW_MS = 5 * 60 * 1000

export function parseIsoDate(iso: string | null): Date | null {
  if (!iso) return null
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date
}

function isSameCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

function isYesterday(date: Date, now: Date): boolean {
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  return isSameCalendarDay(date, yesterday)
}

export function formatExactTime(iso: string | null): string {
  const date = parseIsoDate(iso)
  if (!date) return ''
  return date.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

export function formatCompactListTime(iso: string | null, now = new Date()): string {
  const date = parseIsoDate(iso)
  if (!date) return ''
  if (isSameCalendarDay(date, now)) {
    return formatExactTime(iso)
  }
  if (isYesterday(date, now)) {
    return translateUi("昨天", "Yesterday")
  }
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString(uiLocale(), { month: 'numeric', day: 'numeric' })
  }
  return date.toLocaleDateString(uiLocale(), { year: 'numeric', month: 'numeric', day: 'numeric' })
}

export function formatTimeDivider(iso: string | null, now = new Date()): string {
  const date = parseIsoDate(iso)
  if (!date) return ''
  const hm = formatExactTime(iso)
  if (isSameCalendarDay(date, now)) {
    return `今天 ${hm}`
  }
  if (isYesterday(date, now)) {
    return `昨天 ${hm}`
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${hm}`
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${hm}`
}

export function buildSourceMessageHref(
  workspaceId: string,
  sessionId: string | null,
  messageId: string | null,
): string | null {
  if (!workspaceId || !sessionId) return null
  const base = `/w/${encodeURIComponent(workspaceId)}/chat/${encodeURIComponent(sessionId)}`
  if (!messageId) return base
  return `${base}?message=${encodeURIComponent(messageId)}`
}

export function resolveMessageSource(
  msg: ChannelMessageItem,
  workspaceId: string,
  defaultSessionId: string | null,
): MessageSourceDisplay {
  const rawKind = msg.source_kind || 'channel_chat'
  const isCrossSession =
    rawKind === 'agent_session' ||
    (rawKind === 'channel_chat' &&
      Boolean(msg.source_session_id) &&
      Boolean(defaultSessionId) &&
      msg.source_session_id !== defaultSessionId)

  const href =
    msg.source_session_id && msg.source_session_exists
      ? buildSourceMessageHref(workspaceId, msg.source_session_id, msg.source_message_id)
      : null
  const archived = Boolean(msg.source_session_id && !msg.source_session_exists)

  if (rawKind === 'scheduled_task') {
    const title = msg.source_title?.trim() || translateUi("定时任务", "Scheduled tasks")
    return {
      kind: 'scheduled_task',
      label: title.startsWith('定时任务') ? title : `定时任务 · ${title}`,
      showHeader: msg.direction === 'outbound',
      isDirectSend: false,
      href,
      archived,
    }
  }

  if (rawKind === 'direct_send') {
    return {
      kind: 'direct_send',
      label: '直接发送',
      showHeader: false,
      isDirectSend: msg.direction === 'outbound',
      href: null,
      archived: false,
    }
  }

  if (isCrossSession) {
    const title = msg.source_title?.trim() || translateUi("来源会话", "Source conversation")
    return {
      kind: 'agent_session',
      label: `来自会话 · ${title}`,
      showHeader: msg.direction === 'outbound',
      isDirectSend: false,
      href,
      archived,
    }
  }

  if (rawKind === 'system') {
    return {
      kind: 'system',
      label: msg.source_title?.trim() || '系统通知',
      showHeader: msg.direction === 'outbound',
      isDirectSend: false,
      href,
      archived,
    }
  }

  return {
    kind: 'channel_chat',
    label: msg.source_title?.trim() || '渠道内 AI 回复',
    showHeader: false,
    isDirectSend: false,
    href,
    archived,
  }
}

export function groupChannelMessages(
  messages: ChannelMessageItem[],
  workspaceId: string,
  defaultSessionId: string | null,
  now = new Date(),
): GroupedChannelMessage[] {
  const result: GroupedChannelMessage[] = []

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]
    const prev = i > 0 ? messages[i - 1] : null
    const curDate = parseIsoDate(msg.created_at)
    const prevDate = prev ? parseIsoDate(prev.created_at) : null

    const timeGapExceeded =
      !prev ||
      !curDate ||
      !prevDate ||
      !isSameCalendarDay(curDate, prevDate) ||
      Math.abs(curDate.getTime() - prevDate.getTime()) > GROUP_WINDOW_MS

    const source = resolveMessageSource(msg, workspaceId, defaultSessionId)
    const prevSource = i > 0 ? result[i - 1].source : null

    const sameSenderAndSource =
      Boolean(prev) &&
      prev!.direction === msg.direction &&
      prev!.sender_role === msg.sender_role &&
      prevSource?.kind === source.kind &&
      prev!.source_session_id === msg.source_session_id &&
      !source.showHeader

    const isGroupStart = timeGapExceeded || !sameSenderAndSource

    result.push({
      message: msg,
      showTimeDivider: timeGapExceeded && Boolean(curDate),
      timeDividerLabel: curDate ? formatTimeDivider(msg.created_at, now) : '',
      isGroupStart,
      isGroupEnd: true,
      source,
    })

    if (i > 0 && !isGroupStart) {
      result[i - 1].isGroupEnd = false
    }
  }

  return result
}

export function isSvgPart(part: ChannelMessagePartItem): boolean {
  const mime = (part.mime_type || '').split(';')[0].trim().toLowerCase()
  const name = (part.filename || '').trim().toLowerCase()
  return mime === 'image/svg+xml' || name.endsWith('.svg')
}

export function isRasterImagePart(part: ChannelMessagePartItem): boolean {
  if (isSvgPart(part)) return false
  const mime = (part.mime_type || '').split(';')[0].trim().toLowerCase()
  if (RASTER_IMAGE_MIMES.has(mime)) return true
  const name = (part.filename || '').trim().toLowerCase()
  const dot = name.lastIndexOf('.')
  if (dot >= 0 && RASTER_IMAGE_EXTS.has(name.slice(dot))) return true
  return part.part_type === 'image' && !mime
}

export function getPartExtensionTag(part: ChannelMessagePartItem): string {
  const name = (part.filename || '').trim()
  const dot = name.lastIndexOf('.')
  if (dot >= 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1).toUpperCase()
    if (ext.length <= 5) return ext
  }
  if (isSvgPart(part)) return 'SVG'
  if (part.part_type === 'image') return 'IMG'
  if (part.part_type === 'audio') return 'AUDIO'
  if (part.part_type === 'video') return 'VIDEO'
  if (part.part_type === 'card') return 'CARD'
  return 'FILE'
}

export function getPartSubtitle(part: ChannelMessagePartItem): string {
  const name = (part.filename || '').trim().toLowerCase()
  const mime = (part.mime_type || '').split(';')[0].trim().toLowerCase()
  if (isSvgPart(part)) return 'SVG 矢量图'
  if (name.endsWith('.md') || mime === 'text/markdown') return 'Markdown 文档'
  if (name.endsWith('.pdf') || mime === 'application/pdf') return 'PDF 文档'
  if (name.endsWith('.html') || name.endsWith('.htm') || mime === 'text/html') return 'HTML 交互文档'
  if (isRasterImagePart(part)) return translateUi("图片", "Images")
  if (part.part_type === 'audio') return '语音消息'
  if (part.part_type === 'video') return '视频文件'
  if (part.part_type === 'card') return '富文本卡片'
  return '文件附件'
}

export function derivePartStates(
  part: ChannelMessagePartItem,
  preview: PreviewState,
  conversation: ChannelConversationSummary | null,
): PartStateSummary {
  const payload = part.payload ?? {}
  const resource: ResourceState = part.file_id
    ? preview === 'failed'
      ? 'unavailable'
      : 'stored'
    : payload.resource_status === 'generated'
      ? 'generated'
      : 'unavailable'

  const rawConv = typeof payload.conversion_status === 'string' ? payload.conversion_status : 'none'
  const conversion: ConversionState =
    rawConv === 'pending' || rawConv === 'converting' || rawConv === 'converted' || rawConv === 'failed'
      ? rawConv
      : 'none'

  const sync: SyncState = !conversation
    ? 'synced'
    : conversation.connection_status === 'error' || conversation.session_expired
      ? 'error'
      : conversation.active_reply_in_progress
        ? 'pending'
        : 'synced'

  return {
    resource,
    preview,
    conversion,
    delivery: part.delivery_status || 'accepted',
    sync,
  }
}

export function isAbnormalDeliveryStatus(status: string): boolean {
  return status === 'failed' || status === 'partial_failed' || status === 'pending' || status === 'sending'
}

export interface ReplyPreviewData {
  sender: string | null
  text: string
}

export function extractReplyPreview(msg: ChannelMessageItem): ReplyPreviewData | null {
  const raw = msg.reply_to_preview
  if (!raw || typeof raw !== 'object') return null
  const textCandidate =
    (typeof raw.text === 'string' && raw.text.trim()) ||
    (typeof raw.content === 'string' && raw.content.trim()) ||
    (typeof raw.preview === 'string' && raw.preview.trim()) ||
    (typeof raw.filename === 'string' && `[附件] ${raw.filename.trim()}`) ||
    ''
  if (!textCandidate) return null
  const senderCandidate =
    (typeof raw.sender_name === 'string' && raw.sender_name.trim()) ||
    (typeof raw.sender === 'string' && raw.sender.trim()) ||
    null
  return { sender: senderCandidate, text: textCandidate }
}

export interface TextSegment {
  type: 'text' | 'mention'
  value: string
}

export function splitMentions(text: string): TextSegment[] {
  if (!text) return []
  const regex = /(@[^\s@，。！？、；：,.!?;:]+)/g
  const segments: TextSegment[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, match.index) })
    }
    segments.push({ type: 'mention', value: match[0] })
    lastIndex = regex.lastIndex
  }
  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) })
  }
  return segments
}
