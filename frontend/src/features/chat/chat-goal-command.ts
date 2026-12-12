import { tx as translateUi } from '@/lib/i18n'
import type { ChatGoalAction } from '@/api/chat-goals'

export type GoalCommand =
  | { type: 'status' }
  | { type: 'control'; action: ChatGoalAction }
  | { type: 'start'; objective: string }
  | { type: 'invalid'; reason: string }

export function parseGoalCommand(text: string): GoalCommand | null {
  const match = /^\/goal(?=\s|$)([\s\S]*)$/i.exec(text.trim())
  if (!match) return null
  let objective = match[1].trim()
  if (!objective || /^status$/i.test(objective)) return { type: 'status' }
  const action = objective.toLowerCase()
  if (action === 'pause' || action === 'resume' || action === 'clear') {
    return { type: 'control', action }
  }
  // Ignore the retired budget option in saved commands.
  if (/^--rounds(?=\s|$)/.test(objective)) {
    const legacy = /^--rounds\s+\d+\s+([\s\S]+)$/.exec(objective)
    if (!legacy || !legacy[1].trim()) {
      return { type: 'invalid', reason: translateUi("轮次限制已取消，请使用：/goal 任务目标", "Turn limits were removed. Use: /goal objective") }
    }
    objective = legacy[1].trim()
  }
  if (Array.from(objective).length > 4000) return { type: 'invalid', reason: translateUi("长程任务目标最多 4000 字。", "The task objective cannot exceed 4,000 characters.") }
  return { type: 'start', objective }
}
