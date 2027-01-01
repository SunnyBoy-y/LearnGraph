import { useEffect, useRef, type RefObject } from "react";
import { notifyStreamCompaction, type ChatStreamScope, type ChatStatus } from "./chat-stream-scope";
import { createStreamEventCursor } from "./stream-event-cursor";
import { tx as translateUi } from '@/lib/i18n';
import { scheduleSessionRefresh } from "@/lib/session-refresh";
import { deltaTextOf, recordStreamDelta, streamStatsKey } from "@/features/chat/stream-stats";
import { createStreamRenderQueue } from "@/features/chat/stream-render-queue";
import { ApiError, getMessageSnapshot, listSessionMessageEvents } from "@/api";
import { markSessionGenerationFinished, markSessionRunning } from "@/lib/session-activity";
import { clearSessionStream, getSessionStream, isSessionStreaming, registerSessionStream } from "@/lib/session-streams";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { Message, MessageSnapshot } from "@/types/sessions";
import { applyStreamUpdates, streamEventType, isMessagePart } from "./chat-stream-updates";
import {
  DEFAULT_STREAM_RECONNECTS,
  STREAM_RECONNECT_DELAYS_MS,
  streamErrorDetail,
  streamEventFailure,
  waitForStreamReconnect,
  type StreamConnectionNotice,
} from "./stream-reconnect";
import { TERMINAL_MESSAGE_STATUSES, IN_FLIGHT_MESSAGE_STATUSES } from "./chat-message-cache";

interface ReplayOptions {
  history: { data?: Message[]; isSuccess: boolean };
  status: ChatStatus;
  setStreamConnectionNotice: (notice: StreamConnectionNotice | null) => void;
  resumeInFlightRef: RefObject<string | null>;
}

