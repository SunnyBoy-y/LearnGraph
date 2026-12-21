import type { Graph, GraphNode } from "@/types/graphs";

export function pickDefaultLearningNode(graph: Graph): GraphNode | undefined {
  if (!graph.nodes.length) return undefined;
  // Prefer the first step after root (main trunk concept) rather than the root hub.
  const root =
    graph.nodes.find((node) => node.node_type === "root") ??
    graph.nodes.find(
      (node) => !graph.edges.some((edge) => edge.target_node_id === node.id),
    );
  if (root) {
    const firstChildId = graph.edges.find(
      (edge) =>
        edge.source_node_id === root.id &&
        (edge.relation === "contains" || edge.relation === "prerequisite"),
    )?.target_node_id;
    const firstChild = firstChildId
      ? graph.nodes.find((node) => node.id === firstChildId)
      : undefined;
    if (firstChild) return firstChild;
  }
  return (
    graph.nodes.find((node) => node.node_type !== "root") ?? graph.nodes[0]
  );
}

export type GoalGraphPreview = {
  composerText: string;
  submittedPrompt: string;
  title?: string;
  answers: string[];
  questionCount: number;
  phase: "draft" | "building" | "clarifying" | "reviewing" | "approved";
  graphNodes: Graph["nodes"];
  graphEdges: Graph["edges"];
};

export const initialGoalGraphPreview: GoalGraphPreview = {
  composerText: "",
  submittedPrompt: "",
  answers: [],
  questionCount: 0,
  phase: "draft",
  graphNodes: [],
  graphEdges: [],
};
