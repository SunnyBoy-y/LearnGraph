import { getLocale as uiLocale } from '@/lib/i18n';
import { tx as translateUi } from '@/lib/i18n';
import { CircleDot, Database } from "lucide-react";
import defaultGraphCover from "@/assets/graph-cover-default.webp";
import { saveBlobViaNative } from "@/lib/native-download";
import { type KnowledgeNode } from "@/components/graph/knowledge-graph";
import { type PlanNodeMarker } from "@/features/graph/graph-plan-model";
import {
  resolveLearningStatus,
  resolveNodeTypeProfile,
  type NodeLearningStatusId,
  type NodeTypeId,
} from "@/components/graph/node-presentation";
import type { Graph, GraphNode, GraphSummary } from "@/types/graphs";

export function downloadJsonFile(name: string, value: unknown) {
  const blob = new Blob([JSON.stringify(value, null, 2)], {
    type: "application/json;charset=utf-8",
  });
  // 移动端 WebView：纯前端生成的 blob 交给原生 base64 通道
  void saveBlobViaNative(blob, name).then((handled) => {
    if (handled) return;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    URL.revokeObjectURL(url);
  });
}

export type GoalShelfEntry = {
  id: string;
  title: string;
  summary: string;
  goalId: string;
  status: string;
  progress: string;
};

export type ShelfBook = {
  id: string;
  goalId: string;
  graphId?: string;
  title: string;
  summary: string;
  status: string;
  progress: string;
  icon: typeof Database;
  isGoalBook: boolean;
  /** 候选图谱：不可直接学习，需先经审核发布。 */
  needsReview: boolean;
  masteryProgress: number;
  nodeCount?: number;
  masteredCount?: number;
  lastStudiedAt?: string | null;
  revision?: number;
  cover: string;
  /** 该图谱有 AI 封面正在后台生成：书架显示角标并独立轮询。 */
  coverAiActive?: boolean;
};

const graphStateLabels: Record<string, string> = {
  get fresh() { return translateUi("掌握稳定", "Stable mastery") },
  get due_soon() { return translateUi("即将复习", "Review soon") },
  get due() { return translateUi("待复习", "Review due") },
  get relearning() { return translateUi("重新学习", "Relearn") },
  get unverified() { return translateUi("未验证", "Unverified") },
  get none() { return translateUi("暂无证据", "No evidence yet") },
  single: "单条证据",
  multi: "多条证据",
  cross_time: "跨时段证据",
  robust: "证据充分",
  conflicted: "证据冲突",
  interest_only: "仅兴趣记录",
  weak: "证据不足",
  supported: "已有证据",
  strong: "证据充分",
  mastered: "已掌握",
};

const graphRelationLabels: Record<string, string> = {
  analogy: '结构类比',
  contains: "包含",
  prerequisite: "前置",
  related: "关联",
  contrast: "对比",
  get application() { return translateUi("应用", "Apply") },
};

export function graphStateLabel(value: string) {
  return graphStateLabels[value] ?? value;
}

export function graphRelationLabel(value: string) {
  return graphRelationLabels[value] ?? value;
}

export const GRAPH_TYPE_FILTER_STORAGE_KEY = "learngraph:graph-node-type-filter";

/** Edge entry used by the node detail panel's relation lists. */
export type NodeRelation = { node: GraphNode; relation: string };

/** Materialised learning status per node id (for the header/legend filters). */
export type GraphNodeStatusView = {
  id: string;
  typeId: NodeTypeId;
  statusId: NodeLearningStatusId;
  statusLabel: string;
  blockedByPrerequisite: boolean;
};

export type OpenLearningProjectDetail = {
  graphId: string;
  title: string;
  nodeId?: string;
  nodeLabel?: string;
  prompt?: string;
  graphAction?: "none" | "propose_create" | "propose_update";
};

export function openLearningProject(detail: OpenLearningProjectDetail) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<OpenLearningProjectDetail>(
      "learngraph:open-learning-project",
      { detail },
    ),
  );
}

