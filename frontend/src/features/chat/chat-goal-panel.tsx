import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, CircleAlert, CirclePause, CirclePlay, Goal as GoalIcon, Maximize2, Trash2 } from 'lucide-react'
import { controlChatGoal, readChatGoal, type ChatGoal, type ChatGoalAction } from '@/api/chat-goals'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { toast } from '@/lib/notifications'
import { adaptivePollInterval } from '@/lib/network-quality'
import { workspaceQueryKey } from '@/lib/query-keys'
import './chat-goal-panel.css'

const labels: Record<ChatGoal['status'], string> = {
  get queued() { return translateUi("排队中的目标", "Queued goal") }, get running() { return translateUi("进行中的目标", "Active goal") }, get pausing() { return translateUi("正在暂停目标", "Pausing goal") }, get clearing() { return translateUi("正在清除目标", "Clearing goal") },
  get paused() { return translateUi("已暂停的目标", "Paused goal") }, get completed() { return translateUi("已完成的目标", "Completed goal") }, get blocked() { return translateUi("等待补充的目标", "Goal awaiting input") }, get failed() { return translateUi("已中断的目标", "Interrupted goal") }, get budget_exhausted() { return translateUi("已暂停的目标", "Paused goal") },
}

export function chatGoalIsActive(goal?: ChatGoal | null) {
  return goal != null && (goal.status === 'queued' || goal.status === 'running'
    || goal.status === 'pausing' || goal.status === 'clearing')
}

function timestamp(value: string) {
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}Z`)
}

export function chatGoalElapsed(goal: ChatGoal, now: number): string | null {
  if (!goal.created_at) return null
  const start = timestamp(goal.created_at)
  const end = chatGoalIsActive(goal) ? now : timestamp(goal.updated_at)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  const seconds = Math.max(0, Math.floor((end - start) / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`
}

export const chatGoalKey = (workspaceId: string, sessionId: string) => workspaceQueryKey(workspaceId, 'chat-goal', sessionId)

export function useChatGoal(workspaceId: string, sessionId: string) {
  return useQuery({
    queryKey: chatGoalKey(workspaceId, sessionId),
    queryFn: ({ signal }) => readChatGoal(sessionId, signal),
    enabled: sessionId !== 'new',
    refetchInterval: (query) => adaptivePollInterval(chatGoalIsActive(query.state.data) ? 2000 : false),
  })
}

export function ChatGoalPanel({ workspaceId, sessionId, goal, readOnly }: {
  workspaceId: string; sessionId: string; goal: ChatGoal; readOnly: boolean;
}) {
  useUiLocale();
  const [expanded, setExpanded] = useState(false)
  const [now, setNow] = useState(Date.now)
  const active = chatGoalIsActive(goal)
  useEffect(() => {
    if (!active || !goal.created_at) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active, goal.id, goal.created_at])
  const queryClient = useQueryClient()
  const control = useMutation({
    mutationFn: (action: ChatGoalAction) => controlChatGoal(sessionId, goal.id, action),
    onSuccess: (value) => {
      queryClient.setQueryData(chatGoalKey(workspaceId, sessionId), value)
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, 'messages', sessionId) })
    },
    onError: (error) => {
      toast.error(error.message)
      void queryClient.invalidateQueries({ queryKey: chatGoalKey(workspaceId, sessionId) })
    },
  })
  const canPause = goal.status === 'running' || goal.status === 'queued'
  const canResume = ['paused', 'blocked', 'failed', 'budget_exhausted'].includes(goal.status)
  const needsAttention = goal.status === 'blocked' || goal.status === 'failed'
  const StatusIcon = goal.status === 'completed' ? Check : needsAttention ? CircleAlert : GoalIcon
  const elapsed = chatGoalElapsed(goal, now)
  return (
    <Dialog open={expanded} onOpenChange={setExpanded}>
      <section aria-label={translateUi("长程任务", "Long-running task")} className="chat-goal-panel" data-status={goal.status}>
        <div className="chat-goal-panel__bar">
          <StatusIcon aria-hidden="true" className="chat-goal-panel__icon" />
          <div className="chat-goal-panel__summary">
            <span role="status" className="chat-goal-panel__status">{labels[goal.status]}</span>
            <span className="chat-goal-panel__objective" title={goal.objective}>{goal.objective}</span>
            {elapsed !== null ? <span className="chat-goal-panel__elapsed" title={translateUi("自目标创建起的经过时间", "Time elapsed since the goal was created")}>
              <span aria-hidden="true">·</span> <time>{elapsed}</time>
            </span> : null}
          </div>
          <div className="chat-goal-panel__actions">
            {!readOnly && goal.status !== 'clearing' ? <>
              <Button type="button" size="icon-sm" variant="ghost" className="chat-goal-panel__action"
                aria-label={translateUi("清除长程任务", "Clear long-running task")} title={translateUi("清除任务，保留聊天记录", "Clear task and keep chat history")} disabled={control.isPending}
                onClick={() => control.mutate('clear')}><Trash2 aria-hidden="true" /></Button>
              {canPause ? <Button type="button" size="icon-sm" variant="ghost" className="chat-goal-panel__action"
                aria-label={translateUi("暂停长程任务", "Pause long-running task")} title={translateUi("本轮结束后暂停", "Pause after this turn")} disabled={control.isPending}
                onClick={() => control.mutate('pause')}><CirclePause aria-hidden="true" /></Button> : null}
              {canResume ? <Button type="button" size="icon-sm" variant="ghost" className="chat-goal-panel__action"
                aria-label={translateUi("继续长程任务", "Resume long-running task")} title={translateUi("继续长程任务", "Resume long-running task")} disabled={control.isPending}
                onClick={() => control.mutate('resume')}><CirclePlay aria-hidden="true" /></Button> : null}
            </> : null}
            <DialogTrigger asChild><Button type="button" size="icon-sm" variant="ghost" className="chat-goal-panel__action"
              aria-label={translateUi("展开长程任务详情", "Expand task details")} title={translateUi("展开长程任务详情", "Expand task details")}><Maximize2 aria-hidden="true" /></Button></DialogTrigger>
          </div>
        </div>
      </section>
      <DialogContent className="max-h-[min(80dvh,640px)] overflow-y-auto">
        <DialogHeader><DialogTitle>{translateUi("任务目标", "Task objective")}</DialogTitle>
          <DialogDescription className="whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">{goal.objective}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>{labels[goal.status]}</span><span>{translateUi("已推进", "Progressed ")} {goal.rounds_used} {translateUi("轮", " turns")}</span>
          {elapsed !== null ? <time>{elapsed}</time> : null}
        </div>
        {goal.summary ? <div><h3 className="text-xs text-muted-foreground">{translateUi("最近进展", "Latest progress")}</h3>
          <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed [overflow-wrap:anywhere]">{goal.summary}</p>
        </div> : null}
      </DialogContent>
    </Dialog>
  )
}
