import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  BookPlus,
  Brain,
  CalendarClock,
  CalendarDays,
  CircleDot,
  Database,
  Download,
  GitCompareArrows,
  Layers,
  LayoutGrid,
  ListTree,
  Minus,
  MoreHorizontal,
  MousePointer2,
  Network,
  Pencil,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from '@/lib/notifications';
import {
  ApiError,
  createAction,
  deleteGoal,
  getGraph,
  getGoalDeleteImpact,
  listGoals,
  listGraphs,
  updateGraphNode,
} from "@/api";
import defaultGraphCover from "@/assets/graph-cover-default.webp";
import { findCurrentLearningNode, rememberLastLearnedNode } from "@/lib/current-learning-node";
import { cn } from "@/lib/utils";
import { workspaceQueryKey } from "@/lib/query-keys";
import { isOfflineOrNetworkError, offlineOutbox } from "@/lib/offline-outbox";
import { DeleteImpactDialog } from "@/components/shared/delete-impact-dialog";
import { useEscapeKey } from "@/lib/list-selection";
import { GraphTypeFilter } from "@/components/graph/graph-legend";
import { GraphReviewDialog } from "@/components/graph/graph-review-dialog";
import { getKnowledgeGraphTreeDepths } from "@/components/graph/knowledge-graph-layout";
import { KnowledgeGraph, type KnowledgeGraphCanvasApi, type KnowledgeNode } from "@/components/graph/knowledge-graph";
import {
  AddToPlanDialog,
  GraphPlanInspector,
  PlanScheduleDialog,
  useGraphPlanController,
} from "@/features/graph/graph-plan";
import {
  buildPlanPathEdges,
  startPlanPracticeSession,
  suggestPlanSlot,
  type PlanItemView,
} from "@/features/graph/graph-plan-model";
import { useNodeExploreRounds } from "@/components/graph/node-explore-data";
import {
  NODE_TYPE_ORDER,
  graphLevelLabel,
  isPrerequisiteSatisfied,
  resolveLearningStatus,
  resolveNodeTypeProfile,
  type NodeTypeId,
} from "@/components/graph/node-presentation";
import { ErrorState, LoadingState, PageFrame } from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import type { Graph, GraphNode } from "@/types/graphs";
import type { DeleteImpact } from "@/types/workflow";
import "./graph-bookshelf.css";
import {
  type GoalShelfEntry,
  GRAPH_TYPE_FILTER_STORAGE_KEY,
  type ShelfBook,
  shelfBooks,
  toWorkbenchKnowledgeGraph,
  type GraphNodeStatusView,
  type NodeRelation,
  openLearningProject,
} from "./graph-workspace-model";
import { GraphBookshelf } from "./graph-bookshelf";
import { GraphNodeInspector, NodeTypeChip } from "./graph-node-inspector";
import { DraftInspector, DraftPanel, useDraftReview } from './draft-review';
import { KnowledgeScanPanel } from './knowledge-scan';
import { BookOpenCheck } from 'lucide-react';
import { GraphImportButton } from './graph-import-button';
import { exportGraphArchive } from './graph-transfer';

export type { OpenLearningProjectDetail } from "./graph-workspace-model";
export { GraphBookshelf } from "./graph-bookshelf";
export { JointStudyPage } from "./joint-study-page";
export { CapabilityGraphPage } from "./capability-graph-page";

/**
 * Desktop docks the node detail next to the canvas (no overlay, canvas stays
 * interactive); narrow viewports keep the existing drawer. One information
 * architecture, two containers.
 */
function useDockedInspector() {
  const [docked, setDocked] = useState(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(min-width: 1024px)").matches,
  );
  useEffect(() => {
    const query = window.matchMedia("(min-width: 1024px)");
    const handle = () => setDocked(query.matches);
    query.addEventListener("change", handle);
    return () => query.removeEventListener("change", handle);
  }, []);
  return docked;
}

