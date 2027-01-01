import { useCallback, useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  confirmGraphChangeSet, getGraph, redoGraphChangeSet, rejectGraphChangeSet, undoGraphChangeSet,
} from "@/api";
import { tx as translateUi } from "@/lib/i18n";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import { scheduleSessionRefresh } from "@/lib/session-refresh";
import type { Message, Session } from "@/types/sessions";

interface ReviewOptions {
  sessionId: string;
  workspaceId: string;
  goalMode: boolean;
  conversationResetKey: string;
  onResolved: () => void;
}

export function useGraphReview({ sessionId, workspaceId, goalMode, conversationResetKey, onResolved }: ReviewOptions) {
  const queryClient = useQueryClient();
  const reviewGraphChange = useMutation({
    mutationFn: ({
      decision,
      proposalId,
      reason,
      version,
      revision,
    }: {
      decision: "confirm" | "reject" | "undo" | "redo";
      proposalId: string;
      reason?: string;
      version?: number;
      revision?: number;
    }) => {
      if (decision === "confirm") {
        return confirmGraphChangeSet(sessionId, proposalId, version);
      }
      if (decision === "undo") {
        return undoGraphChangeSet(sessionId, proposalId, revision);
      }
      if (decision === "redo") {
        if (revision == null) throw new Error("请重新读取图谱后重做。");
        return redoGraphChangeSet(sessionId, proposalId, revision);
      }
      return rejectGraphChangeSet(sessionId, proposalId, reason, version);
    },
    onSuccess: async (changeSet) => {
      // The server persists the resolved component snapshot, but updating the
      // active message cache first keeps the proposal controls from remaining
      // actionable while the refetch is in flight.
      const allowedEvents =
        changeSet.status === "confirmed"
          ? (["undo"] as string[])
          : changeSet.status === "undone" && changeSet.mode === "update" ? ["redo"] : [];
      queryClient.setQueryData<Message[]>(workspaceQueryKey(workspaceId, "messages", sessionId), (current) =>
        current?.map((message) => ({
          ...message,
          parts: message.parts.map((part) => {
            const component = part.data;
            const props = component?.props as Record<string, unknown> | undefined;
            if (
              part.type !== "component" ||
              component?.component_type !== "graph_update_proposal" ||
              !props ||
              props.proposal_id !== changeSet.id
            ) {
              return part;
            }
            return {
              ...part,
              data: {
                ...component,
                allowed_events: allowedEvents,
                props: {
                  ...props,
                  graph_id: changeSet.graph_id,
                  status: changeSet.status,
                  confirmed_revision: changeSet.confirmed_revision,
                  confirmation_required: false,
                  can_undo: changeSet.status === "confirmed",
                  rejection_reason: changeSet.rejection_reason,
                },
              },
            };
          }),
        })),
      );
      queryClient.setQueryData<Session[]>(workspaceQueryKey(workspaceId, "sessions"), (current) =>
        current?.map((item) =>
          item.id === sessionId
            ? {
                ...item,
                // Undo of a create proposal may clear session.graph_id; keep the
                // cache consistent with the change-set payload either way.
                graph_id:
                  changeSet.status === "undone" && !changeSet.graph_id
                    ? null
                    : (changeSet.graph_id ?? item.graph_id),
              }
            : item,
        ),
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "messages", sessionId) }),
        queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "graph-change-sets", sessionId),
        }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graph-review", sessionId) }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "node-relations") }),
        queryClient.invalidateQueries({ queryKey: ['graph-node-resources', changeSet.graph_id] }),
        scheduleSessionRefresh(queryClient, workspaceId),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graphs") }),
        changeSet.graph_id
          ? queryClient.invalidateQueries({
              queryKey: workspaceQueryKey(workspaceId, "graph", changeSet.graph_id),
            })
          : Promise.resolve(),
      ]);
      // 确认 create 提案视作通过审核：拉取已发布的真实图谱并广播到右侧预览。
      if (
        goalMode && changeSet.status === "confirmed" &&
        changeSet.mode === "create" &&
        changeSet.graph_id
      ) {
        try {
          const publishedGraph = await getGraph(changeSet.graph_id);
          window.dispatchEvent(
            new CustomEvent("learngraph:goal-graph-preview", {
              detail: {
                scopeKey: conversationResetKey,
                submittedPrompt: "",
                title: publishedGraph.title,
                answers: [],
                questionCount: 0,
                phase: "approved",
                graphNodes: publishedGraph.nodes,
                graphEdges: publishedGraph.edges,
              },
            }),
          );
        } catch {
          // 右侧预览降级：消息内的提案快照仍会展示为已通过审核，不做阻塞。
        }
      }
      onResolved();
      toast.success(
        changeSet.status === "confirmed"
          ? changeSet.mode === "create"
            ? translateUi("图谱已通过审核并发布（修订 v{v0}）", "Graph approved and published (revision v{v0})", { v0: String(changeSet.confirmed_revision) })
            : translateUi("图谱提案已写入修订 v{v0}", "Graph proposal applied as revision v{v0}", { v0: String(changeSet.confirmed_revision) })
          : changeSet.status === "undone"
            ? translateUi("图谱提案写入已撤销", "Graph proposal changes reverted")
            : translateUi("图谱提案已拒绝，正式图谱未被修改", "Proposal rejected. The published graph is unchanged"),
      );
    },
    onError: (error) => {
      toast.error(error);
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graph-review", sessionId) });
    },
  });

  const graphReviewPendingRef = useRef(false);
  const submitGraphReview = useCallback((payload: Parameters<typeof reviewGraphChange.mutate>[0]) => {
    if (graphReviewPendingRef.current) return;
    graphReviewPendingRef.current = true;
    const notification = toast.loading(translateUi("正在处理图谱变更…", "Processing graph changes…"));
    return reviewGraphChange.mutateAsync(payload)
      .then(() => {}, () => { /* onError already reported the failure */ })
      .finally(() => {
        graphReviewPendingRef.current = false;
        toast.dismiss(notification);
      });
  }, [reviewGraphChange]);
  return { submitGraphReview, graphReviewPending: reviewGraphChange.isPending };
}
