import { getLocale as uiLocale } from '@/lib/i18n'
import { tx as translateUi } from '@/lib/i18n'
import type { MemoryEntry, MemoryProfileDimension } from '@/types/memory'

/**
 * 人类可读的展示层映射：把记忆系统内部的工程词汇（memory_type / dimension key /
 * lifecycle 状态）转换成学习者能直接读懂的语言。
 *
 * 这里只做「翻译」，不产生任何新事实：每个标签都能回指后端已经返回的真实字段。
 */

/** backend/app/domain/memory_types.py · MEMORY_TYPE_REGISTRY 的用户语言映射。 */
const MEMORY_TYPE_LABELS: Record<string, string> = {
  learning_preference: '学习偏好',
  teacher_focus: '学习目标',
  goal_constraint: '学习目标',
  get misconception() { return translateUi("常见误区", "Common misconceptions") },
  strategy_effectiveness: '有效学习策略',
  decision: '重要决定',
  ai_observation: '当前状态',
  event_summary: '学习记录',
  semantic_memory: '稳定偏好',
}

export function memoryCategoryLabel(item: {
  record_kind?: string | null
  atom_kind?: string | null
}): string {
  const kind = (item.record_kind || item.atom_kind || '').trim()
  return MEMORY_TYPE_LABELS[kind] ?? '其他记忆'
}

/** 全部记忆页的分类筛选项：只保留真实出现过的分类，按固定语义顺序排列。 */
const CATEGORY_ORDER = [
  '学习偏好',
  '学习目标',
  '当前状态',
  '常见误区',
  '有效学习策略',
  '重要决定',
  '学习记录',
  '稳定偏好',
  '其他记忆',
]

export function memoryCategoryOptions(items: MemoryEntry[]): string[] {
  const present = new Set(items.map((item) => memoryCategoryLabel(item)))
  return CATEGORY_ORDER.filter((label) => present.has(label))
}

export function memoryOccurrenceHint(item: Pick<MemoryEntry, 'temporal_semantics' | 'event_at' | 'timezone_name'>): string | null {
  const temporal = item.temporal_semantics
  const raw = temporal?.original_expression
  const normalized = temporal?.normalized_display
  if (raw && normalized) return `${raw} · ${normalized}`
  if (raw) return raw
  if (!item.event_at) return null
  const date = new Date(/[zZ]|[+-]\d\d:\d\d$/.test(item.event_at) ? item.event_at : `${item.event_at}Z`)
  if (Number.isNaN(date.getTime())) return null
  try {
    return date.toLocaleString(uiLocale(), { hour12: false, timeZone: item.timezone_name || 'Asia/Shanghai' })
  } catch {
    return date.toLocaleString(uiLocale(), { hour12: false, timeZone: 'Asia/Shanghai' })
  }
}

export function formatMemoryTime(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString(uiLocale(), { hour12: false })
}

/** “今天更新 / 3 天前更新 / 2026年9月12日 更新”这类低干扰时间提示。 */
export function memoryUpdatedHint(value: string | null | undefined): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const elapsedMinutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60_000))
  if (elapsedMinutes < 5) return '刚刚更新'
  if (elapsedMinutes < 60) return `${elapsedMinutes} 分钟前更新`
  const hours = Math.floor(elapsedMinutes / 60)
  if (hours < 24) return `${hours} 小时前更新`
  const days = Math.floor(hours / 24)
  if (days === 1) return '昨天更新'
  if (days < 14) return `${days} 天前更新`
  return translateUi("{v0} 更新", "Updated {v0}", { v0: String(date.toLocaleDateString(uiLocale())) })
}

/** “刚刚 / 2 小时前 / 昨天 / 3 天前 / 2026年9月12日”：用于来源与时间说明。 */
export function memoryRelativeTime(value: string | null | undefined): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const minutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60_000))
  if (minutes < 1) return translateUi("刚刚", "Just now")
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days === 1) return translateUi("昨天", "Yesterday")
  if (days < 14) return `${days} 天前`
  return date.toLocaleDateString(uiLocale())
}

/**
 * 报告「上次刷新失败」的人话版本。
 *
 * 后端在重写失败时把原因写进 profile.stale_reason（`refresh_failed|原因|时间`），
 * 这里只做翻译，不改变任何判定；不是失败态时返回 null，页面照旧显示原横幅。
 */
export function memoryRefreshFailure(
  reason: string | null | undefined,
): { message: string; at: string | null } | null {
  const value = (reason ?? '').trim()
  if (!value.startsWith('refresh_failed|')) return null
  const [, detail = '', at = ''] = value.split('|')
  const text = detail.toLowerCase()
  let message = '模型这次没能完成整理'
  if (/timed out|timeout/.test(text)) message = '模型响应超时'
  else if (/unavailable/.test(text)) message = '记忆模型当前不可用'
  else if (/unconfigured/.test(text)) message = '还没有配置记忆模型'
  else if (/entailment|unsupported claims/.test(text)) message = '生成的段落没有通过事实校验'
  else if (/invalid/.test(text)) message = '模型返回的内容不符合格式要求'
  return { message, at: at ? memoryRelativeTime(at) : null }
}

export type MemoryReportSection = {
  id: string
  title: string
  dimensions: MemoryProfileDimension[]
}

/**
 * 保留摘要模型根据记忆内容归纳出的标题和顺序，不在展示层套用栏目模板。
 */
export function buildMemoryReportSections(
  dimensions: MemoryProfileDimension[],
): MemoryReportSection[] {
  return dimensions
    .filter((dimension) => dimension.paragraphs.some((paragraph) => paragraph.text.trim()))
    .map((dimension, index) => ({
      id: `${dimension.key || 'section'}-${index}`,
      title: dimension.title || dimension.key,
      dimensions: [dimension],
    }))
}
