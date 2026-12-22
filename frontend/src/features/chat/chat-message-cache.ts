import { tx as translateUi } from '@/lib/i18n';
import { getMessageSnapshot } from "@/api";
import type { Message } from "@/types/sessions";

export const TERMINAL_MESSAGE_STATUSES = [
  "completed",
  "failed",
  "cancelled",
  // A non-terminal-yet-parked state: the backend process restarted after a
  // checkpoint, the durable partial is preserved, and the task can be resumed
  // (batch 2) or retried. It is treated as terminal for stream polling so a
  // parked `interrupted` message does not trigger phantom 400ms replay, but the
  // UI renders a "已中断（后端重启）" affordance + retry button instead of error.
  "interrupted",
] as const;
export const IN_FLIGHT_MESSAGE_STATUSES = ["pending", "submitted", "streaming"] as const;

export async function confirmedSessionMessages(
  sessionId: string,
  messageId: string,
  statuses: readonly string[],
  minimumVersion = 0,
) {
  // Snapshot one message instead of re-downloading the entire timeline just to
  // confirm a terminal status — the old path re-materialized multi-MB agent
  // histories on every stream completion.
  const snapshot = await getMessageSnapshot(sessionId, messageId);
  if (
    !statuses.includes(snapshot.status) ||
    snapshot.version < minimumVersion
  )
    throw new Error(translateUi("持久消息尚未同步到预期终态。", "The saved message has not reached its expected final state."));
  return snapshot;
}

export function mergeMessageIntoCache(
  current: Message[] | undefined,
  message: Message,
): Message[] {
  if (!current?.length) return [message];
  let found = false;
  const next = current.map((item) => {
    if (item.id !== message.id) return item;
    found = true;
    return message;
  });
  return found ? next : [...next, message];
}

/**
 * Find the most recent persisted user message that is the durable twin of an
 * optimistic user copy. An accepted id is authoritative; before acceptance,
 * only turns after the history boundary captured at send time are eligible.
 */
export function findPersistedUserTwin(
  message: Message,
  persisted: Message[],
): Message | undefined {
  const sameUserScope = (item: Message) =>
    item.workspace_id === message.workspace_id &&
    item.session_id === message.session_id && item.role === 'user';
  const acceptedId = message.provider_trace?.optimistic_persisted_message_id;
  if (typeof acceptedId === 'string') {
    return persisted.find(item => sameUserScope(item) && item.id === acceptedId);
  }
  const afterId = message.provider_trace?.optimistic_after_message_id;
  const boundary = typeof afterId === 'string'
    ? persisted.findIndex(item => sameUserScope(item) && item.id === afterId)
    : -1;
  // A missing boundary (for example a paginated-away turn) cannot establish
  // identity from text alone. Wait for message.accepted instead.
  if (typeof afterId === 'string' && boundary < 0) return undefined;
  for (let index = persisted.length - 1; index > boundary; index -= 1) {
    const item = persisted[index];
    if (
      sameUserScope(item) &&
      item.content === message.content
    ) {
      return item;
    }
  }
  return undefined;
}

// Optimistic rows use voice_turn. Persisted rows use voice.
export function isVoiceTrace(trace: Message["provider_trace"]): boolean {
  return trace?.voice_turn === true || trace?.voice === true;
}

function findVoiceCounterpart(
  message: Message,
  persisted: Message[],
): Message | undefined {
  // A voice turn has no optimistic id mapping: the server persists it under its
  // own message id while the canvas renders a temp-voice row. Identity is the
  // durable turn id / client message id recorded in provider_trace, so the
  // overlay survives a history refetch instead of painting a second bubble.
  const trace = message.provider_trace;
  if (!isVoiceTrace(trace)) return undefined;
  const turnId = typeof trace.turn_id === "string" ? trace.turn_id : undefined;
  const clientMessageId =
    typeof trace.client_message_id === "string" ? trace.client_message_id : undefined;
  if (!turnId && !clientMessageId) return undefined;
  return persisted.find((item) => {
    if (item.session_id !== message.session_id) return false;
    if (item.role !== message.role) return false;
    const itemTrace = item.provider_trace;
    if (!isVoiceTrace(itemTrace)) return false;
    return (
      (turnId !== undefined && itemTrace.voice_turn_id === turnId) ||
      (clientMessageId !== undefined &&
        itemTrace.client_message_id === clientMessageId)
    );
  });
}

export function findOptimisticCounterpart(
  message: Message,
  persisted: Message[],
  tempUserToPersisted: Map<string, string>,
): Message | undefined {
  const voiceCounterpart = findVoiceCounterpart(message, persisted);
  if (voiceCounterpart) return voiceCounterpart;
  if (isVoiceTrace(message.provider_trace)) return undefined;
  if (message.role === "user") {
    return findPersistedUserTwin(message, persisted);
  }
  if (message.role === "assistant") {
    const parentPersistedId = tempUserToPersisted.get(
      message.parent_message_id ?? "",
    );
    if (!parentPersistedId) return undefined;
    return persisted.find(
      (item) =>
        item.workspace_id === message.workspace_id &&
        item.session_id === message.session_id &&
        item.role === "assistant" &&
        item.parent_message_id === parentPersistedId,
    );
  }
  return undefined;
}
