import type { QueryClient } from "@tanstack/react-query";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { tx as translateUi } from "@/lib/i18n";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { Message } from "@/types/sessions";

export type ChatStatus = "ready" | "submitted" | "streaming" | "error";

/** Shared UI ownership, not the lifetime of the background stream itself. */
export interface ChatStreamScope {
  workspaceId: string;
  sessionId: string;
  queryClient: QueryClient;
  setStatus: Dispatch<SetStateAction<ChatStatus>>;
  setLocalMessages: Dispatch<SetStateAction<Message[]>>;
  abortRef: RefObject<AbortController | null>;
  activeMessageId: RefObject<string | null>;
  activeStreamSessionId: RefObject<string | null>;
  viewingSessionIdRef: RefObject<string>;
  latestOperationId: RefObject<number>;
}

export function notifyStreamCompaction(
  queryClient: QueryClient,
  workspaceId: string,
  type: string | null | undefined,
  payload: Record<string, unknown> | undefined,
  targetSessionId: string,
) {
  if (type === "context.compaction.started") {
    toast.info(translateUi("正在压缩上下文以释放空间…", "Compacting context to free up space…"));
    return;
  }
  if (type === "context.compaction.completed") {
    void queryClient.invalidateQueries({
      queryKey: workspaceQueryKey(workspaceId, "context-usage", targetSessionId),
    });
    const before = typeof payload?.estimated_tokens_before === "number" ? payload.estimated_tokens_before : null;
    const after = typeof payload?.estimated_tokens_after === "number" ? payload.estimated_tokens_after : null;
    if (before !== null && after !== null && after < before) {
      toast.success(translateUi("上下文已自动压缩（{v0}k → {v1}k tok）", "Context compacted automatically ({v0}k → {v1}k tokens)", { v0: String(Math.round(before / 1000)), v1: String(Math.round(after / 1000)) }));
    } else {
      toast.success(translateUi("上下文已自动压缩", "Context compacted automatically"));
    }
  }
}
