import { resolveLearningStatus } from "@/components/graph/node-presentation";
import type { Graph } from "@/types/graphs";

const STORAGE_KEY = "learngraph:last-learned-nodes";

function readRememberedNodes(): Record<string, string> {
  try {
    return JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

export function rememberLastLearnedNode(graphId: string, nodeId: string) {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
      ...readRememberedNodes(),
      [graphId]: nodeId,
    }));
  } catch {
    // The session binding still works without browser storage.
  }
}

export function findCurrentLearningNode(graph: Graph, boundNodeId?: string) {
  const remembered = readRememberedNodes()[graph.id];
  return (
    graph.nodes.find((node) => node.id === boundNodeId) ??
    graph.nodes.find((node) => node.id === remembered) ??
    graph.nodes.find((node) => node.node_type !== "root" && resolveLearningStatus({
      stars: node.mastery_stars,
      attentionState: node.attention_state,
      retrievalState: node.retrieval_state,
    }).id === "learning") ??
    graph.nodes.find((node) => node.attention_state === "focused")
  );
}
