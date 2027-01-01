import { useRef } from "react";
import { notifyStreamCompaction, type ChatStreamScope } from "./chat-stream-scope";
import { createStreamEventCursor } from "./stream-event-cursor";
import { tx as translateUi } from '@/lib/i18n';
import { createUuid } from "@/lib/uuid";
import { useMutation } from "@tanstack/react-query";
import { beginStreamStats, deltaTextOf, linkStreamStats, markTurn, recordStreamDelta } from "@/features/chat/stream-stats";
import { toast } from '@/lib/notifications';
import { createStreamRenderQueue } from "@/features/chat/stream-render-queue";
import { listSessionMessageEvents, retrySessionMessage } from "@/api";
import { markSessionGenerationFinished, markSessionRunning, markSessionTouched } from "@/lib/session-activity";
import { clearSessionStream, registerSessionStream, setSessionStreamMessageId } from "@/lib/session-streams";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { Message, MessageRetryRequest } from "@/types/sessions";
import { applyStreamUpdates, streamEventType, isMessagePart, streamData } from "./chat-stream-updates";
import { TERMINAL_MESSAGE_STATUSES, confirmedSessionMessages, mergeMessageIntoCache } from "./chat-message-cache";

/** Retry against the source version, even when initiated from another session. */
export function useMessageRetry(
  { sessionId, workspaceId, queryClient, setLocalMessages, setStatus, latestOperationId,
    activeMessageId, activeStreamSessionId, viewingSessionIdRef, abortRef }: ChatStreamScope,
  messages: Message[],
  closeRetryMenu: () => void,
) {
  const retryExpectedVersionRef = useRef(0);
  const reconcileRetryHistory = async (
    sourceSessionId: string,
    messageId: string,
    minimumVersion: number,
    statuses: readonly string[],
  ) => {
    const sourceMessage = await confirmedSessionMessages(
      sourceSessionId,
      messageId,
      statuses,
      minimumVersion,
    );
    queryClient.setQueryData<Message[]>(
      workspaceQueryKey(workspaceId, "messages", sourceSessionId),
      (current) => mergeMessageIntoCache(current, sourceMessage),
    );
    if (sessionId !== sourceSessionId) {
      // Retry versions live on the source session; just invalidate the viewing
      // session cache rather than re-fetching a full timeline.
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "messages", sessionId) });
    }
    return sourceMessage;
  };
  return useMutation<
    { messageId: string; expectedVersion: number; status: "cancelled" | "completed"; tempId: string },
    Error,
    {
      messageId: string;
      requestMessageId?: string;
      sourceSessionId: string;
      payload: MessageRetryRequest;
    }
  >({
    mutationFn: async ({
      messageId,
      requestMessageId,
      sourceSessionId,
      payload,
    }) => {
      setStatus("submitted");
      latestOperationId.current += 1;
      const stamp = Date.now();
      const tempId = `temp-retry-${stamp}`;
      const sourceMessage =
        queryClient
          .getQueryData<Message[]>(workspaceQueryKey(workspaceId, "messages", sourceSessionId))
          ?.find((message) => message.id === messageId) ??
        messages.find((message) => message.id === messageId);
      const currentVersion = sourceMessage?.version ?? 0;
      const expectedVersion = currentVersion + 1;
      retryExpectedVersionRef.current = expectedVersion;
      const retryMessage: Message = {
        id: tempId,
        workspace_id: workspaceId,
        session_id: sourceSessionId,
        parent_message_id: requestMessageId ?? messageId,
        role: "assistant",
        version: expectedVersion,
        status: "streaming",
        content: "",
        parts: [],
        provider_trace: sourceMessage ? { optimistic_target_message_id: messageId } : {},
        created_at: new Date().toISOString(),
      };
      const traceId = createUuid();
      beginStreamStats(tempId, Date.now(), { traceId, start: performance.now(), marks: {} });
      setLocalMessages((current) => [...current, retryMessage]);
      const controller = new AbortController();
      abortRef.current = controller;
      activeMessageId.current = messageId;
      activeStreamSessionId.current = sourceSessionId;
      registerSessionStream(sourceSessionId, controller, messageId);
      markSessionRunning(sourceSessionId, true);
      markSessionTouched(sourceSessionId);
      const isViewingRetry = () =>
        viewingSessionIdRef.current === sourceSessionId;
      let completed = false;
      let terminalFailure = "";
      const cursor = createStreamEventCursor();
      let messageVersionId = "";
      let persistedMessageId = messageId;
      const frameQueue = createStreamRenderQueue(
        (updates) =>
          setLocalMessages((current) =>
            current.map((message) =>
              message.id === tempId
                ? applyStreamUpdates(message, updates)
                : message,
            ),
          ),
        { isViewing: isViewingRetry },
      );
      const consumeRetryEvent = (data: Record<string, unknown>) => {
        if (!cursor.accept(data)) return;
        if (
          typeof data.message_version_id === "string" &&
          data.message_version_id
        )
          messageVersionId = data.message_version_id;
        if (typeof data.message_id === "string") {
          persistedMessageId = data.message_id;
          linkStreamStats(tempId, persistedMessageId, expectedVersion);
          if (isViewingRetry()) activeMessageId.current = data.message_id;
          setSessionStreamMessageId(sourceSessionId, data.message_id);
        }
        recordStreamDelta(tempId, deltaTextOf(data));
        const type = streamEventType(data);
        if (type === "message.completed" || type === "message.interrupted") completed = true;
        notifyStreamCompaction(
          queryClient, workspaceId,
          type,
          typeof data.payload === "object" && data.payload !== null
            ? (data.payload as Record<string, unknown>)
            : undefined,
          sourceSessionId,
        );
        if (type === "message.failed")
          terminalFailure = translateUi("重新生成失败，可再次重试。", "Regeneration failed. You can retry.");
        if (type === "message.cancelled") terminalFailure = translateUi("生成已取消。", "Generation canceled.");
        if ((type || isMessagePart(data.part)) && isViewingRetry())
          setStatus("streaming");
        frameQueue.push(data);
      };
      try {
        let streamError: unknown;
        try {
          markTurn(tempId, 'dispatch1');
          for await (const event of retrySessionMessage(
            sourceSessionId,
            requestMessageId ?? messageId,
            payload,
            { signal: controller.signal, headers: { 'X-Chat-Trace': traceId } },
          )) {
            const data = streamData(event.data);
            markTurn(tempId, 'event1');
            consumeRetryEvent(data);
          }
        } catch (error) {
          if (controller.signal.aborted) throw error;
          streamError = error;
        }
        if (!completed && !terminalFailure && streamError && messageVersionId) {
          toast.message(translateUi("重试连接中断，正在续接持久事件…", "Retry connection interrupted. Reconnecting to saved events…"));
          for (let attempt = 0; attempt < 20; attempt += 1) {
            if (controller.signal.aborted) throw streamError;
            try {
              const replay = await listSessionMessageEvents(
                sourceSessionId,
                persistedMessageId,
                {
                  afterEventId: cursor.lastEventId || undefined,
                  messageVersionId,
                  signal: controller.signal,
                },
              );
              replay.forEach((event) =>
                consumeRetryEvent(event as Record<string, unknown>),
              );
            } catch {
              // A transient GET failure is retried without starting a new version.
            }
            if (completed || terminalFailure) break;
            await new Promise((resolve) => window.setTimeout(resolve, 250));
          }
        }
        await frameQueue.drain();
        if (terminalFailure) throw new Error(terminalFailure);
        if (!controller.signal.aborted && !completed)
          throw (
            streamError instanceof Error
              ? streamError
              : new Error(translateUi("重试消息流结束，但没有收到完成事件。", "The retry stream ended without a completion event."))
          );
      } catch (error) {
        if (controller.signal.aborted) {
          await frameQueue.drain();
          const confirmed = await reconcileRetryHistory(sourceSessionId, persistedMessageId, expectedVersion, TERMINAL_MESSAGE_STATUSES);
          completed = confirmed.status === "completed";
          if (!completed && confirmed.status !== "cancelled") throw new Error(translateUi("生成已停止，但服务端记录为失败或中断；阶段输出已保留。", "Generation stopped, but the server recorded a failure or interruption. Partial output was kept."));
        }
        else {
          await frameQueue.drain();
          if (isViewingRetry()) {
            setLocalMessages((current) =>
              current.map((message) =>
                message.id === tempId
                  ? {
                      ...message,
                      status: "failed",
                      parts: [
                        ...message.parts,
                        {
                          id: `retry-error-${stamp}`,
                          type: "error",
                          status: "failed",
                          content:
                            error instanceof Error ? error.message : translateUi("重试失败", "Retry failed"),
                        },
                      ],
                    }
                  : message,
              ),
            );
          }
          throw error;
        }
      } finally {
        clearSessionStream(sourceSessionId, controller);
        if (abortRef.current === controller) {
          abortRef.current = null;
          activeMessageId.current = null;
          activeStreamSessionId.current = null;
        }
      }
      return {
        messageId: persistedMessageId,
        expectedVersion,
        status: completed ? "completed" : "cancelled",
        tempId,
      };
    },
    onSuccess: async (result, variables) => {
      markSessionGenerationFinished(variables.sourceSessionId, {
        viewing: viewingSessionIdRef.current === variables.sourceSessionId,
      });
      try {
        await reconcileRetryHistory(
          variables.sourceSessionId,
          result.messageId,
          result.expectedVersion,
          [result.status],
        );
      } catch {
        retryExpectedVersionRef.current = 0;
        if (viewingSessionIdRef.current === variables.sourceSessionId) {
          setStatus("ready");
          toast.message(translateUi("回答已更新，消息记录正在后台同步。", "Answer updated. Message history is syncing in the background."));
        }
        void Promise.all([
          queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "messages", sessionId) }),
          queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(workspaceId, "messages", variables.sourceSessionId),
          }),
          queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(workspaceId, "message-versions", variables.sourceSessionId),
          }),
        ]);
        return;
      }
      if (viewingSessionIdRef.current === variables.sourceSessionId) {
        closeRetryMenu();
        setStatus("ready");
      }
      // Drop the optimistic retry row whether or not the user is still viewing
      // this session — otherwise concurrent retries accumulate in localMessages.
      setLocalMessages((current) =>
        current.filter((message) => message.id !== result.tempId),
      );
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "message-versions", variables.sourceSessionId),
      });
      retryExpectedVersionRef.current = 0;
    },
    onError: async (error, variables) => {
      markSessionGenerationFinished(variables.sourceSessionId, {
        viewing: viewingSessionIdRef.current === variables.sourceSessionId,
        error: true,
      });
      try {
        await reconcileRetryHistory(
          variables.sourceSessionId,
          variables.messageId,
          retryExpectedVersionRef.current,
          TERMINAL_MESSAGE_STATUSES,
        );
        setLocalMessages((current) =>
          current.filter(
            (message) =>
              message.provider_trace?.optimistic_target_message_id !==
              variables.messageId,
          ),
        );
      } catch {
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: workspaceQueryKey(workspaceId, "messages", variables.sourceSessionId),
          }),
          queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "messages", sessionId) }),
        ]);
      }
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "message-versions", variables.sourceSessionId),
      });
      retryExpectedVersionRef.current = 0;
      setStatus("ready");
      toast.error(error);
    },
    onSettled: async (_result, _error, variables) => {
      if (variables.requestMessageId) {
        await queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "messages", variables.sourceSessionId),
        });
      }
    },
  });
}