function graphStatus(status: string) {
  if (status === "published") return translateUi("正在学习", "Learning");
  if (status === "candidate") return "待审核";
  return status || translateUi("草稿", "Draft");
}

export function shelfStatus(book: ShelfBook) {
  if (!book.graphId) return "goal";
  if (book.needsReview) return "review";
  if (book.masteryProgress === 1) return "mastered";
  return book.lastStudiedAt || book.masteryProgress > 0 ? "learning" : "new";
}

export function shelfRecency(book: ShelfBook) {
  if (book.needsReview) return "待审核";
  if (!book.graphId) return "学习意向";
  if (!book.lastStudiedAt) return shelfStatus(book) === "new" && book.nodeCount != null ? "尚未开始" : "暂无学习时间";
  const date = new Date(book.lastStudiedAt);
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const label = date.toDateString() === now.toDateString() ? translateUi("今天", "Today")
    : date.toDateString() === yesterday.toDateString() ? translateUi("昨天", "Yesterday")
    : date.toLocaleDateString(uiLocale());
  return `最近学习 · ${label}`;
}

function shelfGraphMetrics(graph?: GraphSummary, currentGraph?: Graph) {
  const nodes = graph?.id === currentGraph?.id ? currentGraph?.nodes : undefined;
  const nodeCount = nodes?.length ?? graph?.node_count;
  const masteredCount = nodes?.filter((node) => node.mastery_stars >= 3).length ?? graph?.mastered_node_count;
  return {
    nodeCount: nodeCount ?? undefined,
    masteredCount: masteredCount ?? undefined,
    masteryProgress: nodeCount && masteredCount != null ? masteredCount / nodeCount : 0,
    lastStudiedAt: graph?.last_studied_at,
    revision: graph?.revision,
  };
}

export function shelfBooks(
  graphs: GraphSummary[],
  goalBooks: GoalShelfEntry[],
  currentGraph?: Graph,
): ShelfBook[] {
  const graphSummaries =
    currentGraph && !graphs.some((graph) => graph.id === currentGraph.id)
      ? [currentGraph, ...graphs]
      : graphs;
  const graphByGoalId = new Map(
    graphSummaries.map((graph) => [graph.goal_id, graph]),
  );
  const representedGoalIds = new Set(goalBooks.map((book) => book.goalId));
  const goalEntries = goalBooks.map((book) => {
    const graph = graphByGoalId.get(book.goalId);
    return {
      ...shelfGraphMetrics(graph, currentGraph),
      id: book.id,
      goalId: book.goalId,
      graphId: graph?.id,
      title: book.title,
      summary: book.summary,
      status: graph ? graphStatus(graph.status) : book.status,
      progress:
        graph?.id === currentGraph?.id && currentGraph
          ? `${currentGraph.nodes.length} 个节点`
          : graph
            ? `修订 ${graph.revision}`
            : book.progress,
      icon: graph ? Database : CircleDot,
      isGoalBook: !graph,
      needsReview: graph?.status === "candidate",
      cover: graph?.cover_svg || defaultGraphCover,
      coverAiActive: graph?.cover_ai_active,
    };
  });
  const graphEntries = graphSummaries
    .filter((graph) => !representedGoalIds.has(graph.goal_id))
    .map((graph) => ({
      ...shelfGraphMetrics(graph, currentGraph),
      id: `graph-${graph.id}`,
      goalId: graph.goal_id,
      graphId: graph.id,
      title: graph.title,
      summary: "学习图谱已从目标意向生成",
      status: graphStatus(graph.status),
      progress:
        graph.id === currentGraph?.id
          ? `${currentGraph.nodes.length} 个节点`
          : `修订 ${graph.revision}`,
      icon: Database,
      isGoalBook: false,
      needsReview: graph.status === "candidate",
      cover: graph.cover_svg || defaultGraphCover,
      coverAiActive: graph.cover_ai_active,
    }));
  return [...goalEntries, ...graphEntries];
}