/** Only observe a running turn. New requests and retries own separate controllers. */
export function useSessionReplay(
  { sessionId, workspaceId, queryClient, setLocalMessages, setStatus, latestOperationId,
    activeMessageId, activeStreamSessionId, viewingSessionIdRef, abortRef }: ChatStreamScope,
  { history, status, setStreamConnectionNotice, resumeInFlightRef }: ReplayOptions,
) {
  const resumeRetryCountsRef = useRef(new Map<string, number>());
  useEffect(() => {
    if (
      sessionId === "new" ||
      !history.isSuccess ||
      status === "streaming" ||
      status === "submitted"
    ) {
      return;
    }
    // A concurrent send for this session is still live — reattach UI controls.
    if (isSessionStreaming(sessionId)) {
      const handle = getSessionStream(sessionId);
      if (handle) {
        abortRef.current = handle.controller;
        activeStreamSessionId.current = sessionId;
        activeMessageId.current = handle.messageId;
      }
      setStatus("streaming");
      return;
    }
    const inFlight = [...(history.data ?? [])]
      .reverse()
      .find(
        (message) =>
          message.role === "assistant" &&
          message.provider_trace?.transport !== "acp" &&
          IN_FLIGHT_MESSAGE_STATUSES.includes(
            message.status as (typeof IN_FLIGHT_MESSAGE_STATUSES)[number],
          ),
      );
    if (!inFlight) return;
    if (resumeInFlightRef.current === inFlight.id) return;
    resumeInFlightRef.current = inFlight.id;

    const controller = new AbortController();
    abortRef.current = controller;
    activeMessageId.current = inFlight.id;
    activeStreamSessionId.current = sessionId;
    registerSessionStream(sessionId, controller, inFlight.id);
    markSessionRunning(sessionId, true);
    setStatus("streaming");
    // Normal cross-device observation attaches silently without showing a
    // reconnect/resume banner; only actual transport failures surface a notice.
    setStreamConnectionNotice(null);

    void (async () => {
      latestOperationId.current += 1;
      // Reattaching is not a submission. Reuse an existing local measurement,
      // but never report a replay's first packet as a new turn's latency.
      const statsKey = streamStatsKey(inFlight.id, inFlight.version);
      const streamSessionId = sessionId;
      const messagesQueryKey = workspaceQueryKey(
        workspaceId,
        "messages",
        streamSessionId,
      );
      let completed = false;
      let terminalFailure = "";
      let snapshotSeeded = false;
      const cursor = createStreamEventCursor();
      const isViewing = () => viewingSessionIdRef.current === streamSessionId;
      const upsertQueryMessage = (updated: Message) => {
        queryClient.setQueryData<Message[]>(messagesQueryKey, (current) => {
          if (!current?.length) return [updated];
          let found = false;
          const next = current.map((item) => {
            if (item.id !== updated.id) return item;
            found = true;
            return updated;
          });
          return found ? next : [...next, updated];
        });
      };
      const seedFromSnapshot = (snapshot: MessageSnapshot): boolean => {
        if (
          TERMINAL_MESSAGE_STATUSES.includes(
            snapshot.status as (typeof TERMINAL_MESSAGE_STATUSES)[number],
          )
        ) {
          upsertQueryMessage(snapshot);
          completed = true;
          return true;
        }
        cursor.seed(snapshot);
        snapshotSeeded = true;
        setLocalMessages((current) => {
          const normalizedStatus =
            snapshot.status === "pending" ? "streaming" : snapshot.status;
          const seeded: Message = { ...snapshot, status: normalizedStatus };
          const existing = current.find((item) => item.id === snapshot.id);
          if (existing) {
            return current.map((item) =>
              item.id === snapshot.id ? seeded : item,
            );
          }
          return [...current, seeded];
        });
        return false;
      };
      const frameQueue = createStreamRenderQueue(
        (updates) => {
          setLocalMessages((current) => {
            const existing = current.find((item) => item.id === inFlight.id);
            if (existing) {
              return current.map((message) =>
                message.id === inFlight.id
                  ? applyStreamUpdates(message, updates)
                  : message,
              );
            }
            return [
              ...current,
              applyStreamUpdates(
                {
                  ...inFlight,
                  status: "streaming",
                },
                updates,
              ),
            ];
          });
        },
        { isViewing },
      );
      const consume = (data: Record<string, unknown>) => {
        if (!cursor.accept(data)) return;
        recordStreamDelta(statsKey, deltaTextOf(data));
        const type = streamEventType(data);
        if (type === "message.completed") completed = true;
        if (type === "message.failed")
          terminalFailure = streamEventFailure(data);
        if (type === "message.cancelled") terminalFailure = translateUi("生成已取消。", "Generation canceled.");
        // A resumable interruption parks the message as `interrupted`. Treat it
        // as a finished generation (stop polling, refresh persisted state) so
        // the durable message reflected from the server can render its
        // "已中断（可重试）" affordance; it is not an error.
        if (type === "message.interrupted") completed = true;
        notifyStreamCompaction(
          queryClient, workspaceId,
          type,
          typeof data.payload === "object" && data.payload !== null
            ? (data.payload as Record<string, unknown>)
            : undefined,
          streamSessionId,
        );
        if ((type || isMessagePart(data.part)) && isViewing()) {
          setStatus("streaming");
          setStreamConnectionNotice(null);
        }
        frameQueue.push(data);
      };
      try {
        let consecutiveFailures = 0;
        // Exponential back-off for the replay poll: a steady in-flight stream
        // whose generator is momentarily idle (between agent steps) should not
        // hammer the GET events endpoint at a flat 400ms cadence. Each round
        // that does NOT advance the durable cursor doubles the wait up to 4s;
        // any new replay event resets it, restoring near-instant delivery when
        // the stream is productive.
        let pollDelayMs = 400;
        while (!controller.signal.aborted) {
          if (controller.signal.aborted) break;
          if (!snapshotSeeded) {
            try {
              const initialSnapshot = await getMessageSnapshot(
                streamSessionId,
                inFlight.id,
                undefined,
                { signal: controller.signal },
              );
              consecutiveFailures = 0;
              if (isViewing()) setStreamConnectionNotice(null);
              if (seedFromSnapshot(initialSnapshot)) break;
            } catch (error) {
              if (controller.signal.aborted) throw error;
              consecutiveFailures += 1;
              pollDelayMs = Math.min(pollDelayMs * 2, 4_000);
              if (isViewing()) {
                setStreamConnectionNotice({
                  phase:
                    consecutiveFailures >= DEFAULT_STREAM_RECONNECTS
                      ? "failed"
                      : "reconnecting",
                  attempt: consecutiveFailures,
                  maxAttempts: DEFAULT_STREAM_RECONNECTS,
                  detail: streamErrorDetail(error),
                });
              }
              if (consecutiveFailures >= DEFAULT_STREAM_RECONNECTS) {
                throw error;
              }
              await waitForStreamReconnect(
                Math.max(0, STREAM_RECONNECT_DELAYS_MS.findIndex((delay) => delay >= pollDelayMs)),
                controller.signal,
              );
              continue;
            }
          }
          const lastEventIdBefore = cursor.lastEventId;
          try {
            const replay = await listSessionMessageEvents(
              streamSessionId,
              inFlight.id,
              {
                afterEventId: cursor.lastEventId || undefined,
                signal: controller.signal,
              },
            );
            replay.forEach((event) =>
              consume(event as Record<string, unknown>),
            );
            if (consecutiveFailures > 0 && isViewing()) {
              setStreamConnectionNotice(null);
            }
            consecutiveFailures = 0;
            pollDelayMs =
              cursor.lastEventId !== lastEventIdBefore
                ? 400
                : Math.min(pollDelayMs * 2, 4_000);
          } catch (error) {
            if (controller.signal.aborted) throw error;
            if (error instanceof ApiError && error.code === "last_event_not_found") {
              snapshotSeeded = false;
              continue;
            }
            consecutiveFailures += 1;
            pollDelayMs = Math.min(pollDelayMs * 2, 4_000);
            if (isViewing()) {
              setStreamConnectionNotice({
                phase:
                  consecutiveFailures >= DEFAULT_STREAM_RECONNECTS
                    ? "failed"
                    : "reconnecting",
                attempt: consecutiveFailures,
                maxAttempts: DEFAULT_STREAM_RECONNECTS,
                detail: streamErrorDetail(error),
              });
            }
            if (consecutiveFailures >= DEFAULT_STREAM_RECONNECTS) {
              throw error;
            }
          }
          if (completed || terminalFailure) break;
          // Also re-check persisted status in case the generator finished
          // without more events (e.g. process restarted mid-stream).
          // Snapshot only the in-flight message — re-downloading the entire
          // history on every poll tick was a major multi-session RAM spike.
          try {
            const refreshed = await getMessageSnapshot(
              streamSessionId,
              inFlight.id,
              undefined,
              { signal: controller.signal },
            );
            if (
              refreshed &&
              TERMINAL_MESSAGE_STATUSES.includes(
                refreshed.status as (typeof TERMINAL_MESSAGE_STATUSES)[number],
              )
            ) {
              upsertQueryMessage(refreshed);
              completed = true;
              break;
            }
          } catch {
            // ignore and keep polling events
          }
          await waitForStreamReconnect(
            Math.max(0, STREAM_RECONNECT_DELAYS_MS.findIndex((delay) => delay >= pollDelayMs)),
            controller.signal,
          );
        }
        await frameQueue.drain();
        if (terminalFailure) {
          const terminalStatus =
            terminalFailure === "生成已取消。" ? "cancelled" : "failed";
          upsertQueryMessage({ ...inFlight, status: terminalStatus });
          clearSessionStream(streamSessionId, controller);
          markSessionRunning(streamSessionId, false);
          void queryClient.invalidateQueries({ queryKey: messagesQueryKey });
          setLocalMessages((current) =>
            current.filter((message) => message.id !== inFlight.id),
          );
          if (isViewing()) {
            setStatus("error");
            setStreamConnectionNotice(terminalFailure === "生成已取消。" ? {
              phase: "failed",
              attempt: 0,
              maxAttempts: DEFAULT_STREAM_RECONNECTS,
              detail: terminalFailure,
            } : null);
          } else if (terminalStatus === "failed") {
            markSessionGenerationFinished(streamSessionId, { viewing: false, error: true });
          }
          return;
        }
        if (completed) {
          try {
            const finalSnapshot = await getMessageSnapshot(
              streamSessionId,
              inFlight.id,
            );
            upsertQueryMessage(finalSnapshot);
          } catch {
            upsertQueryMessage({ ...inFlight, status: "completed" });
          }
          // Release the stream handle BEFORE invalidating queries so
          // readVisibleSessionTimeline does not short-circuit and return
          // the stale in-flight cache (which would re-trigger this effect).
          clearSessionStream(streamSessionId, controller);
          await queryClient.invalidateQueries({ queryKey: messagesQueryKey });
          void scheduleSessionRefresh(queryClient, workspaceId);
          // Always drop the optimistic row once the durable message is terminal,
          // even if the user is currently looking at another session.
          setLocalMessages((current) =>
            current.filter((message) => message.id !== inFlight.id),
          );
          if (isViewing()) {
            setStatus("ready");
            setStreamConnectionNotice(null);
            markSessionGenerationFinished(streamSessionId, { viewing: true });
          } else {
            markSessionGenerationFinished(streamSessionId, { viewing: false });
          }
          return;
        }
      } catch (error) {
        // The old latch permanently blocked all later attempts. Retry a failed
        // replay a bounded number of times with back-off; do not spin forever
        // when the API/provider is genuinely unavailable.
        const retryCount = (resumeRetryCountsRef.current.get(inFlight.id) ?? 0) + 1;
        resumeRetryCountsRef.current.set(inFlight.id, retryCount);
        if (!controller.signal.aborted && retryCount <= 2) {
          window.setTimeout(() => {
            if (resumeInFlightRef.current === inFlight.id) {
              resumeInFlightRef.current = null;
            }
            void queryClient.invalidateQueries({
              exact: true,
              queryKey: workspaceQueryKey(
                workspaceId,
                "messages",
                streamSessionId,
              ),
            });
          }, retryCount * 5_000);
        }
        markSessionRunning(streamSessionId, false);
        if (controller.signal.aborted) {
          if (isViewing()) setStatus("ready");
          return;
        }
        if (isViewing()) {
          setStatus("error");
          setStreamConnectionNotice({
            phase: "failed",
            attempt: DEFAULT_STREAM_RECONNECTS,
            maxAttempts: DEFAULT_STREAM_RECONNECTS,
            detail: streamErrorDetail(error),
          });
        } else {
          markSessionGenerationFinished(streamSessionId, { viewing: false, error: true });
        }
      } finally {
        if (completed || terminalFailure) {
          resumeRetryCountsRef.current.delete(inFlight.id);
          if (resumeInFlightRef.current === inFlight.id) {
            resumeInFlightRef.current = null;
          }
        }
        clearSessionStream(streamSessionId, controller);
        if (abortRef.current === controller) abortRef.current = null;
        if (activeMessageId.current === inFlight.id)
          activeMessageId.current = null;
        if (activeStreamSessionId.current === streamSessionId)
          activeStreamSessionId.current = null;
      }
    })();

    // Intentionally no abort on unmount/session switch — concurrent sessions
    // keep replaying until the user stops this session or it finishes.
    return undefined;
  }, [
    history.data, history.isSuccess, queryClient, sessionId, setLocalMessages, status, workspaceId,
    setStatus, setStreamConnectionNotice, resumeInFlightRef, latestOperationId, abortRef,
    activeMessageId, activeStreamSessionId, viewingSessionIdRef,
  ]);
}
