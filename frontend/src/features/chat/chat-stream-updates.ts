import { mergeRetryEventIntoTrace } from "@/features/chat/retry-attempts";
import { extractStructuredErrorFromEvent } from "@/features/chat/turn-error";
import { markStreamTextUpdate } from "@/lib/stream-text-epoch";
import { finalAnswerUpdate } from "@/features/chat/chat-message-parts";
import type { Message, MessagePart, SessionMessageStreamData } from "@/types/sessions";

type PartBatch = { owned?: MessagePart[]; indices?: Map<string, number> };

function appendPart(
  parts: MessagePart[],
  incoming: MessagePart,
  replaceData: boolean,
  batch?: PartBatch,
): MessagePart[] {
  // Only mutate our private copy. Images and terminal snapshots can replace
  // the whole array mid-batch, invalidating all previously known positions.
  const visibleParts = incoming.type === "image"
    ? parts.filter((part) => part.data?.optimistic !== true)
    : batch && parts !== batch.owned ? parts.slice() : parts;
  if (batch && visibleParts !== batch.owned) {
    batch.owned = visibleParts;
    batch.indices = new Map();
    visibleParts.forEach((part, i) => {
      if (!batch.indices!.has(part.id)) batch.indices!.set(part.id, i);
    });
  }
  const index = batch?.indices
    ? batch.indices.get(incoming.id) ?? -1
    : visibleParts.findIndex((part) => part.id === incoming.id);
  const previous = visibleParts[index];
  // A retry can replace the entire text, even with an empty string.
  const fullText = typeof incoming.content === "string";
  const next: MessagePart = {
    ...previous,
    ...incoming,
    content: fullText
      ? incoming.content
      : `${previous?.content ?? ""}${incoming.content_delta ?? ""}`,
    sequence: typeof incoming.sequence === "number"
      ? incoming.sequence
      : (previous?.sequence ?? (previous ? index : visibleParts.length)),
  };
  if (previous) {
    next.data = replaceData && incoming.data !== undefined
      ? { ...incoming.data }
      : { ...previous.data, ...incoming.data };
  }
  if (next.type === "text") markStreamTextUpdate(next, previous, fullText);
  if (batch) {
    if (previous) visibleParts[index] = next;
    else {
      batch.indices!.set(next.id, visibleParts.length);
      visibleParts.push(next);
    }
    return visibleParts;
  }
  if (!previous) return [...visibleParts, next];
  const updated = visibleParts.slice();
  updated[index] = next;
  return updated;
}

export function isMessagePart(value: unknown): value is MessagePart {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as MessagePart).id === "string" &&
    typeof (value as MessagePart).type === "string" &&
    typeof (value as MessagePart).status === "string"
  );
}

export function streamData(value: SessionMessageStreamData): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

export function streamEventType(data: Record<string, unknown>): string {
  return typeof data.type === "string"
    ? data.type
    : typeof data.event === "string"
      ? data.event
      : "";
}

export function applyStreamUpdates(
  message: Message,
  updates: Record<string, unknown>[],
): Message {
  const batch: PartBatch | undefined = updates.length >= 8 ? {} : undefined;
  return updates.reduce<Message>((current, data) => {
    const eventType = streamEventType(data);
    const finalAnswer = finalAnswerUpdate(data);
    if (finalAnswer.deferred) return current;
    if (
      eventType === "provider.retry.scheduled" ||
      eventType === "provider.retry.started" ||
      eventType === "provider.retry.exhausted"
    ) {
      return {
        ...current,
        provider_trace: mergeRetryEventIntoTrace(
          current.provider_trace,
          eventType,
          data,
        ),
      };
    }
    if (eventType === "message.completed") {
      const nextTrace = (data.provider_trace ?? {}) as Record<string, unknown>;
      const mergedTrace =
        !nextTrace.retry_attempts && current.provider_trace?.retry_attempts
          ? { ...nextTrace, retry_attempts: current.provider_trace.retry_attempts }
          : nextTrace;
      return {
        ...current,
        status: "completed",
        parts: finalAnswer.parts ?? current.parts,
        provider_trace: mergedTrace,
      };
    }
    if (eventType === "message.failed" || eventType === "message.cancelled") {
      const structuredError =
        eventType === "message.failed"
          ? extractStructuredErrorFromEvent(data)
          : null;
      return {
        ...current,
        status: eventType === "message.cancelled" ? "cancelled" : "failed",
        provider_trace: structuredError
          ? {
              ...(current.provider_trace ?? {}),
              last_error: {
                ...(structuredError.kind ? { kind: structuredError.kind } : {}),
                ...(structuredError.code ? { code: structuredError.code } : {}),
                ...(structuredError.message ? { message: structuredError.message } : {}),
                ...(structuredError.statusCode !== null && structuredError.statusCode !== undefined
                  ? { status_code: structuredError.statusCode }
                  : {}),
                ...(structuredError.retryable !== null && structuredError.retryable !== undefined
                  ? { retryable: structuredError.retryable }
                  : {}),
              },
            }
          : current.provider_trace,
        parts: current.parts.map((part) =>
          part.data?.optimistic === true
            ? { ...part, status: "failed" as const }
            : part,
        ),
      };
    }
    if (eventType === "answer.started") {
      // 后端 SSE envelope 把 final_part_id / boundary_sequence /
      // thinking_duration_ms 放在 payload 里（顶层只提升 part/status/
      // provider_trace）。从 payload 读取，并兼容顶层直读的旧事件源。
      const payload =
        typeof data.payload === "object" && data.payload !== null
          ? (data.payload as Record<string, unknown>)
          : {};
      return {
        ...current,
        finalAnswerStarted: {
          finalPartId:
            typeof payload.final_part_id === "string"
              ? payload.final_part_id
              : typeof data.final_part_id === "string"
                ? data.final_part_id
                : undefined,
          boundarySequence:
            typeof payload.boundary_sequence === "number"
              ? payload.boundary_sequence
              : typeof data.boundary_sequence === "number"
                ? data.boundary_sequence
                : undefined,
          thinkingDurationMs:
            typeof payload.thinking_duration_ms === "number"
              ? payload.thinking_duration_ms
              : typeof data.thinking_duration_ms === "number"
                ? data.thinking_duration_ms
                : undefined,
        },
      };
    }
    if (isMessagePart(data.part))
      return {
        ...current,
        parts: appendPart(current.parts, data.part, eventType === "part.replaced", batch),
      };
    return current;
  }, message);
}