export function toWorkbenchKnowledgeGraph(
  graph: Graph,
  exploreCounts: Record<string, number> = {},
  blockedNodeIds: ReadonlySet<string> = new Set<string>(),
  planMarkers: ReadonlyMap<string, PlanNodeMarker> = new Map(),
) {
  // The containment relation is the reviewable teaching hierarchy. Other
  // relations (especially prerequisite) remain useful visual overlays, but
  // must not turn a dependency into a false parent/child relationship.
  const containedNodeIds = new Set(
    graph.edges
      .filter((edge) => edge.relation === "contains")
      .map((edge) => edge.target_node_id),
  );
  const hasDeclaredRoot = graph.nodes.some(
    (node) => node.node_type === "root",
  );
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const children = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.relation === "contains") children.set(edge.source_node_id, [...(children.get(edge.source_node_id) ?? []), edge.target_node_id]);
  }
  function goalProgress(id: string) {
    const seen = new Set([id]);
    const pending = [...(children.get(id) ?? [])];
    let completed = 0;
    let total = 0;
    while (pending.length) {
      const childId = pending.pop()!;
      if (seen.has(childId)) continue;
      seen.add(childId);
      const child = byId.get(childId);
      if (!child) continue;
      pending.push(...(children.get(childId) ?? []));
      const type = resolveNodeTypeProfile(child.node_type).id;
      if (type === "root") continue;
      total++;
      const done = type === "lab" ? child.execution_state === "completed"
        : type === "assessment" ? child.achievement_score != null
        : type === "open" ? child.execution_state === "completed"
        : resolveLearningStatus({ stars: child.mastery_stars, attentionState: child.attention_state, retrievalState: child.retrieval_state }).id === "mastered";
      if (done) completed++;
    }
    return { completed, total };
  }
  const nodes: KnowledgeNode[] = graph.nodes.map((node, index) => ({
    id: node.id,
    type: "knowledge",
    position: {
      x: 160 + (index % 3) * 190,
      y: 90 + Math.floor(index / 3) * 130,
    },
    data: {
      label: node.label,
      description: node.description,
      stars: node.mastery_stars,
      achievementScore: node.achievement_score,
      executionState: node.execution_state,
      goalProgress: node.node_type === "root" ? goalProgress(node.id) : undefined,
      state: node.retrieval_state,
      evidence: node.evidence_state,
      focused: node.attention_state === "focused",
      nodeType: node.node_type,
      targetWeight: node.target_weight,
      exploreCount: exploreCounts[node.id] ?? 0,
      mastered: node.attention_state === "mastered",
      attention_state: node.attention_state,
      // 装饰标记：该节点的学习页（交互页）已经生成，卡片右上角挂一枚徽章。
      hasLearningPage: Boolean(node.has_learning_page),
      blockedByPrerequisite: blockedNodeIds.has(node.id),
      // Light secondary metadata only: the plan annotates the map, it never
      // restates the node's own learning status.
      planMarker: (() => {
        const marker = planMarkers.get(node.id);
        return marker
          ? {
              label: marker.label,
              tone: marker.tone,
              blocked: marker.blocked,
            }
          : undefined;
      })(),
      root:
        node.node_type === "root" ||
        (!hasDeclaredRoot && !containedNodeIds.has(node.id)),
    },
  }));
  const edges = graph.edges.map((edge) => ({
    id: edge.id,
    source: edge.source_node_id,
    target: edge.target_node_id,
    label: graphRelationLabel(edge.relation),
    data: { relation: edge.relation },
    type: "smoothstep" as const,
  }));
  return { nodes, edges };
}

export const LEARNING_STATUS_LABEL: Record<string, string> = {
  unseen: "未评估",
  weak: "薄弱",
  mastered: "已掌握",
  familiar: "熟悉",
  learning: "学习中",
  get needs_review() { return translateUi("待复习", "Review due") },
};
