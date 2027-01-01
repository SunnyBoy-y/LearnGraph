import { useCallback, useMemo, useRef } from "react";
import { useManagedSessionTasks } from "@/features/voice/managed-session-tasks";
import { conversationTaskRows, mergeConversationTasks } from "@/features/voice/task-rounds";
import { voiceSessionController } from "@/features/voice/voice-session-controller";
import type { VoiceTask } from "@/features/voice/voice-tasks";
import type { Message } from "@/types/sessions";

const NO_LIVE_TASKS: VoiceTask[] = [];

export function useConversationRounds(
  sessionId: string,
  isAgent: boolean,
  messages: Message[],
  voice: Pick<ReturnType<typeof voiceSessionController.getSnapshot>, "sessionId" | "tasks">,
) {
  const { tasks: managed, rendered } = useManagedSessionTasks(sessionId !== "new" && !isAgent ? sessionId : null);
  const live = voice.sessionId === sessionId ? voice.tasks : NO_LIVE_TASKS;
  const roundTasks = useMemo(() => mergeConversationTasks(managed, live), [managed, live]);
  const taskRows = useMemo(() => conversationTaskRows(messages, roundTasks), [messages, roundTasks]);

  // Scene rendering may finish after the live call ended. Route by current ownership.
  const ids = useMemo(() => new Set(live.map(task => task.taskId)), [live]);
  const liveTaskIds = useRef(ids);
  liveTaskIds.current = ids;
  const acknowledgeRoundScene = useCallback((taskId: string, anchors: string[], state: "rendered" | "failed" = "rendered") =>
    liveTaskIds.current.has(taskId)
      ? voiceSessionController.acknowledgeScene(taskId, anchors, state)
      : rendered(taskId, anchors, state), [rendered]);

  const hasLiveTask = (tasks: VoiceTask[]) => tasks.some(task => ids.has(task.taskId));
  return { roundTasks, taskRows, acknowledgeRoundScene, hasLiveTask };
}