export function GraphWorkspacePage() {
  useUiLocale();
  const { graphId = "", workspaceId = "" } = useParams();
  const dockedInspector = useDockedInspector();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  // graphId 为空时只展示书架，不自动打开任何图谱画布。
  const hasOpenedGraph = Boolean(graphId);
  const graph = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graph", graphId),
    queryFn: () => getGraph(graphId),
    enabled: hasOpenedGraph,
  });
  const graphs = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graphs"),
    queryFn: listGraphs,
  });
  const goals = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "goals"),
    queryFn: listGoals,
  });
  const goalBooks: GoalShelfEntry[] = (goals.data ?? []).map((goal) => ({
    id: `goal-${goal.id}`,
    title: goal.title,
    summary: (goal.intent || goal.raw_prompt).trim() === "document_learning" ? "文档学习" : goal.intent || goal.raw_prompt,
    goalId: goal.id,
    status: goal.status === "approved" ? translateUi("正在学习", "Learning") : translateUi("待确认", "Awaiting confirmation"),
    progress: "学习意向",
  }));
  const [selectedNodeId, setSelectedNodeId] = useState<string>();
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [multiSelect, setMultiSelect] = useState(false);
  const [nodeSearch, setNodeSearch] = useState("");
  const [nodeStateFilter, setNodeStateFilter] = useState(() => {
    const saved = window.localStorage.getItem("learngraph:graph-node-filter");
    return [
      "all",
      "unlearned",
      "learning",
      "mastered",
      "due",
      "locked",
      "focused",
    ].includes(saved ?? "")
      ? saved!
      : "all";
  });
  const [nodeTypeFilter, setNodeTypeFilter] = useState<"all" | NodeTypeId>(() => {
    const saved = window.localStorage.getItem(GRAPH_TYPE_FILTER_STORAGE_KEY);
    return NODE_TYPE_ORDER.includes(saved as NodeTypeId)
      ? (saved as NodeTypeId)
      : "all";
  });
  /** Cursor for Enter-to-jump through search matches. */
  const [searchCursor, setSearchCursor] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const canvasApiRef = useRef<KnowledgeGraphCanvasApi | undefined>(
    undefined,
  );
  const handleCanvasApi = useCallback((api: KnowledgeGraphCanvasApi) => {
    canvasApiRef.current = api;
  }, []);
  const [depthLimit, setDepthLimit] = useState(Number.MAX_SAFE_INTEGER);
  const [editingNode, setEditingNode] = useState(false);
  /** Workbench "edit mode": unlocks manual node edits across the inspector. */
  const [editMode, setEditMode] = useState(false);
  const [explorePanelOpen, setExplorePanelOpen] = useState(false);
  const [nodeDraft, setNodeDraft] = useState({
    label: "",
    description: "",
    targetWeight: 50,
  });
  const [graphReviewOpen, setGraphReviewOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  /**
   * One right-hand surface at a time. `node` shows the knowledge-node detail,
   * `plan` shows the learning plan (the old standalone 路线 page folded in).
   */
  const [inspectorMode, setInspectorMode] = useState<"node" | "plan">("node");
  const [showPlanPath, setShowPlanPath] = useState(false);
  const [addToPlanNode, setAddToPlanNode] = useState<GraphNode>();
  const [schedulePlanItem, setSchedulePlanItem] = useState<PlanItemView>();
  const depthStateRef = useRef<{ graphId?: string; maximumDepth: number }>({
    maximumDepth: 0,
  });
  const goalDeleteRequestId = useRef(0);
  const [goalPendingDeletion, setGoalPendingDeletion] = useState<ShelfBook>();
  const [goalDeleteImpact, setGoalDeleteImpact] = useState<DeleteImpact>();
  const [goalDeleteError, setGoalDeleteError] = useState<string>();
  const [goalDeleteLoading, setGoalDeleteLoading] = useState(false);
  const [goalDeleteConfirming, setGoalDeleteConfirming] = useState(false);
  const selectedShelfId = searchParams.get("shelf") ?? undefined;
  const requestedNodeId = searchParams.get("node") ?? undefined;
  const base = `/w/${workspaceId}`;

  const seedBooks = useMemo(
    () => shelfBooks(graphs.data ?? [], goalBooks, graph.data),
    [goalBooks, graph.data, graphs.data],
  );
  const requestedBook = seedBooks.find((book) => book.id === selectedShelfId);
  // 仅在已打开某本图谱时解析 activeGraphId；书架页不自动选中。
  const activeGraphId = hasOpenedGraph
    ? (requestedBook?.graphId ??
      seedBooks.find((book) => book.graphId === graphId)?.graphId ??
      graphId)
    : "";
  const reviewId = searchParams.get('review') || '';
  const reviewSession = searchParams.get('session') || '';
  const reviewing = !!(reviewId && reviewSession);
  const narrowReview = reviewing && !dockedInspector;
  const discovering = searchParams.get('discover') === '1';
  const knowledgeOpen = reviewing || discovering;
  const review = useDraftReview(workspaceId, reviewSession, reviewId, activeGraphId);
  const showDraftInspector = reviewing && review.inspecting && !!review.draft;
  function knowledgePanel(target?: 'discover' | { id: string; session_id: string }) {
    const next = new URLSearchParams(searchParams);
    for (const key of ['discover', 'review', 'session']) next.delete(key);
    if (target === 'discover') next.set('discover', '1');
    else if (target) { next.set('review', target.id); next.set('session', target.session_id); }
    setSearchParams(next, { replace: true, preventScrollReset: true });
  }
  useEffect(() => {
    if (activeGraphId)
      window.localStorage.setItem("learngraph:last-graph-id", activeGraphId);
  }, [activeGraphId]);
  useEffect(() => {
    window.localStorage.setItem("learngraph:graph-node-filter", nodeStateFilter);
  }, [nodeStateFilter]);
  useEffect(() => {
    window.localStorage.setItem(
      GRAPH_TYPE_FILTER_STORAGE_KEY,
      nodeTypeFilter,
    );
  }, [nodeTypeFilter]);
  const openedGraph = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graph", activeGraphId),
    queryFn: () => getGraph(activeGraphId),
    enabled: Boolean(activeGraphId) && activeGraphId !== graphId,
  });
  const sourceGraph = activeGraphId === graphId ? graph.data : openedGraph.data;

  const effectiveGraph = sourceGraph;
  const activeGraphRevision = effectiveGraph?.revision ?? 0;
  const staleOverlay = !!review.draft?.overlay && review.draft.current_revision !== activeGraphRevision;
  const books = useMemo(
    () =>
      shelfBooks(graphs.data ?? [], goalBooks, effectiveGraph ?? graph.data),
    [effectiveGraph, goalBooks, graph.data, graphs.data],
  );
  const selectedBook =
    books.find((book) => book.id === selectedShelfId) ??
    books.find((book) => book.graphId === activeGraphId) ??
    books.find((book) => Boolean(book.graphId));
  const graphRootId =
    effectiveGraph?.nodes.find((node) => node.node_type === "root")?.id ??
    effectiveGraph?.nodes[0]?.id;
  const currentLearningNode = effectiveGraph ? findCurrentLearningNode(effectiveGraph) : undefined;
  const currentLearningId = currentLearningNode?.id;
  const requestedNode = effectiveGraph?.nodes.find((node) => node.id === requestedNodeId);
  const openingNodeId = requestedNode?.id ?? currentLearningId;
  const selectedNode =
    effectiveGraph?.nodes.find((node) => node.id === selectedNodeId) ??
    requestedNode ??
    currentLearningNode ??
    effectiveGraph?.nodes.find((node) => node.id === graphRootId);

  /**
   * Learning plan for the opened graph. The plan is a projection of the
   * graph's goal roadmap; it owns the time/action layer while the canvas keeps
   * owning knowledge structure and learning state.
   */
  const activeGoal = useMemo(
    () => (goals.data ?? []).find((goal) => goal.id === effectiveGraph?.goal_id),
    [effectiveGraph?.goal_id, goals.data],
  );
  const plan = useGraphPlanController({
    workspaceId,
    goal: activeGoal,
    graph: effectiveGraph,
  });
  const planItemsByNode = useMemo(() => {
    const map = new Map<string, PlanItemView[]>();
    plan.model.items.forEach((item) => {
      if (!item.nodeId) return;
      const list = map.get(item.nodeId) ?? [];
      list.push(item);
      map.set(item.nodeId, list);
    });
    return map;
  }, [plan.model.items]);
  /** Optional execution-order overlay; off by default so the map stays a map. */
  const planPathEdges = useMemo(
    () => (showPlanPath ? buildPlanPathEdges(plan.model.sequence) : []),
    [plan.model.sequence, showPlanPath],
  );
  const planPanelOpen = inspectorMode === "plan";

  // Preload explore counts for selected node; canvas shows 0 until inspector
  // loads (avoids N parallel questions calls for every card on large graphs).
  // Cache counts across selection so interactive learning updates stick.
  const selectedExplore = useNodeExploreRounds(
    workspaceId,
    activeGraphId || undefined,
    selectedNode?.id,
  );
  const [exploreCounts, setExploreCounts] = useState<Record<string, number>>(
    {},
  );
  useEffect(() => {
    if (!selectedNode?.id || selectedExplore.data === undefined) return;
    const next = selectedExplore.data.length;
    setExploreCounts((current) =>
      current[selectedNode.id] === next
        ? current
        : { ...current, [selectedNode.id]: next },
    );
  }, [selectedExplore.data, selectedNode?.id]);

  /**
   * Availability (未解锁) comes from the same prerequisite gate the backend
   * workflow uses: a node whose prerequisite has no verified evidence yet is
   * flagged, and the UI then leads with “查看前置知识” instead of a learn CTA.
   */
  const blockedNodeIds = useMemo(() => {
    const blocked = new Set<string>();
    if (!effectiveGraph) return blocked;
    const byId = new Map(effectiveGraph.nodes.map((node) => [node.id, node]));
    for (const edge of effectiveGraph.edges) {
      if (edge.relation !== "prerequisite") continue;
      const source = byId.get(edge.source_node_id);
      if (!source || !byId.has(edge.target_node_id)) continue;
      if (!isPrerequisiteSatisfied(source)) blocked.add(edge.target_node_id);
    }
    return blocked;
  }, [effectiveGraph]);

  const workbenchGraph = useMemo(
    () =>
      effectiveGraph
        ? toWorkbenchKnowledgeGraph(
            effectiveGraph,
            exploreCounts,
            blockedNodeIds,
            plan.model.nodeMarkers,
          )
        : null,
    [blockedNodeIds, effectiveGraph, exploreCounts, plan.model.nodeMarkers],
  );

  /** Per-node presentation facts (type + learning status) for header/legend. */
  const nodeStatusViews = useMemo(() => {
    const map = new Map<string, GraphNodeStatusView>();
    effectiveGraph?.nodes.forEach((node) => {
      const profile = resolveNodeTypeProfile(node.node_type, {
        root: node.node_type === "root",
      });
      const blockedByPrerequisite = blockedNodeIds.has(node.id);
      const status = resolveLearningStatus({
        stars: node.mastery_stars,
        retrievalState: node.retrieval_state,
        attentionState: node.attention_state,
        blockedByPrerequisite,
      });
      map.set(node.id, {
        id: node.id,
        typeId: profile.id,
        statusId: status.id,
        statusLabel: status.label,
        blockedByPrerequisite,
      });
    });
    return map;
  }, [blockedNodeIds, effectiveGraph]);

  /** Types actually present in this graph — the legend marks the rest as unused. */
  const nodeTypeCounts = useMemo(() => {
    const counts = new Map<NodeTypeId, number>();
    nodeStatusViews.forEach((view) => {
      counts.set(view.typeId, (counts.get(view.typeId) ?? 0) + 1);
    });
    return counts;
  }, [nodeStatusViews]);

  const learningProgress = useMemo(() => {
    const nodes =
      effectiveGraph?.nodes.filter((node) => node.node_type !== "root") ?? [];
    if (!nodes.length) return { learned: 0, total: 0, percent: 0 };
    const learned = nodes.filter((node) => (node.mastery_stars ?? 0) >= 1).length;
    return {
      learned,
      total: nodes.length,
      percent: Math.round((learned / nodes.length) * 100),
    };
  }, [effectiveGraph]);

  const filteredWorkbenchGraph = useMemo(() => {
    if (!workbenchGraph || !effectiveGraph || narrowReview) return workbenchGraph;
    if (nodeStateFilter === "all" && nodeTypeFilter === "all") return workbenchGraph;
    const matchedIds = new Set(
      effectiveGraph.nodes
        .filter((node) => {
          const matchesState =
            nodeStateFilter === "all" ||
            nodeStatusViews.get(node.id)?.statusId === nodeStateFilter ||
            (nodeStateFilter === "focused" &&
              node.attention_state === "focused");
          const matchesType =
            nodeTypeFilter === "all" ||
            nodeStatusViews.get(node.id)?.typeId === nodeTypeFilter;
          return matchesState && matchesType;
        })
        .map((node) => node.id),
    );
    const visibleIds = new Set(matchedIds);
    workbenchGraph.edges.forEach((edge) => {
      if (matchedIds.has(edge.source) || matchedIds.has(edge.target)) {
        visibleIds.add(edge.source);
        visibleIds.add(edge.target);
      }
    });
    const root = workbenchGraph.nodes.find((node) => node.data.root);
    if (root) visibleIds.add(root.id);
    return {
      nodes: workbenchGraph.nodes.filter((node) => visibleIds.has(node.id)),
      edges: workbenchGraph.edges.filter(
        (edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target),
      ),
    };
  }, [
    effectiveGraph,
    narrowReview,
    nodeStateFilter,
    nodeStatusViews,
    nodeTypeFilter,
    workbenchGraph,
  ]);

  /**
   * Search highlights instead of hiding: matches ring up on the canvas, and the
   * result list underneath the box jumps straight to a node.
   */
  const searchMatches = useMemo(() => {
    const query = nodeSearch.trim().toLocaleLowerCase();
    if (!query || !effectiveGraph) return [];
    return effectiveGraph.nodes.filter(
      (node) =>
        node.label.toLocaleLowerCase().includes(query) ||
        node.description.toLocaleLowerCase().includes(query),
    );
  }, [effectiveGraph, nodeSearch]);

  const searchMatchIds = useMemo(
    () => searchMatches.map((node) => node.id),
    [searchMatches],
  );

  /** Tree depth per node, so the detail panel can show the same L2 metadata. */
  const nodeDepthById = useMemo(() => {
    if (!workbenchGraph) return new Map<string, number>();
    return getKnowledgeGraphTreeDepths(workbenchGraph.nodes, workbenchGraph.edges);
  }, [workbenchGraph]);

  /** Upstream / downstream / cross relations of the selected node. */
  const selectedNodeRelations = useMemo(() => {
    const empty = { upstream: [], downstream: [], related: [] } as {
      upstream: NodeRelation[];
      downstream: NodeRelation[];
      related: NodeRelation[];
    };
    if (!effectiveGraph || !selectedNode) return empty;
    const byId = new Map(effectiveGraph.nodes.map((node) => [node.id, node]));
    const upstream: NodeRelation[] = [];
    const downstream: NodeRelation[] = [];
    const related: NodeRelation[] = [];
    for (const edge of effectiveGraph.edges) {
      if (
        edge.source_node_id !== selectedNode.id &&
        edge.target_node_id !== selectedNode.id
      )
        continue;
      const outgoing = edge.source_node_id === selectedNode.id;
      const other = byId.get(
        outgoing ? edge.target_node_id : edge.source_node_id,
      );
      if (!other) continue;
      const entry = { node: other, relation: edge.relation };
      if (edge.relation === "contains" || edge.relation === "prerequisite") {
        (outgoing ? downstream : upstream).push(entry);
      } else {
        related.push(entry);
      }
    }
    return { upstream, downstream, related };
  }, [effectiveGraph, selectedNode]);
  const maximumDepth = useMemo(() => nodeDepthById.size ? Math.max(...nodeDepthById.values()) : 0, [nodeDepthById]);
  const effectiveDepthLimit = Math.min(depthLimit, maximumDepth);
  const requestedNodeDepth = requestedNodeId ? nodeDepthById.get(requestedNodeId) ?? 0 : 0;

  useEffect(() => {
    setSelectedNodeId((current) =>
      requestedNodeId &&
      effectiveGraph?.nodes.some((node) => node.id === requestedNodeId)
        ? requestedNodeId
        : effectiveGraph?.nodes.some((node) => node.id === current)
          ? current
          : // Default anchor: the node the learner is working on (「我正在学什么」),
            // falling back to the goal root only when nothing is known yet.
            (currentLearningId ?? graphRootId),
    );
  }, [currentLearningId, effectiveGraph?.nodes, graphRootId, requestedNodeId]);

  useEffect(() => {
    if (requestedNodeId) setInspectorOpen(true);
  }, [requestedNodeId]);

  /**
   * `?panel=plan` deep link: the folded-in learning plan (also what the legacy
   * 路线 URL redirects to). Node detail stays the default panel otherwise.
   */
  const requestedPanel = searchParams.get("panel");
  useEffect(() => {
    if (requestedPanel === "plan") {
      setInspectorMode("plan");
      setInspectorOpen(false);
    } else if (!requestedPanel) {
      setInspectorMode((current) => (current === "plan" ? "node" : current));
    }
  }, [requestedPanel]);

  useEffect(() => {
    const validIds = new Set(effectiveGraph?.nodes.map((node) => node.id) ?? []);
    setSelectedNodeIds((current) => {
      const retained = current.filter((id) => validIds.has(id));
      if (retained.length) return retained;
      return graphRootId ? [graphRootId] : [];
    });
  }, [activeGraphId, effectiveGraph?.nodes, graphRootId]);

  useEffect(() => {
    if (!activeGraphId || !workbenchGraph) return;
    const previous = depthStateRef.current;
    const graphChanged = previous.graphId !== activeGraphId;
    const graphBecameAvailable =
      previous.graphId === activeGraphId &&
      previous.maximumDepth === 0 &&
      maximumDepth > 0;
    depthStateRef.current = { graphId: activeGraphId, maximumDepth };
    setDepthLimit((current) => {
      // Default: show the full tree when a graph first loads or becomes available.
      if (graphChanged || graphBecameAvailable) {
        return maximumDepth;
      }
      return Math.max(0, Math.min(current, maximumDepth));
    });
  }, [activeGraphId, maximumDepth, workbenchGraph]);

  // 回到书架视图时清空已记录的深度状态：之后从书架打开任意一本图谱，
  // 都视为“首次打开”并恢复默认全展开（否则上次手动收起的层级会残留）。
  useEffect(() => {
    if (activeGraphId) return;
    depthStateRef.current = { graphId: undefined, maximumDepth: 0 };
  }, [activeGraphId]);

  useEffect(() => {
    setDepthLimit((current) =>
      Math.min(maximumDepth, Math.max(current, requestedNodeDepth)),
    );
  }, [activeGraphId, maximumDepth, requestedNodeDepth, requestedNodeId]);

  useEffect(() => {
    const handleRailSelection = (event: Event) => {
      const detail = (
        event as CustomEvent<{ graphId?: string; nodeId?: string }>
      ).detail;
      if (
        detail?.graphId !== activeGraphId ||
        !detail.nodeId ||
        !effectiveGraph?.nodes.some((node) => node.id === detail.nodeId)
      )
        return;
      setSelectedNodeId(detail.nodeId);
    };
    window.addEventListener("learngraph:learning-node-selected", handleRailSelection);
    return () =>
      window.removeEventListener(
        "learngraph:learning-node-selected",
        handleRailSelection,
      );
  }, [activeGraphId, effectiveGraph?.nodes]);

  useEffect(() => {
    if (!selectedNode) return;
    setNodeDraft({
      label: selectedNode.label,
      description: selectedNode.description,
      targetWeight: selectedNode.target_weight,
    });
    setEditingNode(false);
  }, [selectedNode]);

  useEffect(() => {
    if (!multiSelect && selectedNode) setSelectedNodeIds([selectedNode.id]);
  }, [multiSelect, selectedNode]);

  const exitCanvasMultiSelect = useCallback(() => {
    setMultiSelect(false);
  }, []);
  useEscapeKey(multiSelect, exitCanvasMultiSelect);

  const batchAddNodesToPlan = useMutation({
    mutationFn: async (nodesToAdd: GraphNode[]) => {
      if (!activeGraph) return 0;
      const results = await Promise.allSettled(
        nodesToAdd.map((node) => createAction(`学习：${node.label}`, activeGraph.id)),
      );
      return results.filter((result) => result.status === "fulfilled").length;
    },
    onSuccess: (count) => {
      if (!count) {
        toast.error("加入学习计划失败");
        return;
      }
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "actions") });
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "dashboard") });
      toast.success(`已将 ${count} 个节点加入学习计划`);
    },
    onError: (error) => toast.error(error instanceof Error ? error : "加入学习计划失败"),
  });

  const focus = useMutation({
    mutationFn: ({ nodeId, state }: { nodeId: string; state: string }) =>
      updateGraphNode(activeGraphId, nodeId, { attention_state: state }),
    onSuccess: (updated) => {
      toast.success(
        updated.attention_state === "mastered"
          ? translateUi("已标记为已掌握，将出现在能力成长图谱", "Marked as mastered and added to the growth graph")
          : updated.attention_state === "focused"
            ? translateUi("已设为重点节点", "Marked as focus node")
            : "已取消节点关注状态",
      );
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "graph", activeGraphId),
      });
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "mastery"),
      });
    },
    onError: async (error, variables) => {
      if (isOfflineOrNetworkError(error)) {
        offlineOutbox.enqueue({
          label: "更新节点关注状态",
          method: "PATCH",
          path: `/graphs/${encodeURIComponent(activeGraphId)}/nodes/${encodeURIComponent(variables.nodeId)}`,
          body: { attention_state: variables.state },
          workspaceId,
          invalidateKeys: [
            workspaceQueryKey(workspaceId, "graph", activeGraphId),
            workspaceQueryKey(workspaceId, "mastery"),
          ],
        });
        toast.info("当前网络不可用，节点状态更改已暂存本地，恢复后将自动同步。");
        return;
      }
      if (
        error instanceof ApiError &&
        error.code === "graph_revision_conflict"
      ) {
        setEditingNode(false);
        await queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "graph", activeGraphId),
        });
        toast.warning(
          "图谱已由其他编辑更新，已刷新到最新修订，请重新确认。",
        );
        return;
      }
      toast.error(error);
      await queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "graph", activeGraphId),
      });
    },
  });
  const updateNode = useMutation({
    mutationFn: ({
      nodeId,
      label,
      description,
      targetWeight,
    }: {
      nodeId: string;
      label: string;
      description: string;
      targetWeight: number;
    }) =>
      updateGraphNode(activeGraphId, nodeId, {
        expected_revision: activeGraphRevision,
        label,
        description,
        target_weight: targetWeight,
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData<Graph>(
        workspaceQueryKey(workspaceId, "graph", activeGraphId), (current) =>
        current
          ? {
              ...current,
              nodes: current.nodes.map((node) =>
                node.id === updated.id ? { ...node, ...updated } : node,
              ),
            }
          : current,
      );
      setEditingNode(false);
      toast.success("节点内容已保存");
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "graph", activeGraphId),
      });
    },
    onError: (error, variables) => {
      if (isOfflineOrNetworkError(error)) {
        offlineOutbox.enqueue({
          label: `保存节点「${variables.label}」`,
          method: "PATCH",
          path: `/graphs/${encodeURIComponent(activeGraphId)}/nodes/${encodeURIComponent(variables.nodeId)}`,
          body: {
            expected_revision: activeGraphRevision,
            label: variables.label,
            description: variables.description,
            target_weight: variables.targetWeight,
          },
          workspaceId,
          invalidateKeys: [workspaceQueryKey(workspaceId, "graph", activeGraphId)],
        });
        queryClient.setQueryData<Graph>(
          workspaceQueryKey(workspaceId, "graph", activeGraphId),
          (current) =>
            current
              ? {
                  ...current,
                  nodes: current.nodes.map((node) =>
                    node.id === variables.nodeId
                      ? {
                          ...node,
                          label: variables.label,
                          description: variables.description,
                          target_weight: variables.targetWeight,
                        }
                      : node,
                  ),
                }
              : current,
        );
        setEditingNode(false);
        toast.info("当前网络不可用，节点内容已暂存本地，恢复后将自动同步。");
        return;
      }
      toast.error(error);
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "graph", activeGraphId),
      });
    },
  });

  function openBook(book: ShelfBook) {
    if (book.graphId)
      window.localStorage.setItem("learngraph:last-graph-id", book.graphId);
    // 单开对应图谱：从书架进入画布，或在画布内切换到另一本。
    if (book.graphId && book.graphId !== graphId) {
      navigate(
        `${base}/graphs/${encodeURIComponent(book.graphId)}?shelf=${encodeURIComponent(book.id)}`,
      );
      return;
    }
    if (!book.graphId) {
      const returnTo = `${base}/graphs`;
      navigate(
        `${base}/goals/new/clarify?returnTo=${encodeURIComponent(returnTo)}&pendingGoal=${encodeURIComponent(book.goalId)}`,
      );
      return;
    }
    const next = new URLSearchParams(searchParams);
    next.set("shelf", book.id);
    next.delete("node");
    next.delete("pendingGoal");
    setSearchParams(next);
  }

  function returnToBookshelf() {
    navigate(`${base}/graphs`);
  }

  function closeGoalDeleteDialog() {
    goalDeleteRequestId.current += 1;
    setGoalPendingDeletion(undefined);
    setGoalDeleteImpact(undefined);
    setGoalDeleteError(undefined);
    setGoalDeleteLoading(false);
  }

  async function requestGoalDeletion(book: ShelfBook) {
    const requestId = goalDeleteRequestId.current + 1;
    goalDeleteRequestId.current = requestId;
    setGoalPendingDeletion(book);
    setGoalDeleteImpact(undefined);
    setGoalDeleteError(undefined);
    setGoalDeleteLoading(true);
    try {
      const impact = await getGoalDeleteImpact(book.goalId);
      if (goalDeleteRequestId.current === requestId)
        setGoalDeleteImpact(impact);
    } catch (error) {
      if (goalDeleteRequestId.current === requestId)
        setGoalDeleteError(
          error instanceof Error ? error.message : "无法检查图谱删除影响",
        );
    } finally {
      if (goalDeleteRequestId.current === requestId)
        setGoalDeleteLoading(false);
    }
  }

  async function confirmGoalDeletion() {
    if (!goalPendingDeletion || !goalDeleteImpact || goalDeleteConfirming)
      return;
    setGoalDeleteConfirming(true);
    setGoalDeleteError(undefined);
    try {
      await deleteGoal(
        goalPendingDeletion.goalId,
        goalDeleteImpact.confirmation_text,
      );

      const routeBook = books.find((book) => book.graphId === graphId);
      const remainingBooks = books.filter(
        (book) => book.goalId !== goalPendingDeletion.goalId,
      );
      const fallbackBook =
        remainingBooks.find((book) => Boolean(book.graphId)) ??
        remainingBooks[0];
      const deletingRouteGraph =
        routeBook?.goalId === goalPendingDeletion.goalId ||
        goalPendingDeletion.graphId === graphId;

      toast.success(`已删除「${goalPendingDeletion.title}」及其关联图谱数据`);
      closeGoalDeleteDialog();
      if (deletingRouteGraph) {
        navigate(
          fallbackBook?.graphId
            ? `${base}/graphs/${fallbackBook.graphId}?shelf=${encodeURIComponent(fallbackBook.id)}`
            : `${base}/graphs`,
          { replace: true },
        );
      } else if (selectedBook?.goalId === goalPendingDeletion.goalId) {
        const next = new URLSearchParams(searchParams);
        if (routeBook) next.set("shelf", routeBook.id);
        else if (fallbackBook) next.set("shelf", fallbackBook.id);
        else next.delete("shelf");
        setSearchParams(next, { replace: true });
      }
      // Refresh related queries in the background so goalDeleteConfirming
      // clears immediately after the dialog closes.
      void Promise.allSettled([
        queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "goals"),
        }),
        queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "graphs"),
        }),
        queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "projects"),
        }),
        queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "sessions"),
        }),
        queryClient.invalidateQueries({
          queryKey: workspaceQueryKey(workspaceId, "dashboard"),
        }),
      ]);
    } catch (error) {
      setGoalDeleteError(
        error instanceof Error ? error.message : translateUi("删除失败，请稍后重试", "Deletion failed. Please try again later"),
      );
    } finally {
      setGoalDeleteConfirming(false);
    }
  }

  function startBookLearning(book: ShelfBook) {
    if (!book.graphId) {
      startGoalClarification();
      return;
    }
    openLearningProject({ graphId: book.graphId, title: book.title });
    toast.message(`正在为「${book.title}」创建学习项目…`);
  }

  /** 候选图谱直达审核发布页：避免后台创建的图谱卡在待审核无法学习。 */
  function reviewGraph(goalId: string, graphId: string) {
    navigate(
      `${base}/goals/${encodeURIComponent(goalId)}/graph-review?graph=${encodeURIComponent(graphId)}`,
    );
  }

  function reviewBook(book: ShelfBook) {
    if (!book.graphId) return;
    reviewGraph(book.goalId, book.graphId);
  }

  function startGoalClarification() {
    const returnTo = hasOpenedGraph
      ? `${base}/graphs/${graphId}${selectedShelfId ? `?shelf=${encodeURIComponent(selectedShelfId)}` : ""}`
      : `${base}/graphs`;
    navigate(
      `${base}/goals/new/clarify?returnTo=${encodeURIComponent(returnTo)}`,
    );
  }

  if (
    (hasOpenedGraph && graph.isPending) ||
    graphs.isPending ||
    goals.isPending
  )
    return (
      <PageFrame>
        <LoadingState
          label={
            hasOpenedGraph ? "正在读取学习图谱…" : "正在读取图谱书架…"
          }
        />
      </PageFrame>
    );
  if (hasOpenedGraph && graph.isError)
    return (
      <PageFrame>
        <ErrorState
          message={graph.error.message}
          onRetry={() => void graph.refetch()}
        />
      </PageFrame>
    );
  if (graphs.isError || goals.isError)
    return (
      <PageFrame>
        <ErrorState
          message={
            graphs.error?.message ?? goals.error?.message ?? "无法读取图谱书架"
          }
          onRetry={() => {
            void graphs.refetch();
            void goals.refetch();
          }}
        />
      </PageFrame>
    );

  // 默认入口：图谱书架。只有 URL 指定 graphId 时才进入单图谱工作台。
  if (!hasOpenedGraph) {
    const libraryBooks = shelfBooks(graphs.data ?? [], goalBooks);
    return (
      <PageFrame className="graph-library-page">
        <DeleteImpactDialog
          confirmLabel={
            goalPendingDeletion?.graphId ? "删除目标与图谱" : "删除学习目标"
          }
          error={goalDeleteError}
          impact={goalDeleteImpact}
          isConfirming={goalDeleteConfirming}
          isLoading={goalDeleteLoading}
          objectLabel={goalPendingDeletion?.title ?? "学习目标"}
          onConfirm={confirmGoalDeletion}
          onOpenChange={(open) => {
            if (!open && !goalDeleteConfirming) closeGoalDeleteDialog();
          }}
          open={Boolean(goalPendingDeletion)}
          title={
            goalPendingDeletion
              ? goalPendingDeletion.graphId
                ? `永久删除「${goalPendingDeletion.title}」及其图谱？`
                : `永久删除学习目标「${goalPendingDeletion.title}」？`
              : undefined
          }
        />
        <GraphBookshelf
          books={libraryBooks}
          onDelete={(book) => void requestGoalDeletion(book)}
          onOpen={openBook}
          onReview={reviewBook}
          onStartGoal={startGoalClarification}
          onStartLearning={startBookLearning}
          selectedId={selectedShelfId}
        />
      </PageFrame>
    );
  }

  const activeGraph = effectiveGraph;
  const focusEditable = Boolean(activeGraph);

  function saveSelectedNode() {
    if (!selectedNode || !activeGraph) return;
    const nextDraft = {
      label: nodeDraft.label.trim(),
      description: nodeDraft.description.trim(),
      targetWeight: nodeDraft.targetWeight,
    };
    updateNode.mutate({ nodeId: selectedNode.id, ...nextDraft });
  }

  function focusSelectedNode() {
    if (!selectedNode || !activeGraph) return;
    focus.mutate({
      nodeId: selectedNode.id,
      state: selectedNode.attention_state === "focused" ? "normal" : "focused",
    });
  }

  function masterySelectedNode() {
    if (!selectedNode || !activeGraph) return;
    focus.mutate({
      nodeId: selectedNode.id,
      state:
        selectedNode.attention_state === "mastered" ? "normal" : "mastered",
    });
  }

  function splitSelectedNode() {
    if (!selectedNode || !activeGraph) return;
    const siblings = activeGraph.edges
      .filter((edge) => edge.source_node_id === selectedNode.id)
      .map((edge) =>
        activeGraph.nodes.find((node) => node.id === edge.target_node_id),
      )
      .filter((node): node is NonNullable<typeof node> => Boolean(node));
    const childHint = siblings.length
      ? translateUi("已有下级：{v0}。不要重复创建近义子节点。", "Existing child nodes: {v0}. Do not create duplicate or synonymous child nodes.", { v0: String(siblings
          .slice(0, 8)
          .map((child) => child.label)
          .join("、")) })
      : translateUi("该节点目前还没有下级。", "This node has no children yet.");
    const prompt =
      translateUi("请对当前学习节点「{v0}」做图谱拆分细化：", "Refine the current learning node “{v0}” in the graph: ", { v0: String(selectedNode.label) }) +
      `在保持教学树 contains 结构的前提下，增加 2～5 个更具体的子概念/练习节点，` +
      translateUi("或修正本节点定义；与现有概念去重。{v0}", "Or revise this node's definition, without duplicating existing concepts. {v0}", { v0: String(childHint) }) +
      `输出需进入图谱变更审核，不要声称已写入正式图谱。`;
    openLearningProject({
      graphId: activeGraph.id,
      title: activeGraph.title,
      nodeId: selectedNode.id,
      nodeLabel: selectedNode.label,
      prompt,
      graphAction: "propose_update",
    });
    toast.message(`正在对「${selectedNode.label}」发起拆分变更…`);
  }

  /** Shared "start studying this node" entry (node card, plan item, inspector). */
  function startNodeLearning(node: { id: string; label: string }) {
    if (!activeGraph) return;
    const source = activeGraph.nodes.find((item) => item.id === node.id);
    const type = resolveNodeTypeProfile(source?.node_type).id;
    if (type === "root") {
      openPlanPanel();
      return;
    }
    if (type === "lab" || type === "assessment") {
      rememberLastLearnedNode(activeGraph.id, node.id);
      navigate(`${base}/learn/nodes/${encodeURIComponent(node.id)}?mode=activity&tab=${type === "lab" ? "lab" : "exam"}`);
      return;
    }
    if (type === "method" || type === "application") {
      if (activeGraph.status !== "published") {
        toast.warning("请先审核并发布图谱，再开始练习。");
        return;
      }
      rememberLastLearnedNode(activeGraph.id, node.id);
      navigate(`${base}/practice?tab=free&node=${encodeURIComponent(node.id)}`);
      return;
    }
    const learningStatus = source
      ? resolveLearningStatus({
          stars: source.mastery_stars,
          retrievalState: source.retrieval_state,
          attentionState: source.attention_state,
          blockedByPrerequisite: blockedNodeIds.has(source.id),
        }).id
      : undefined;
    const prompt =
      learningStatus === "learning"
        ? undefined
        : `带我学习「${node.label}」。有原文就结合原文；内容多的话分几轮，先带我学第一步。`;
    rememberLastLearnedNode(activeGraph.id, node.id);
    window.dispatchEvent(
      new CustomEvent("learngraph:open-learning-project", {
        detail: {
          graphId: activeGraph.id,
          title: activeGraph.title,
          nodeId: node.id,
          nodeLabel: node.label,
          intent: "study",
          ...(prompt ? { prompt } : {}),
        },
      }),
    );
  }

  function studyFromNode(node: KnowledgeNode["data"] & { id: string }) {
    startNodeLearning({ id: node.id, label: node.label });
  }

  /** Lessons stay in chat; practice and assessment use the practice center. */
  function startPlanItem(item: PlanItemView) {
    if (!["review", "assessment", "practice"].includes(item.routing.kind) && item.nodeId) {
      window.dispatchEvent(
        new CustomEvent("learngraph:open-learning-project", {
          detail: {
            graphId: item.graphId ?? activeGraph?.id,
            title: activeGraph?.title ?? item.title,
            nodeId: item.nodeId,
            nodeLabel: item.title,
            prompt: `请围绕学习节点「${item.title}」生成图文并茂的学习内容，并按知识点逐段呈现。`,
          },
        }),
      );
      return;
    }
    void startPlanPracticeSession(item)
      .then((sessionId) =>
        navigate(`${base}/practice/session/${sessionId}`),
      )
      .catch((error: Error) => {
        toast.error(error);
        navigate(`${base}/practice`);
      });
  }

  function openPlanPanel() {
    setInspectorMode("plan");
    setInspectorOpen(false);
    const next = new URLSearchParams(searchParams);
    next.set("panel", "plan");
    setSearchParams(next, { replace: true });
    // An empty plan should offer the one action that fixes it.
    if (plan.state === "empty" && !plan.generating) plan.generate();
  }

  function closePlanPanel() {
    setInspectorMode("node");
    const next = new URLSearchParams(searchParams);
    next.delete("panel");
    setSearchParams(next, { replace: true });
  }

  function selectWorkbenchNode(node: KnowledgeNode["data"] & { id: string }) {
    setSelectedNodeId(node.id);
    setInspectorOpen(true);
    // Clicking a node asks for node detail; the plan stays reachable from the
    // header button (only one right-hand panel is open at a time).
    setInspectorMode("node");
    const next = new URLSearchParams(searchParams);
    next.set("node", node.id);
    next.delete("panel");
    setSearchParams(next, { replace: true });
  }

  /** Locate a plan item's node without stealing focus from the plan panel. */
  function locatePlanNode(nodeId: string) {
    setSelectedNodeId(nodeId);
    locateNode(nodeId, true);
    const next = new URLSearchParams(searchParams);
    next.set("node", nodeId);
    setSearchParams(next, { replace: true });
  }

  function updateWorkbenchSelection(
    nodes: Array<KnowledgeNode["data"] & { id: string }>,
  ) {
    const nextIds = Array.from(
      new Set(
        nodes
          .filter((node) => node.nodeType !== "root")
          .map((node) => node.id),
      ),
    );
    if (nextIds.length > 8) {
      toast.warning("联合学习最多选择 8 个节点");
      setSelectedNodeIds(nextIds.slice(0, 8));
      return;
    }
    setSelectedNodeIds(nextIds);
  }

  function openJointStudy() {
    if (!activeGraph || selectedNodeIds.length < 2) return;
    const params = new URLSearchParams({
      graphId: activeGraph.id,
      nodeIds: selectedNodeIds.join(","),
    });
    navigate(`${base}/learn/joint?${params.toString()}`);
  }

  /** Camera-only focus: never a mode change, just a deliberate framing. */
  function locateNode(nodeId: string, neighbors = true) {
    setDepthLimit(current => Math.max(current, nodeDepthById.get(nodeId) ?? 0));
    canvasApiRef.current?.focusNode(nodeId, { neighbors });
  }

  /** Search / relation jumps: select the node, then frame it with relations. */
  function jumpToNode(nodeId: string) {
    setSelectedNodeId(nodeId);
    setInspectorOpen(true);
    const next = new URLSearchParams(searchParams);
    next.set("node", nodeId);
    setSearchParams(next, { replace: true });
    locateNode(nodeId, true);
  }

  /** Locked nodes lead with their prerequisites instead of a learn CTA. */
  function openFirstPrerequisite() {
    if (!selectedNode) return;
    const blocker = selectedNodeRelations.upstream.find(
      (entry) =>
        entry.relation === "prerequisite" && !isPrerequisiteSatisfied(entry.node),
    );
    if (blocker) jumpToNode(blocker.node.id);
  }

  const selectedStatusView = selectedNode
    ? nodeStatusViews.get(selectedNode.id)
    : undefined;
  const selectedLearningStatus = selectedNode
    ? resolveLearningStatus({
        stars: selectedNode.mastery_stars,
        retrievalState: selectedNode.retrieval_state,
        attentionState: selectedNode.attention_state,
        blockedByPrerequisite: Boolean(selectedStatusView?.blockedByPrerequisite),
      })
    : undefined;

  const nodeInspector = (
    <GraphNodeInspector
      currentLearning={selectedNode?.id === currentLearningId}
      draft={nodeDraft}
      editMode={editMode}
      editable={editMode}
      exploreOpen={explorePanelOpen}
      exploreRounds={selectedExplore.data ?? []}
      exploreLoading={selectedExplore.isLoading}
      exploreError={selectedExplore.error?.message}
      onRetryExplore={() => void selectedExplore.refetch()}
      focusBusy={focus.isPending}
      focusEditable={focusEditable}
      levelLabel={graphLevelLabel(
        selectedNode ? (nodeDepthById.get(selectedNode.id) ?? 0) : 0,
      )}
      masteryBusy={focus.isPending}
      node={selectedNode}
      onChange={setNodeDraft}
      onEdit={() => {
        setEditMode(true);
        setEditingNode(true);
      }}
      onFocus={focusSelectedNode}
      onLocate={() => selectedNode && locateNode(selectedNode.id, true)}
      onLocateRelation={(nodeId) => jumpToNode(nodeId)}
      onMastery={masterySelectedNode}
      onOpenPrerequisite={openFirstPrerequisite}
      onSplit={splitSelectedNode}
      onLearn={() =>
        selectedNode && studyFromNode({ ...selectedNode, id: selectedNode.id })
      }
      onOpenExplore={() => setExplorePanelOpen(true)}
      onCloseExplore={() => setExplorePanelOpen(false)}
      onSave={saveSelectedNode}
      schedule={
        selectedNode
          ? {
              items: planItemsByNode.get(selectedNode.id) ?? [],
              canAdd: Boolean(plan.roadmap),
              onAdd: () => setAddToPlanNode(selectedNode),
              onAdjust: (item) => setSchedulePlanItem(item),
              onStart: startPlanItem,
              onOpenPlan: openPlanPanel,
            }
          : undefined
      }
      onStopEditing={() => {
        if (selectedNode)
          setNodeDraft({
            label: selectedNode.label,
            description: selectedNode.description,
            targetWeight: selectedNode.target_weight,
          });
        setEditingNode(false);
      }}
      relations={selectedNodeRelations}
      saving={updateNode.isPending}
      statusLabel={selectedLearningStatus?.label}
      statusId={selectedLearningStatus?.id}
      typeLabel={
        selectedNode
          ? resolveNodeTypeProfile(selectedNode.node_type, {
              root: selectedNode.node_type === "root",
            }).label
          : undefined
      }
      editing={editingNode && editMode}
    />
  );

  const planInspector = (
    <GraphPlanInspector
      busy={plan.scheduling || plan.adding}
      controller={plan}
      onClose={closePlanPanel}
      onLocateNode={locatePlanNode}
      onStartLearn={startPlanItem}
      onStartPractice={startPlanItem}
      onTogglePath={setShowPlanPath}
      showPath={showPlanPath}
    />
  );
  const planButtonLabel =
    plan.state === "no-goal"
      ? translateUi("学习计划", "Learning plan")
      : plan.state === "empty"
        ? "生成学习计划"
        : plan.state === "ready"
          ? `学习计划 · ${plan.model.days.length} 天`
          : translateUi("学习计划", "Learning plan");

  return (
    <PageFrame className="graph-library-page graph-workbench-page">
      <Sheet onOpenChange={setLibraryOpen} open={libraryOpen}>
        <SheetContent className="graph-library-sheet overflow-y-auto sm:max-w-xl">
          <SheetTitle className="sr-only">{translateUi("图谱书架", "Graph library")}</SheetTitle>
          <div className="p-5 pt-12">
            <GraphBookshelf
              books={books}
              onDelete={(book) => void requestGoalDeletion(book)}
              onOpen={(book) => {
                openBook(book);
                setLibraryOpen(false);
              }}
              onReview={reviewBook}
              onStartGoal={startGoalClarification}
              onStartLearning={startBookLearning}
              selectedId={selectedBook?.id}
            />
          </div>
        </SheetContent>
      </Sheet>
      <DeleteImpactDialog
        confirmLabel={
          goalPendingDeletion?.graphId ? "删除目标与图谱" : "删除学习目标"
        }
        error={goalDeleteError}
        impact={goalDeleteImpact}
        isConfirming={goalDeleteConfirming}
        isLoading={goalDeleteLoading}
        objectLabel={goalPendingDeletion?.title ?? "学习目标"}
        onConfirm={confirmGoalDeletion}
        onOpenChange={(open) => {
          if (!open && !goalDeleteConfirming) closeGoalDeleteDialog();
        }}
        open={Boolean(goalPendingDeletion)}
        title={
          goalPendingDeletion
            ? goalPendingDeletion.graphId
              ? `永久删除「${goalPendingDeletion.title}」及其图谱？`
              : `永久删除学习目标「${goalPendingDeletion.title}」？`
            : undefined
        }
      />
      <section className="graph-workbench-canvas" aria-label="图谱工作台画布" data-narrow-review={narrowReview || undefined}>
        <header className="graph-workbench-canvas__header">
          <div className="graph-workbench-heading">
            <div className="graph-workbench-heading__title">
              <Select
                onValueChange={(bookId) => {
                  const book = books.find((item) => item.id === bookId);
                  if (book) openBook(book);
                }}
                value={selectedBook?.id}
              >
                <SelectTrigger
                  aria-label="选择学习图谱"
                  className="graph-workbench-book-select"
                >
                  <Network className="size-4" />
                  <SelectValue placeholder="选择学习图谱">
                    {selectedBook?.title ?? "选择学习图谱"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {books.map((book) => (
                    <SelectItem key={book.id} value={book.id}>
                      {book.title} · {book.status}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {activeGraph ? (
                <span
                  className={cn(
                    "graph-status-pill",
                    activeGraph.status === "published"
                      ? "is-live"
                      : activeGraph.status === "candidate"
                        ? "is-candidate"
                        : "is-draft",
                  )}
                >
                  {activeGraph.status === "published"
                    ? translateUi("正在学习", "Learning")
                    : activeGraph.status === "candidate"
                      ? "待审核"
                      : translateUi("草稿", "Draft")}
                </span>
              ) : null}
            </div>
            <div className="graph-workbench-heading__meta">
              {selectedBook?.isGoalBook ? (
                <span>完成目标澄清后生成图谱。</span>
              ) : activeGraph ? (
                <>
                  <span className="graph-workbench-heading__stats">
                    {activeGraph.nodes.length} 个节点 · 已学习{" "}
                    {learningProgress.percent}%
                  </span>
                  <Progress
                    aria-label={`已学习 ${learningProgress.percent}%`}
                    className="graph-workbench-heading__progress"
                    value={learningProgress.percent}
                  />
                  <span className="graph-workbench-heading__hint">
                    点击节点查看详情，或直接从节点开始学习
                  </span>
                </>
              ) : (
                <span>选择图谱后开始学习。</span>
              )}
            </div>
          </div>
          <div className="flex max-w-full flex-wrap items-center gap-2">
            {activeGraph && <Button size={narrowReview ? 'icon-sm' : 'sm'} variant={knowledgeOpen ? 'secondary' : 'outline'}
              aria-label={narrowReview ? '收起审阅' : undefined}
              title={knowledgeOpen ? '收起审阅' : '发现跨章节联系'} onClick={() => knowledgePanel(knowledgeOpen ? undefined : 'discover')}>
              {narrowReview ? <X /> : <><BookOpenCheck className="size-4" />{knowledgeOpen ? '收起审阅' : '发现联系'}</>}</Button>}
            {!narrowReview && <>{activeGraph ? (
              <Button
                aria-pressed={planPanelOpen}
                onClick={() =>
                  planPanelOpen ? closePlanPanel() : openPlanPanel()
                }
                size="sm"
                title="学习计划：图谱上的时间与行动安排"
                variant={planPanelOpen ? "secondary" : "outline"}
              >
                <CalendarDays className="size-4" />
                {planButtonLabel}
              </Button>
            ) : null}
            <Button
              onClick={returnToBookshelf}
              size="sm"
              title="返回图谱书架"
              variant="outline"
            >
              <BookOpen className="size-4" />
              书架
            </Button>
            <GraphImportButton />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button aria-label="更多图谱操作" size="icon-sm" variant="outline">
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                {activeGraph ? <DropdownMenuItem onSelect={() => {
                  void getGraph(activeGraph.id).then(latest => exportGraphArchive([latest], latest.title)).catch(error => toast.error(error));
                }}>
                  <Download className="size-4" />导出图谱（JSON）
                </DropdownMenuItem> : null}
                {activeGraph && !selectedBook?.isGoalBook ? (
                  <DropdownMenuItem
                    onSelect={() => startBookLearning(books.find((book) => book.graphId === activeGraph.id) ?? {
                      id: `graph-${activeGraph.id}`,
                      goalId: activeGraph.goal_id,
                      graphId: activeGraph.id,
                      title: activeGraph.title,
                      summary: "",
                      status: activeGraph.status,
                      progress: "",
                      icon: Database,
                      isGoalBook: false,
                      needsReview: false,
                      masteryProgress: 0,
                      cover: defaultGraphCover,
                    })}
                  >
                    <BookOpen className="size-4" />
                    开始学习此图谱
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem onSelect={() => navigate(`${base}/capabilities`)}>
                  <Brain className="size-4" />
                  能力成长视图
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={returnToBookshelf}>
                  <BookOpen className="size-4" />
                  返回图谱书架
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setLibraryOpen(true)}>
                  <LayoutGrid className="size-4" />
                  快速切换图谱
                </DropdownMenuItem>
                {activeGraph?.status === "candidate" ? (
                  <DropdownMenuItem
                    onSelect={() =>
                      reviewGraph(activeGraph.goal_id, activeGraph.id)
                    }
                  >
                    <ShieldCheck className="size-4" />
                    审核待发布图谱
                  </DropdownMenuItem>
                ) : null}
                {activeGraph && !selectedBook?.isGoalBook ? (
                  <DropdownMenuItem onSelect={() => setGraphReviewOpen(true)}>
                    <GitCompareArrows className="size-4" />
                    合并与修订
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem onSelect={startGoalClarification}>
                  <BookPlus className="size-4" />
                  新建学习意向
                </DropdownMenuItem>
                {selectedBook ? <DropdownMenuSeparator /> : null}
                {selectedBook ? (
                  <DropdownMenuItem
                    onSelect={() => void requestGoalDeletion(selectedBook)}
                    variant="destructive"
                  >
                    <Trash2 className="size-4" />
                    删除目标与图谱
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
            {selectedBook?.isGoalBook ? (
              <Button onClick={startGoalClarification} size="sm">
                <Sparkles className="size-4" />
                继续澄清
              </Button>
            ) : activeGraph?.status === "candidate" ? (
              <Button
                onClick={() => reviewGraph(activeGraph.goal_id, activeGraph.id)}
                size="sm"
              >
                <ShieldCheck className="size-4" />
                去审核
              </Button>
            ) : null}</>}
          </div>
        </header>
        {reviewing && activeGraph && <DraftPanel key={reviewId} review={review} compact />}
        {reviewing && staleOverlay && <div role="alert" className="flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300">
          当前原图与草案版本不匹配
          <Button size="xs" variant="outline" disabled={review.pending || graph.isFetching || openedGraph.isFetching} onClick={() => {
            review.refresh();
            void (activeGraphId === graphId ? graph : openedGraph).refetch();
          }}>重新读取</Button>
        </div>}
        {selectedBook?.isGoalBook ? (
          <div className="graph-workbench-canvas__empty">
            <CircleDot className="size-5" />
            <div>
              <strong>等待目标意向补全</strong>
              <p>
                {selectedBook.summary ||
                  "告诉 AI 你想学什么，它会逐步生成可学习的知识层级。"}
              </p>
            </div>
            <Button onClick={startGoalClarification} size="sm">
              <Sparkles className="size-4" />
              继续澄清
            </Button>
          </div>
        ) : openedGraph.isPending && activeGraphId !== graphId ? (
          <LoadingState label="正在打开选中的图谱…" />
        ) : openedGraph.isError && activeGraphId !== graphId ? (
          <ErrorState
            message={openedGraph.error.message}
            onRetry={() => void openedGraph.refetch()}
          />
        ) : activeGraph ? (
          <div
            className={cn(
              "graph-workbench-canvas__body",
              (discovering || showDraftInspector) && !dockedInspector && 'graph-knowledge-stacked',
              dockedInspector && (showDraftInspector || (!reviewing && (discovering || planPanelOpen || (inspectorOpen && selectedNode))))
                ? "graph-workbench-canvas__body--inspector"
                : "graph-workbench-canvas__body--full",
            )}
          >
            <div className="graph-workbench-canvas__main">
              <div className="graph-workbench-controls" aria-label="图谱视图控制">
                <div className="graph-workbench-search">
                  <Search className="size-3.5" />
                  <Input
                    aria-label={translateUi("搜索图谱节点", "Search graph nodes")}
                    onBlur={() =>
                      window.setTimeout(() => setSearchOpen(false), 140)
                    }
                    onChange={(event) => {
                      setNodeSearch(event.target.value);
                      setSearchCursor(0);
                      setSearchOpen(true);
                    }}
                    onFocus={() => setSearchOpen(true)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        setNodeSearch("");
                        setSearchOpen(false);
                        return;
                      }
                      if (event.key === "Enter" && searchMatches.length) {
                        const match =
                          searchMatches[
                            Math.min(searchCursor, searchMatches.length - 1)
                          ];
                        setSearchCursor(
                          (current) => (current + 1) % searchMatches.length,
                        );
                        if (match) jumpToNode(match.id);
                      }
                    }}
                    placeholder="搜索节点或定义"
                    value={nodeSearch}
                  />
                  {searchOpen && nodeSearch.trim() ? (
                    <div
                      aria-label={translateUi("搜索结果", "Search results")}
                      className="graph-search-results"
                      role="listbox"
                    >
                      {searchMatches.length ? (
                        <>
                          <p className="graph-search-results__count">
                             找到 {searchMatches.length} 个节点 · Enter 逐个定位
                          </p>
                          <div className="graph-search-results__list">
                            {searchMatches.slice(0, 8).map((match) => {
                              const view = nodeStatusViews.get(match.id);
                              return (
                                <button
                                  className="graph-search-result"
                                  key={match.id}
                                  onClick={() => jumpToNode(match.id)}
                                  type="button"
                                >
                                  <span className="graph-search-result__label">
                                    {match.label}
                                  </span>
                                  <span className="graph-search-result__meta">
                                    <NodeTypeChip
                                      typeId={
                                        view?.typeId ??
                                        resolveNodeTypeProfile(match.node_type, {
                                          root: match.node_type === "root",
                                        }).id
                                      }
                                    />
                                    <span
                                      className={cn(
                                        "graph-search-result__status",
                                        `is-${view?.statusId ?? "unlearned"}`,
                                      )}
                                    >
                                      {view?.statusLabel ?? "未学习"}
                                    </span>
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                          {searchMatches.length > 8 ? (
                            <p className="graph-search-results__more">
                              还有 {searchMatches.length - 8} 个结果，继续输入可缩小范围
                            </p>
                          ) : null}
                        </>
                      ) : (
                        <p className="graph-search-results__empty">
                          {translateUi("没有匹配的节点", "No matching nodes")}
                        </p>
                      )}
                    </div>
                  ) : null}
                </div>
                <Select
                  onValueChange={setNodeStateFilter}
                  value={nodeStateFilter}
                >
                  <SelectTrigger aria-label="筛选节点状态" className="w-32">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部状态</SelectItem>
                    <SelectItem value="unlearned">未学习</SelectItem>
                    <SelectItem value="learning">学习中</SelectItem>
                    <SelectItem value="mastered">已掌握</SelectItem>
                    <SelectItem value="due">{translateUi("待复习", "Review due")}</SelectItem>
                    <SelectItem value="locked">{translateUi("未解锁", "Locked")}</SelectItem>
                    <SelectItem value="focused">重点节点</SelectItem>
                  </SelectContent>
                </Select>
                <div
                  aria-label="展开层级"
                  className="graph-depth-control"
                  role="group"
                >
                  <Button
                    aria-label="减少展开层级"
                    disabled={effectiveDepthLimit <= 0}
                    onClick={() =>
                      setDepthLimit(Math.max(0, effectiveDepthLimit - 1))
                    }
                    size="icon-xs"
                    title="收起一层"
                    variant="ghost"
                  >
                    <Minus />
                  </Button>
                  <span title="当前展开的图谱层级">
                    <Layers className="size-3" />
                    L{effectiveDepthLimit}/{maximumDepth}
                  </span>
                  <Button
                    aria-label="增加展开层级"
                    disabled={effectiveDepthLimit >= maximumDepth}
                    onClick={() =>
                      setDepthLimit(
                        Math.min(maximumDepth, effectiveDepthLimit + 1),
                      )
                    }
                    size="icon-xs"
                    title="展开一层"
                    variant="ghost"
                  >
                    <Plus />
                  </Button>
                </div>
                <Button
                  aria-pressed={editMode}
                  className="graph-toolbar-label"
                  onClick={() => {
                    const next = !editMode;
                    setEditMode(next);
                    if (!next) setEditingNode(false);
                    else if (selectedNode) {
                      setInspectorOpen(true);
                      setEditingNode(true);
                    }
                  }}
                  size="sm"
                  title={editMode ? "退出编辑模式" : "进入编辑模式，手动修订节点"}
                  variant={editMode ? "secondary" : "outline"}
                >
                  <Pencil className="size-3.5" />
                  <span>{editMode ? "编辑中" : "编辑模式"}</span>
                </Button>
                <Button
                  aria-label={multiSelect ? translateUi("退出多选", "Exit selection") : "进入多选"}
                  aria-pressed={multiSelect}
                  onClick={() => {
                    const nextMultiSelect = !multiSelect;
                    setMultiSelect(nextMultiSelect);
                    setSelectedNodeIds(
                      nextMultiSelect
                        ? selectedNode && selectedNode.node_type !== "root"
                          ? [selectedNode.id]
                          : []
                        : selectedNode
                          ? [selectedNode.id]
                          : [],
                    );
                  }}
                  size="icon-sm"
                  title={multiSelect ? translateUi("退出多选", "Exit selection") : "多选多个节点做联合学习"}
                  variant={multiSelect ? "secondary" : "outline"}
                >
                  <MousePointer2 className="size-3.5" />
                </Button>
              </div>
              <div className="graph-workbench-canvas__graph">
                {!reviewing && activeGraph.nodes.length === 1 &&
                !nodeSearch.trim() &&
                nodeStateFilter === "all" &&
                nodeTypeFilter === "all" ? (
                  <div className="graph-single-node" role="status">
                    <CircleDot className="size-6" />
                    <div>
                      <strong>当前图谱只有根节点</strong>
                      <p>
                        继续学习可形成新的对话证据；图谱结构变更仍需通过正式修订审核。
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        onClick={() => setGraphReviewOpen(true)}
                        size="sm"
                        variant="outline"
                      >
                        <GitCompareArrows className="size-4" />
                        审核图谱修订
                      </Button>
                      <Button
                        onClick={() => setInspectorOpen(true)}
                        size="sm"
                        variant="ghost"
                      >
                        查看根节点
                      </Button>
                    </div>
                  </div>
                ) : filteredWorkbenchGraph?.nodes.length ? (
                  <KnowledgeGraph
                    key={activeGraphId}
                    allowLayoutSwitch={false}
                    currentId={currentLearningId}
                    highlightNeighborhood={!reviewing}
                    edges={filteredWorkbenchGraph.edges}
                    initialFit={!reviewing && openingNodeId && filteredWorkbenchGraph.nodes.some((node) => node.id === openingNodeId) ? "focus" : "view"}
                    initialFocusId={openingNodeId}
                    layout="tree"
                    matchIds={searchMatchIds}
                    multiple={multiSelect}
                    nodes={filteredWorkbenchGraph.nodes}
                    maxDepth={narrowReview ? undefined : effectiveDepthLimit}
                    planEdges={planPathEdges}
                    draftOverlay={reviewing && !staleOverlay ? review.draft?.overlay : null}
                    comparison={review.comparison}
                    minimumZoom={narrowReview ? 0.12 : undefined}
                    narrowDraftView={narrowReview}
                    toolbarMode={narrowReview ? 'minimal' : 'full'}
                    selectedChange={review.selected}
                    onSelectChange={review.inspectChange}
                    onCanvasApi={handleCanvasApi}
                    onSelect={selectWorkbenchNode}
                    onOpenExplore={(node) => { selectWorkbenchNode(node); setExplorePanelOpen(true); }}
                    onSelectionChange={updateWorkbenchSelection}
                    onStudy={studyFromNode}
                    selectedId={selectedNode?.id}
                    selectedIds={selectedNodeIds}
                    showHeading={false}
                    showZoomControls
                    title={activeGraph.title}
                    legend={<GraphTypeFilter counts={nodeTypeCounts} value={nodeTypeFilter} onChange={setNodeTypeFilter} />}
                  />
                ) : (
                  <div className="graph-workbench-filter-empty" role="status">
                    <Search className="size-5" />
                    <strong>{translateUi("没有匹配的节点", "No matching nodes")}</strong>
                    <p>调整关键词、状态或类型筛选后重试。</p>
                    <Button
                      onClick={() => {
                        setNodeSearch("");
                        setNodeStateFilter("all");
                        setNodeTypeFilter("all");
                      }}
                      size="xs"
                      variant="outline"
                    >
                      清除筛选
                    </Button>
                  </div>
                )}
                {multiSelect ? (
                  <div
                    className="graph-multi-action graph-multi-action--floating"
                    role="status"
                  >
                    <div>
                      <MousePointer2 className="size-4" />
                      <span>已选择 {selectedNodeIds.length}/8 个节点</span>
                    </div>
                    <Button
                      disabled={selectedNodeIds.length === 0 || batchAddNodesToPlan.isPending}
                      onClick={() => {
                        const picked = (effectiveGraph?.nodes ?? []).filter((node) =>
                          selectedNodeIds.includes(node.id),
                        );
                        if (picked.length) batchAddNodesToPlan.mutate(picked);
                      }}
                      size="sm"
                      variant="outline"
                    >
                      <CalendarClock className="size-4" />
                      加入计划
                    </Button>
                    <Button
                      disabled={selectedNodeIds.length < 2}
                      onClick={openJointStudy}
                      size="sm"
                    >
                      <ListTree className="size-4" />
                      联合学习
                    </Button>
                    <Button
                      aria-label="退出节点多选"
                      onClick={exitCanvasMultiSelect}
                      size="xs"
                      variant="ghost"
                    >
                      退出
                    </Button>
                  </div>
                ) : null}
              </div>
            </div>
            {showDraftInspector ? <aside className="graph-workbench-inspector graph-knowledge-inspector" aria-label="图谱变更明细">
              <DraftInspector review={review} />
            </aside> : discovering && !reviewing ? <aside className="graph-workbench-inspector graph-knowledge-inspector" aria-label="发现联系">
              <KnowledgeScanPanel key={activeGraphId} workspace={workspaceId} graph={activeGraphId} nodes={activeGraph.nodes}
                selection={multiSelect ? selectedNodeIds : []} onReview={knowledgePanel} onClose={() => knowledgePanel()} />
            </aside> : !reviewing && dockedInspector &&
            (planPanelOpen || (inspectorOpen && selectedNode)) ? (
              <aside
                aria-label={planPanelOpen ? translateUi("学习计划", "Learning plan") : "节点详情"}
                className={cn(
                  "graph-workbench-inspector",
                  planPanelOpen && "graph-workbench-inspector--plan",
                )}
              >
                {planPanelOpen ? planInspector : nodeInspector}
              </aside>
            ) : null}
          </div>
        ) : (
          <div className="graph-workbench-canvas__empty">
            <BookOpen className="size-5" />
            <div>
              <strong>还没有可打开的图谱</strong>
              <p>从书架新建学习意向，AI 会把目标转化为可学习的知识结构。</p>
            </div>
            <Button onClick={startGoalClarification} size="sm">
              <Sparkles className="size-4" />
              新建学习意向
            </Button>
          </div>
        )}
      </section>
      {!dockedInspector && !knowledgeOpen ? (
        <>
          <Sheet
            onOpenChange={(open) => {
              setInspectorOpen(open);
              if (open) setInspectorMode("node");
            }}
            open={!planPanelOpen && inspectorOpen && Boolean(selectedNode)}
          >
            <SheetContent className="graph-node-sheet overflow-y-auto sm:max-w-[360px]">
              <SheetTitle className="sr-only">节点详情</SheetTitle>
              <div className="p-5 pt-12">{nodeInspector}</div>
            </SheetContent>
          </Sheet>
          <Sheet
            onOpenChange={(open) => {
              if (!open) closePlanPanel();
            }}
            open={planPanelOpen}
          >
            <SheetContent className="graph-node-sheet overflow-y-auto sm:max-w-[400px]">
              <SheetTitle className="sr-only">{translateUi("学习计划", "Learning plan")}</SheetTitle>
              <div className="p-5 pt-12">{planInspector}</div>
            </SheetContent>
          </Sheet>
        </>
      ) : null}
      {addToPlanNode ? (
        <AddToPlanDialog
          plan={plan}
          model={plan.model}
          node={addToPlanNode}
          onClose={() => setAddToPlanNode(undefined)}
          onSubmit={(payload) => {
            void plan
              .addNode({
                nodeId: addToPlanNode.id,
                dayIndex: payload.dayIndex,
                durationMinutes: payload.durationMinutes,
                rationale: payload.rationale,
              })
              .then(() => {
                setAddToPlanNode(undefined);
                openPlanPanel();
              })
              .catch(() => undefined);
          }}
          pending={plan.adding}
          suggestion={suggestPlanSlot(plan.model, {
            blockedByPrerequisite: blockedNodeIds.has(addToPlanNode.id),
          })}
        />
      ) : null}
      {schedulePlanItem && plan.roadmap ? (
        <PlanScheduleDialog
          item={schedulePlanItem}
          model={plan.model}
          onClose={() => setSchedulePlanItem(undefined)}
          onSubmit={(payload) => {
            void plan
              .scheduleItem(schedulePlanItem, payload)
              .then(() => setSchedulePlanItem(undefined))
              .catch(() => undefined);
          }}
          pending={plan.scheduling}
        />
      ) : null}
      {activeGraph ? (
        <GraphReviewDialog
          graph={activeGraph}
          onOpenChange={setGraphReviewOpen}
          open={graphReviewOpen}
          workspaceId={workspaceId}
        />
      ) : null}
    </PageFrame>
  );
}
