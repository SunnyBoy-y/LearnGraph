import { tx as translateUi, useI18n as useUiLocale, getLocale as uiLocale } from '@/lib/i18n';
import { Textarea } from "@/components/ui/textarea";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { lazy, Suspense } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useParams } from "react-router-dom";
import {
  BadgeCheck,
  ChevronRight,
  CircleDot,
  Focus,
  GraduationCap,
  LoaderCircle,
  MessageSquareText,
  MoreHorizontal,
  Network,
  Pencil,
  Play,
  Save,
  Search,
  Split,
  X,
} from "lucide-react";
import { toast } from '@/lib/notifications';
import { Button } from "@/components/ui/button";
import { WorkspaceTabs } from "@/features/chat/workspace-tabs";
import { type SidebarProject } from "./session-sidebar-model";
import { graphVisit, rememberGraphVisit } from "@/lib/graph-folder-navigation";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { workspaceQueryKey } from "@/lib/query-keys";
import { RelationEvidence } from '@/features/graph/relation-evidence';
import { DraftInspector, RailDraftControls, useRailDraft } from '@/features/graph/draft-review';
import { useSessionGraphBinding } from "@/lib/session-graph-binding";
import { NotesLibrary } from "@/features/notes/notes";
import { type SelectionExplanationOpenDetail } from "@/features/chat/selection-explanation";
import type { KnowledgeNode, KnowledgeGraphCanvasApi } from "@/components/graph/knowledge-graph";
import { findCurrentLearningNode, rememberLastLearnedNode } from "@/lib/current-learning-node";
import { NodeExploreChain } from "@/components/graph/node-explore";
import {
  getGraph,
  getMastery,
  listGraphs,
  listNodeQuestions,
  listSettings,
  updateGraphNode,
} from "@/api";
import { isVoiceDebugPanelEnabled } from "@/lib/workspace-settings";
import type { Session } from "@/types/sessions";
import type { Graph, GraphSummary } from "@/types/graphs";
import { type GoalGraphPreview, pickDefaultLearningNode } from "./workspace-graph-state";

// F1-1: keep @xyflow/react out of the first-screen entry chunk. KnowledgeGraph
// is a named export, so map it to the default shape React.lazy requires.
const KnowledgeGraph = lazy(() =>
  import("@/components/graph/knowledge-graph").then((module) => ({
    default: module.KnowledgeGraph,
  })),
);
const SessionFilePreviewRail = lazy(() => import("@/features/chat/right-rail-panels").then(module => ({ default: module.SessionFilePreviewRail })));
const VoiceLatencyRail = lazy(() => import("@/features/voice/voice-debug-panel").then(module => ({ default: module.VoiceLatencyRail })));

export function ChatGraphRail({
  railVisible,
  draftFilesProjectId,
  autoOpenProjectFiles = false,
  onBack,
  selectionExplanation,
  onCloseExplanation,
  creationParentSessionId,
  project,
  session,
  sessionId,
  workspaceId,
}: {
  railVisible: boolean;
  draftFilesProjectId?: string;
  autoOpenProjectFiles?: boolean;
  onBack?: () => void;
  selectionExplanation?: SelectionExplanationOpenDetail | null;
  onCloseExplanation?: () => void;
  creationParentSessionId?: string;
  project?: SidebarProject;
  session?: Session;
  sessionId?: string;
  workspaceId: string;
}) {
  useUiLocale();
  const { binding: sessionBinding, boundNodeId } = useSessionGraphBinding(workspaceId, sessionId);
  const [bookshelfOpen, setBookshelfOpen] = useState(false);
  useEffect(() => {
    const opened = (event: Event) => {
      if ((event as CustomEvent<{ workspaceId: string }>).detail?.workspaceId === workspaceId) setBookshelfOpen(false);
    };
    window.addEventListener("learngraph:graph-folder-selected", opened);
    return () => window.removeEventListener("learngraph:graph-folder-selected", opened);
  }, [workspaceId]);
  useEffect(() => {
    setBookshelfOpen(false);
    if (session?.graph_id && sessionId && sessionId !== "new") {
      rememberGraphVisit(workspaceId, session.graph_id, sessionId);
      if (session.current_node_id) rememberGraphVisit(workspaceId, `${session.graph_id}/${session.current_node_id}`, sessionId);
    }
  }, [workspaceId, sessionId, session?.graph_id, session?.current_node_id]);
  const binding = sessionBinding ?? (!session && project?.graphId ? {
    graphId: project.graphId,
    graphTitle: project.graphTitle || project.title,
  } : undefined);

  const settings = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "settings"),
    queryFn: listSettings,
    staleTime: 30_000,
  });
  const voiceDebugEnabled = isVoiceDebugPanelEnabled(settings.data);

  const openGraph = (graph: GraphSummary) => {
    window.dispatchEvent(new CustomEvent("learngraph:open-learning-project", { detail: { graphId: graph.id, title: graph.title } }));
  };
  return <WorkspaceTabs key={workspaceId} workspaceId={workspaceId} sessionId={sessionId} session={session}
    projectId={draftFilesProjectId ?? session?.project_id ?? project?.id} projectTitle={project?.title}
    openProjectFiles={autoOpenProjectFiles}
    voiceEnabled={voiceDebugEnabled} settingsReady={settings.isSuccess} railVisible={railVisible} onBack={onBack}
    selection={selectionExplanation} selectionParentId={creationParentSessionId} onCloseSelection={onCloseExplanation}
    renderTool={(kind, openFile) => {
      if (kind === "files") return <Suspense fallback={<div role="status">{translateUi("正在打开会话文件…", "Opening conversation files…")}</div>}><SessionFilePreviewRail projectId={session?.project_id ?? project?.id ?? draftFilesProjectId} key={draftFilesProjectId} draftProjectId={draftFilesProjectId} sessionId={sessionId} workspaceId={workspaceId} onOpenFile={openFile} /></Suspense>;
      if (kind === "notes") return <NotesLibrary key={workspaceId} workspaceId={workspaceId} compact />;
      if (kind === "voice") return <Suspense fallback={null}><VoiceLatencyRail sessionId={sessionId} workspaceId={workspaceId} /></Suspense>;
      if (kind === "capability") return <CapabilityGraphRail workspaceId={workspaceId} />;
      return binding && !bookshelfOpen ? <BoundGraphRail graphId={binding.graphId} boundNodeId={boundNodeId ?? undefined} railVisible={railVisible} sessionId={sessionId} title={binding.graphTitle} folderTitle={project?.title} onSwitchGraph={() => setBookshelfOpen(true)} workspaceId={workspaceId} /> : <ProjectBookshelf onOpen={openGraph} onBack={binding ? () => setBookshelfOpen(false) : undefined} workspaceId={workspaceId} />;
    }} />;
}

function ProjectBookshelf({ onOpen, onBack, workspaceId }: {
  onOpen: (graph: GraphSummary) => void;
  onBack?: () => void;
  workspaceId: string;
}) {
  useUiLocale();
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const graphs = useQuery({ queryKey: workspaceQueryKey(workspaceId, "graphs"), queryFn: listGraphs, staleTime: 30_000 });
  const books = [...(graphs.data ?? [])].sort((a, b) =>
    (graphVisit(workspaceId, b.id)?.openedAt ?? 0) - (graphVisit(workspaceId, a.id)?.openedAt ?? 0)
    || a.title.localeCompare(b.title));
  const query = search.trim().toLocaleLowerCase();
  const matching = books.filter(graph => graph.title.toLocaleLowerCase().includes(query));
  const visible = query || showAll ? matching : matching.slice(0, 6);
  return <section aria-label={translateUi("图谱书架", "Graph library")} className="project-bookshelf chat-graph-rail__canvas">
    <div className="graph-rail-heading project-bookshelf__heading">
      <div className="project-bookshelf__identity"><strong>{translateUi("图谱书架", "Graph library")}</strong>{graphs.isSuccess ? <span>{books.length} {translateUi("个图谱", " graphs")}</span> : null}</div>
      {onBack ? <Button size="xs" variant="ghost" onClick={onBack}>{translateUi("返回当前学习", "Return to current learning")}</Button> : null}
    </div>
    <div className="project-bookshelf__search">
      <Search aria-hidden="true" />
      <Input aria-label={translateUi("搜索图谱", "Search graphs")} placeholder={translateUi("搜索图谱", "Search graphs")} value={search} onChange={event => setSearch(event.target.value)} />
      {search ? <Button aria-label={translateUi("清除图谱搜索", "Clear graph search")} size="icon-xs" variant="ghost" onClick={() => setSearch("")}><X aria-hidden="true" className="size-3.5" /></Button> : null}
    </div>
    {graphs.isPending ? <p className="project-bookshelf__message" role="status"><LoaderCircle aria-hidden="true" className="size-4 animate-spin" />{translateUi("正在读取图谱…", "Loading graph…")}</p> : null}
    {graphs.isError ? <div className="project-bookshelf__message" role="alert"><span>{translateUi("图谱读取失败", "Failed to load graph")}</span><Button size="xs" variant="outline" onClick={() => void graphs.refetch()}>{translateUi("重试", "Retry")}</Button></div> : null}
    <div className="project-bookshelf__list">
      {visible.map(graph => <button key={graph.id} onClick={() => onOpen(graph)} type="button" aria-label={translateUi("打开图谱文件夹 {v0}", "Open graph folder {v0}", { v0: String(graph.title) })}>
        <span aria-hidden="true" className="project-bookshelf__icon"><Network /></span>
        <span className="project-bookshelf__content"><strong title={graph.title}>{graph.title}</strong><small>{graph.status === "published" ? translateUi("已发布", "Published") : translateUi("候选图谱", "Candidate graph")}</small></span>
        <ChevronRight aria-hidden="true" className="project-bookshelf__chevron size-3.5" />
      </button>)}
    </div>
    {!graphs.isPending && !graphs.isError && !visible.length ? <p className="project-bookshelf__message" role="status">{query ? translateUi("没有匹配的图谱，试试其他关键词", "No matching graphs. Try other keywords") : translateUi("暂无图谱", "No graphs yet")}</p> : null}
    {!query && matching.length > 6 ? <Button className="project-bookshelf__more" aria-expanded={showAll} size="xs" variant="ghost" onClick={() => setShowAll(value => !value)}>{showAll ? translateUi("收起列表", "Collapse list") : translateUi("查看全部 {v0} 个图谱", "View all {v0} graphs", { v0: String(matching.length) })}</Button> : null}
  </section>;
}

function toRailKnowledgeGraph(
  graph: Graph,
  exploreCounts: Record<string, number> = {},
): {
  nodes: KnowledgeNode[];
  edges: Array<{
    id: string;
    source: string;
    target: string;
    label: string;
    type: "smoothstep";
  }>;
} {
  // Prefer contains as the teaching hierarchy (same as graph workbench).
  const containedNodeIds = new Set(
    graph.edges
      .filter((edge) => edge.relation === "contains")
      .map((edge) => edge.target_node_id),
  );
  const fallbackTargets = new Set(graph.edges.map((edge) => edge.target_node_id));
  const hasDeclaredRoot = graph.nodes.some((node) => node.node_type === "root");
  return {
    nodes: graph.nodes.map((node, index) => ({
      id: node.id,
      type: "knowledge",
      position: {
        x: 100 + Math.floor(index / 3) * 220,
        y: 90 + (index % 3) * 120,
      },
      data: {
        label: node.label,
        description: node.description,
        stars: node.mastery_stars,
      achievementScore: node.achievement_score,
        state: node.retrieval_state,
        evidence: node.evidence_state,
        focused: node.attention_state === "focused",
        nodeType: node.node_type,
        targetWeight: node.target_weight,
        exploreCount: exploreCounts[node.id] ?? 0,
        mastered: node.attention_state === "mastered",
        root:
          node.node_type === "root" ||
          (!hasDeclaredRoot &&
            !(containedNodeIds.size
              ? containedNodeIds.has(node.id)
              : fallbackTargets.has(node.id))),
      },
    })),
    edges: graph.edges.map((edge) => ({
      id: edge.id,
      source: edge.source_node_id,
      target: edge.target_node_id,
      label: edge.relation,
      type: "smoothstep" as const,
      data: { relation: edge.relation },
    })),
  };
}

export function BoundGraphRail({
  boundNodeId,
  graphId,
  folderTitle,
  onSwitchGraph,
  railVisible,
  selectedNodeId: requestedNodeId,
  sessionId,
  title,
  workspaceId,
}: {
  boundNodeId?: string;
  graphId: string;
  folderTitle?: string;
  onSwitchGraph?: () => void;
  railVisible: boolean;
  selectedNodeId?: string;
  sessionId?: string;
  title: string;
  workspaceId: string;
}) {
  useUiLocale();
  const queryClient = useQueryClient();
  const graphQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graph", graphId),
    queryFn: () => getGraph(graphId),
    staleTime: 30_000,
    enabled: Boolean(graphId),
  });
  const [selectedNodeId, setSelectedNodeId] = useState<string>();
  const [nodeSearch, setNodeSearch] = useState("");
  const canvasApi = useRef<KnowledgeGraphCanvasApi | null>(null);
  const receiveCanvasApi = useCallback((api: KnowledgeGraphCanvasApi) => { canvasApi.current = api; }, []);
  const [editing, setEditing] = useState(false);
  const draftRef = useRef({ label: "", description: "" });
  const [explorePanelOpen, setExplorePanelOpen] = useState(false);
  const [validation, setValidation] = useState<{
    errors: string[];
    suggestions: string[];
  }>();

  const graph = graphQuery.data;
  const rail = useRailDraft(workspaceId, sessionId, graphId, graph?.revision, railVisible && !editing && !graphQuery.isError);
  const currentNode = graph ? findCurrentLearningNode(graph, boundNodeId) : undefined;
  const requestedNode = graph?.nodes.find((node) => node.id === requestedNodeId);
  const openingNode = requestedNode ?? currentNode;
  const openingNodeId = openingNode?.id;

  useEffect(() => {
    setSelectedNodeId(openingNodeId);
    setNodeSearch("");
    setEditing(false);
    setExplorePanelOpen(false);
    setValidation(undefined);
  }, [graphId, openingNodeId, railVisible, sessionId]);

  const selectedNode =
    graph?.nodes.find((node) => node.id === selectedNodeId) ??
    openingNode ??
    (graph ? pickDefaultLearningNode(graph) : undefined);
  const effectiveNodeId = selectedNode?.id;
  const questionsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "node-questions", graphId, effectiveNodeId),
    queryFn: () => listNodeQuestions(graphId, effectiveNodeId!),
    staleTime: 30_000,
    enabled: Boolean(effectiveNodeId),
    refetchOnWindowFocus: true,
  });
  // Accumulate explore counts as the user selects different cards so
  // previously visited nodes keep "深入 ×N" instead of flipping back to 未深入.
  const [exploreCounts, setExploreCounts] = useState<Record<string, number>>(
    {},
  );
  useEffect(() => {
    if (!effectiveNodeId || questionsQuery.data === undefined) return;
    const next = questionsQuery.data.length;
    setExploreCounts((current) =>
      current[effectiveNodeId] === next
        ? current
        : { ...current, [effectiveNodeId]: next },
    );
  }, [effectiveNodeId, questionsQuery.data]);
  // Keep every branch in the rail; selection only controls the inspector.
  const railGraph = useMemo(
    () => (graph ? toRailKnowledgeGraph(graph, exploreCounts) : undefined),
    [exploreCounts, graph],
  );
  const searchMatches = useMemo(() => nodeSearch.trim() ? graph?.nodes.filter(node =>
    node.label.toLocaleLowerCase().includes(nodeSearch.trim().toLocaleLowerCase())) ?? [] : [], [graph, nodeSearch]);
  // Same query key as chat completion invalidation so "未深入" flips live.
  const questions = questionsQuery.data ?? [];

  useEffect(() => {
    if (!selectedNode) return;
    draftRef.current = {
      label: selectedNode.label,
      description: selectedNode.description,
    };
  }, [selectedNode]);

  const update = useMutation({
    mutationFn: ({
      nodeId,
      label,
      description,
    }: {
      nodeId: string;
      label: string;
      description: string;
    }) =>
      updateGraphNode(graphId, nodeId, {
        expected_revision: graph?.revision,
        label,
        description,
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData<Graph>(workspaceQueryKey(workspaceId, "graph", graphId), (current) =>
        current
          ? {
              ...current,
              nodes: current.nodes.map((node) =>
                node.id === updated.id ? { ...node, ...updated } : node,
              ),
            }
          : current,
      );
      setEditing(false);
      setValidation(undefined);
      toast.success(translateUi("图谱节点已更新", "Graph node updated"));
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graph", graphId) });
    },
    onError: (error) => {
      toast.error(error);
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graph", graphId) });
    },
  });
  const focus = useMutation({
    mutationFn: (nodeId: string) =>
      updateGraphNode(graphId, nodeId, { attention_state: "focused" }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graph", graphId) });
      toast.success(translateUi("已设为重点节点", "Marked as focus node"));
    },
    onError: (error) => toast.error(error),
  });
  const masteryMark = useMutation({
    mutationFn: ({
      nodeId,
      mastered,
    }: {
      nodeId: string;
      mastered: boolean;
    }) =>
      updateGraphNode(graphId, nodeId, {
        attention_state: mastered ? "mastered" : "normal",
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData<Graph>(workspaceQueryKey(workspaceId, "graph", graphId), (current) =>
        current
          ? {
              ...current,
              nodes: current.nodes.map((node) =>
                node.id === updated.id ? { ...node, ...updated } : node,
              ),
            }
          : current,
      );
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "graph", graphId) });
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "mastery") });
      toast.success(
        updated.attention_state === "mastered"
          ? translateUi("已标记为已掌握，将出现在能力成长图谱", "Marked as mastered and added to the growth graph")
          : translateUi("已取消已掌握标记", "Mastery mark removed"),
      );
    },
    onError: (error) => toast.error(error),
  });

  function startEditing() {
    if (!selectedNode) return;
    setEditing(true);
    setValidation(undefined);
  }

  function openExploreHistory(nodeId: string) {
    setSelectedNodeId(nodeId);
    setEditing(false);
    setExplorePanelOpen(true);
  }

  function assessDraft() {
    if (!selectedNode || !graph)
      return { errors: [translateUi("请选择一个节点。", "Select a node.")], suggestions: [] };
    const label = draftRef.current.label.trim();
    const description = draftRef.current.description.trim();
    const errors: string[] = [];
    const suggestions: string[] = [];
    if (label.length < 2) errors.push(translateUi("节点名称至少需要 2 个字符。", "Node names need at least 2 characters."));
    if (label.length > 32)
      suggestions.push(translateUi("建议将节点名称控制在 32 个字符以内，便于在树中扫描。", "Keep node names within 32 characters for easy scanning."));
    if (!description)
      suggestions.push(translateUi("建议补充一句定义或学习边界，AI 会据此组织追问。", "Add a definition or learning scope to help AI organize follow-up questions."));
    if (
      graph.nodes.some(
        (node) => node.id !== selectedNode.id && node.label.trim() === label,
      )
    )
      errors.push(translateUi("同一图谱中不能存在同名节点。", "Node names must be unique within a graph."));
    return { errors, suggestions };
  }

  function save(force = false) {
    if (!selectedNode || !graph) return;
    const next = assessDraft();
    setValidation(next);
    if (next.errors.length || (next.suggestions.length && !force)) return;
    const payload = {
      label: draftRef.current.label.trim(),
      description: draftRef.current.description.trim(),
    };
    update.mutate({ nodeId: selectedNode.id, ...payload });
  }

  if (graphQuery.isPending)
    return (
      <div className="chat-graph-rail__canvas grid place-items-center text-xs text-muted-foreground">
        {translateUi("正在读取会话图谱…", "Loading conversation graph…")}
      </div>
    );
  if (graphQuery.isError || !graph || !railGraph)
    return (
      <div className="chat-graph-rail__canvas grid place-items-center px-4 text-center text-xs text-muted-foreground">
        {translateUi("图谱暂时无法读取。", "The graph is unavailable.")}
        <Button
          className="mt-2"
          onClick={() => void graphQuery.refetch()}
          size="xs"
          variant="outline"
        >
          {translateUi("重试", "Retry")}
        </Button>
      </div>
    );

  const childNodes = selectedNode
    ? graph.edges
        .filter((edge) => edge.relation === 'contains' && edge.source_node_id === selectedNode.id)
        .map((edge) =>
          graph.nodes.find((node) => node.id === edge.target_node_id),
        )
        .filter((node): node is NonNullable<typeof node> => Boolean(node))
    : [];
  const parentNode = selectedNode
    ? (() => {
        const edge = graph.edges.find(
          (item) => item.relation === 'contains' && item.target_node_id === selectedNode.id,
        );
        return edge
          ? graph.nodes.find((node) => node.id === edge.source_node_id)
          : undefined;
      })()
    : undefined;

  function askNode(question: string, graphAction?: "propose_update") {
    if (!selectedNode) return;
    window.dispatchEvent(new CustomEvent("learngraph:open-learning-project", { detail: {
      graphId, title: graph?.title ?? title, nodeId: selectedNode.id, nodeLabel: selectedNode.label,
      prompt: question, graphAction,
    } }));
  }

  async function studyNode() {
    if (!selectedNode) return;
    rememberLastLearnedNode(graphId, selectedNode.id);
    // Submit through the existing pendingPrompt route contract, not a draft-only
    // node selection. Preview clicks must never publish this intent.
    window.dispatchEvent(
      new CustomEvent("learngraph:open-learning-project", {
        detail: {
          graphId,
          title: graph?.title ?? selectedNode.label,
          nodeId: selectedNode.id,
          nodeLabel: selectedNode.label,
          prompt: translateUi("什么是 {v0}？", "What is {v0}?", { v0: String(selectedNode.label) }),
          intent: "study",
        },
      }),
    );
  }

  async function studyNextNode() {
    if (!selectedNode || !graph) return;
    const next =
      childNodes[0] ??
      graph.nodes.find(
        (node) =>
          node.id !== selectedNode.id &&
          node.node_type !== "root" &&
          (node.mastery_stars ?? 0) < 3,
      );
    if (!next) {
      toast.message(translateUi("当前没有更合适的下一个节点。", "No suitable next node is available."));
      return;
    }
    rememberLastLearnedNode(graphId, next.id);
    window.dispatchEvent(
      new CustomEvent("learngraph:open-learning-project", {
        detail: {
          graphId,
          title: graph?.title ?? next.label,
          nodeId: next.id,
          nodeLabel: next.label,
          prompt: translateUi("什么是 {v0}？", "What is {v0}?", { v0: String(next.label) }),
          intent: "study",
        },
      }),
    );
  }

  function compareWithParent() {
    if (!selectedNode || !parentNode) {
      toast.message(translateUi("当前节点没有父节点可对比。", "This node has no parent to compare with."));
      return;
    }
    askNode(
      translateUi("请对比「{v0}」与「{v1}」的定义、边界、前置关系与适用场景，用表格或要点列出异同。", "Compare the definitions, scope, prerequisites and use cases of “{v0}” and “{v1}”, listing similarities and differences.", { v0: String(parentNode.label), v1: String(selectedNode.label) }),
    );
  }

  async function splitNode() {
    if (!selectedNode) return;
    const childHint = childNodes.length
      ? translateUi("已有下级：{v0}。不要重复创建近义子节点。", "Existing child nodes: {v0}. Do not create duplicate or synonymous child nodes.", { v0: String(childNodes
          .slice(0, 8)
          .map((child) => child.label)
          .join("、")) })
      : translateUi("该节点目前还没有下级。", "This node has no children yet.");
    const prompt =
      translateUi("请对当前学习节点「{v0}」做图谱拆分细化：", "Refine the current learning node “{v0}” in the graph: ", { v0: String(selectedNode.label) }) +
      `在保持教学树 contains 结构的前提下，增加 2～5 个更具体的子概念/练习节点，` +
      translateUi("或修正本节点定义；与现有概念去重。{v0}", "Or revise this node's definition, without duplicating existing concepts. {v0}", { v0: String(childHint) }) +
      `输出需进入图谱变更审核，不要声称已写入正式图谱。`;
    askNode(prompt, "propose_update");
  }

  function toggleMastered() {
    if (!selectedNode) return;
    const mastered = selectedNode.attention_state === "mastered";
    masteryMark.mutate({ nodeId: selectedNode.id, mastered: !mastered });
  }

  return (
    <section
      aria-label={translateUi("{v0} 右侧图谱", "{v0} right graph", { v0: String(title) })}
      className="bound-graph-rail chat-graph-rail__canvas"
      data-review-scope={rail?.scope}
    >
      <div className="graph-rail-navigation">
        <div className="graph-rail-heading">
          <div className="graph-rail-heading__identity"><strong title={graph.title || title}>{graph.title || title}</strong>
            {folderTitle ? <span title={folderTitle}>{translateUi("文件夹：", "Folder: ")}{folderTitle}</span> : null}</div>
          {rail ? <Button size="xs" variant="ghost" asChild><Link to={rail.href}>{translateUi("完整图谱", "Full graph")}</Link></Button>
            : onSwitchGraph ? <Button size="xs" variant="ghost" onClick={onSwitchGraph}>{translateUi("切换图谱", "Switch graph")}</Button> : null}
        </div>
        {rail ? <RailDraftControls rail={rail} /> : <div className="graph-rail-navigation__tools">
          <Input aria-label={translateUi("搜索图谱节点", "Search graph nodes")} placeholder={translateUi("搜索节点", "Search nodes")} value={nodeSearch} onChange={event => setNodeSearch(event.target.value)} />
          <Button size="icon-xs" variant="ghost" aria-label={translateUi("回到当前学习节点", "Return to current learning node")} title={translateUi("回到当前学习节点", "Return to current learning node")} onClick={() => {
            const target = currentNode?.id ?? requestedNode?.id ?? pickDefaultLearningNode(graph)?.id;
            if (target) { setSelectedNodeId(target); setNodeSearch(""); setEditing(false); setExplorePanelOpen(false); canvasApi.current?.focusNode(target); }
          }}><Focus className="size-3.5" /></Button>
          <Button size="xs" variant="ghost" asChild><Link to={`/w/${workspaceId}/graphs/${graphId}${currentNode ? `?node=${encodeURIComponent(currentNode.id)}` : ""}`}>{translateUi("完整图谱", "Full graph")}</Link></Button>
        </div>}
        {!rail && nodeSearch.trim() ? <div className="graph-rail-search" aria-label={translateUi("节点搜索结果", "Node search results")}>
          <span role="status">{searchMatches.length ? translateUi("{v0} 个匹配节点", "{v0} matching nodes", { v0: String(searchMatches.length) }) : translateUi("没有匹配的节点", "No matching nodes")}</span>
          {searchMatches.slice(0, 30).map(node => <button type="button" key={node.id} onClick={() => {
            setSelectedNodeId(node.id); setNodeSearch(""); setEditing(false); setExplorePanelOpen(false); setValidation(undefined);
            canvasApi.current?.focusNode(node.id);
          }}>{node.label}</button>)}
          {searchMatches.length > 30 ? <span>{translateUi("继续输入可缩小范围", "Keep typing to narrow results")}</span> : null}
        </div> : null}
      </div>
      <Suspense fallback={<div className="grid min-h-56 place-items-center text-xs text-muted-foreground" role="status">{translateUi("正在打开图谱…", "Opening graph…")}</div>}><KnowledgeGraph
        key={`${graphId}:${sessionId ?? ""}`}
        cameraActive={railVisible}
        className="bound-graph-rail__canvas"
        currentId={currentNode?.id}
        compact
        highlightNeighborhood={false}
        edges={railGraph.edges}
        interactive
        layout="tree"
        maximumZoom={2.4}
        minimumZoom={0.01}
        initialFit={!rail && openingNodeId ? "focus" : "view"}
        initialFocusId={openingNodeId}
        draftOverlay={rail?.review.draft?.overlay}
        comparison={rail?.review.comparison}
        narrowDraftView={!!rail}
        selectedChange={rail?.review.selected}
        onSelectChange={rail?.review.inspectChange}
        onCanvasApi={receiveCanvasApi}
        showHeading={false}
        toolbarMode="minimal"
        nodes={railGraph.nodes}
        onOpenExplore={(node) => openExploreHistory(node.id)}
        onSelect={(node) => {
          // Selecting a card previews it; binding is explicit in page tools.
          setSelectedNodeId(node.id);
          setEditing(false);
          setExplorePanelOpen(false);
          setValidation(undefined);
        }}
        selectedId={selectedNode?.id}
        showZoomControls
        studyOnSelect={false}
        title={graph.title || title}
      /></Suspense>
      {rail ? (rail.review.inspecting && <div className="h-[min(34dvh,20rem)] min-h-0 border-t pt-1">
        <DraftInspector review={rail.review} editable={rail.editable} scope={rail.scope} />
      </div>) : selectedNode ? (
        <div className="bound-graph-rail__inspector">
          <div aria-label={translateUi("会话节点绑定", "Conversation node link")} className="graph-rail-selection" role="status">
            <strong>{selectedNode.label}</strong>
            <span className="graph-rail-context-badge">{selectedNode.id === currentNode?.id ? translateUi("当前学习", "Current learning") : translateUi("预览", "Preview")}</span>
            {currentNode && selectedNode.id !== currentNode.id ? <span className="graph-rail-selection__current">{translateUi("正在学：", "Learning: ")}{currentNode.label}</span> : null}
          </div>
          {selectedNode.description ? <p className="graph-rail-definition">{selectedNode.description}</p> : null}
          {railVisible && <RelationEvidence workspace={workspaceId} graph={graphId} node={selectedNode.id} />}
          {explorePanelOpen && questions.length ? (
            <NodeExploreChain
              onClose={() => setExplorePanelOpen(false)}
              onJump={(round) => {
                const message = document.getElementById(
                  `conversation-jump-${round.id}`,
                );
                if (!message) {
                  toast.message(translateUi("这条历史问话不在当前会话中。", "This question is not in the current conversation."));
                  return;
                }
                window.dispatchEvent(
                  new CustomEvent("learngraph:conversation-jump", {
                    detail: { block: "center", messageId: round.id },
                  }),
                );
                setExplorePanelOpen(false);
              }}
              rounds={questions}
              title={translateUi("{v0} 的历史问话", "Previous questions about {v0}", { v0: String(selectedNode.label) })}
            />
          ) : null}
          {editing ? (
            <div className="graph-rail-editor">
              <label>
                {translateUi("节点名称", "Node name")}
                <Input
                  aria-label={translateUi("节点名称", "Node name")}
                  onChange={(event) =>
                    (draftRef.current = {
                      ...draftRef.current,
                      label: event.currentTarget.value,
                    })
                  }
                  defaultValue={draftRef.current.label}
                />
              </label>
              <label>
                {translateUi("学习说明", "Learning notes")}
                <Textarea
                  aria-label={translateUi("节点学习说明", "Node learning notes")}
                  onChange={(event) =>
                    (draftRef.current = {
                      ...draftRef.current,
                      description: event.currentTarget.value,
                    })
                  }
                  rows={3}
                  defaultValue={draftRef.current.description}
                />
              </label>
              {validation ? (
                <div
                  className={
                    validation.errors.length
                      ? "graph-rail-validation is-error"
                      : "graph-rail-validation"
                  }
                >
                  {validation.errors.map((item) => (
                    <p key={item}>• {item}</p>
                  ))}
                  {validation.suggestions.map((item) => (
                    <p key={item}>{translateUi("建议：", "Suggestion: ")}{item}</p>
                  ))}
                </div>
              ) : null}
              <div className="graph-rail-editor__actions">
                <Button
                  onClick={() => {
                    setEditing(false);
                    setValidation(undefined);
                  }}
                  size="xs"
                  variant="ghost"
                >
                  {translateUi("取消", "Cancel")}
                </Button>
                <Button onClick={() => save(false)} size="xs">
                  <Save className="size-3.5" />
                  {translateUi("保存并校验", "Save and validate")}
                </Button>
                {validation?.suggestions.length && !validation.errors.length ? (
                  <Button
                    onClick={() => save(true)}
                    size="xs"
                    variant="outline"
                  >
                    {translateUi("拒绝建议，强制更新", "Dismiss suggestion and force update")}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : (
            <>
              <div className="bound-graph-rail__actions">
                <Button onClick={(event) => { if (event.detail < 2) void studyNode(); }} size="xs"><Play className="size-3.5" />{selectedNode.id === currentNode?.id ? translateUi("继续学习", "Continue learning") : translateUi("学习此节点", "Learn this node")}</Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild><Button size="xs" variant="ghost" aria-label={translateUi("更多节点操作", "More node actions")}><MoreHorizontal className="size-3.5" />{translateUi("更多", "More")}</Button></DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuItem onSelect={() => void studyNextNode()}><GraduationCap className="size-3.5" />{translateUi("学习下一节点", "Learn next node")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => askNode(translateUi("请解释「{v0}」的定义、边界与典型例子。", "Explain the definition, scope and typical examples of “{v0}”.", { v0: String(selectedNode.label) }))}>{translateUi("百科讲解", "Concept explanation")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={compareWithParent} disabled={!parentNode}>{translateUi("对比上级", "Compare with parent")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => askNode(translateUi("围绕「{v0}」出 3 道由浅入深的自测题，并给出参考答案要点。", "Create 3 progressively harder self-test questions about “{v0}” with key answer points.", { v0: String(selectedNode.label) }))}>{translateUi("自测题", "Self-test")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => askNode(translateUi("「{v0}」常见误区有哪些？各给一个纠正方式。", "What are common misconceptions about “{v0}”? Explain how to correct each one.", { v0: String(selectedNode.label) }))}>{translateUi("常见误区", "Common misconceptions")}</DropdownMenuItem>
                    <DropdownMenuItem disabled={!questions.length} onSelect={() => setExplorePanelOpen(open => !open)}><MessageSquareText className="size-3.5" />{translateUi("历史提问", "Previous questions")}{questions.length ? `（${questions.length}）` : ""}</DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem disabled={masteryMark.isPending} onSelect={toggleMastered}><BadgeCheck className="size-3.5" />{selectedNode.attention_state === "mastered" ? translateUi("取消已掌握", "Remove mastery mark") : translateUi("标为已掌握", "Mark as mastered")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => focus.mutate(selectedNode.id)} disabled={focus.isPending || selectedNode.attention_state === "focused"}><Focus className="size-3.5" />{translateUi("设为重点", "Set as focus")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void splitNode()}><Split className="size-3.5" />{translateUi("拆分节点", "Split node")}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={startEditing}><Pencil className="size-3.5" />{translateUi("编辑节点", "Edit node")}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

function CapabilityGraphRail({ workspaceId }: { workspaceId: string }) {
  useUiLocale();
  const [maxDepth, setMaxDepth] = useState(1);
  const mastery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "mastery"),
    queryFn: getMastery,
    staleTime: 30_000,
  });
  // Only user-declared mastered nodes enter the capability graph.
  const masteredNodes = useMemo(
    () =>
      (mastery.data ?? []).filter(
        (item) => item.attention_state === "mastered",
      ),
    [mastery.data],
  );
  const visible = useMemo(() => {
    const root: KnowledgeNode = {
      id: "capability-root",
      type: "knowledge",
      position: { x: 0, y: 0 },
      data: {
        label: translateUi("能力成长", "Learning growth"),
        root: true,
        stars: 0,
        state: translateUi("{v0} 个已掌握概念", "{v0} mastered concepts", { v0: String(masteredNodes.length) }),
      },
    };
    const children: KnowledgeNode[] = masteredNodes.map((item) => ({
      id: `capability-${item.node_id}`,
      type: "knowledge",
      position: { x: 0, y: 0 },
      data: {
        label: item.label,
        stars: item.mastery_stars,
        state: "mastered",
        mastered: true,
        evidence: translateUi("{v0} 条已接受证据", "{v0} accepted evidence items", { v0: String(item.accepted_evidence_count) }),
      },
    }));
    const nodes = maxDepth === 0 ? [root] : [root, ...children];
    return {
      nodes,
      edges:
        maxDepth === 0
          ? []
          : children.map((node) => ({
              id: `capability-root-${node.id}`,
              source: "capability-root",
              target: node.id,
              type: "smoothstep",
              style: { stroke: "#c7cbc7" },
            })),
    };
  }, [masteredNodes, maxDepth, uiLocale()]);
  return (
    <section
      aria-label={translateUi("能力成长图谱", "Learning growth graph")}
      className="capability-graph-rail chat-graph-rail__canvas"
    >
      <div className="capability-graph-rail__toolbar">
        <div>
          <p>{translateUi("能力成长图谱", "Learning growth graph")}</p>
          <span>
            {translateUi("仅展示已标记「已掌握」的节点 · 共", "Mastered nodes only · Total ")} {masteredNodes.length} {translateUi("个", " items")}
          </span>
        </div>
        <div role="group" aria-label={translateUi("能力层级", "Skill levels")}>
          <Button
            aria-pressed={maxDepth === 0}
            onClick={() => setMaxDepth(0)}
            size="xs"
            variant={maxDepth === 0 ? "secondary" : "ghost"}
          >
            {translateUi("根能力", "Root skill")}
          </Button>
          <Button
            aria-pressed={maxDepth > 0}
            onClick={() => setMaxDepth(1)}
            size="xs"
            variant={maxDepth > 0 ? "secondary" : "ghost"}
          >
            {translateUi("已掌握概念", "Mastered concepts")}
          </Button>
        </div>
      </div>
      <Suspense fallback={null}><KnowledgeGraph
        className="capability-graph-rail__canvas"
        compact
        edges={visible.edges}
        layout="tree"
        maximumZoom={2.4}
        minimumZoom={0.15}
        nodes={visible.nodes}
        showZoomControls
        title={
          maxDepth === 0
            ? translateUi("能力成长", "Learning growth")
            : masteredNodes.length
              ? translateUi("能力成长图谱", "Learning growth graph")
              : translateUi("暂无已掌握节点", "No mastered nodes yet")
        }
      /></Suspense>
    </section>
  );
}

export function GoalGraphPreviewRail({ preview }: { preview: GoalGraphPreview }) {
  useUiLocale();

  const graph = useMemo(() => {
    return {
      nodes: preview.graphNodes.map<KnowledgeNode>((node) => ({
        id: node.id,
        type: "knowledge",
        position: { x: 0, y: 0 },
        data: {
          label: node.label,
          description: node.description,
          root: node.node_type === "root",
          state: preview.phase === "approved" ? translateUi("已发布", "Published") : "待审核",
          evidence: translateUi("候选图谱", "Candidate graph"),
        },
      })),
      edges: preview.graphEdges.map((edge) => ({
        id: edge.id,
        source: edge.source_node_id,
        target: edge.target_node_id,
        type: "smoothstep",
      })),
    };
  }, [preview.graphEdges, preview.graphNodes, preview.phase, uiLocale()]);

  const phaseLabel =
    preview.phase === "building"
      ? translateUi("正在生成结构", "Generating structure")
      : preview.phase === "reviewing"
        ? translateUi("{v0} 个候选节点待审核", "{v0} candidate nodes awaiting review", { v0: String(preview.graphNodes.length) })
        : preview.phase === "approved"
          ? translateUi("目标图谱已发布", "Goal graph published")
      : preview.phase === "clarifying"
        ? preview.questionCount
          ? translateUi("{v0}/{v1} 项已确认", "{v0}/{v1} items confirmed", { v0: String(preview.answers.length), v1: String(preview.questionCount) })
          : translateUi("正在澄清学习目标", "Clarifying learning goal")
        : undefined;
  return (
    <div className="chat-graph-rail goal-graph-rail">
      <div className="goal-graph-rail__header">
        <div>
          <p>{translateUi("目标图谱预览", "Goal graph preview")}</p>
          {phaseLabel ? <span role="status">{phaseLabel}</span> : null}
        </div>
      </div>
      {graph.nodes.length ? (
        <Suspense fallback={<div className="grid min-h-48 place-items-center text-xs text-muted-foreground" role="status">{translateUi("正在加载目标图谱…", "Loading goal graph…")}</div>}><KnowledgeGraph
          className="chat-graph-rail__canvas"
          compact
          edges={graph.edges}
          interactive
          layout="tree"
          maximumZoom={2.4}
          minimumZoom={0.15}
          nodes={graph.nodes}
          showZoomControls
          title={translateUi("当前目标图谱", "Current goal graph")}
        /></Suspense>
      ) : null}
    </div>
  );
}

function graphIdFromPathname(pathname: string) {
  const segment = pathname.match(/\/graphs\/([^/?#]+)/)?.[1];
  if (!segment) return "";
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function GraphWorkspaceRail({ railVisible }: { railVisible: boolean }) {
  useUiLocale();
  const { graphId: paramGraphId = "", workspaceId = "" } = useParams();
  const { pathname, search } = useLocation();
  // ContextRail is rendered by the parent workspace route. Derive the child
  // graph id from the URL as well, so the rail never falls back to GET /graphs/.
  const graphId = paramGraphId || graphIdFromPathname(pathname);
  const [view, setView] = useState<"learning" | "capability">("learning");
  const graph = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graph", graphId),
    queryFn: () => getGraph(graphId),
    staleTime: 30_000,
    enabled: Boolean(graphId),
  });
  const selectedNodeId = new URLSearchParams(search).get("node") ?? undefined;
  const pendingGoalId = new URLSearchParams(search).get("pendingGoal");
  const isLearning = view === "learning";
  const railGraph = useMemo(() => {
    if (
      !graph.data ||
      !Array.isArray(graph.data.nodes) ||
      !Array.isArray(graph.data.edges)
    )
      return null;
    return toRailKnowledgeGraph(graph.data);
  }, [graph.data]);
  const title = graph.data?.title ?? translateUi("当前学习图谱", "Current learning graph");

  return (
    <div className="chat-graph-rail graph-workspace-rail">
      <div
        className="chat-graph-rail__switch"
        role="tablist"
        aria-label={translateUi("图谱视图", "Graph view")}
      >
        <Button
          aria-selected={isLearning}
          onClick={() => setView("learning")}
          role="tab"
          size="xs"
          variant={isLearning ? "secondary" : "ghost"}
        >
          {translateUi("当前学习图谱", "Current learning graph")}
        </Button>
        <Button
          aria-selected={!isLearning}
          onClick={() => setView("capability")}
          role="tab"
          size="xs"
          variant={!isLearning ? "secondary" : "ghost"}
        >
          {translateUi("能力成长图谱", "Learning growth graph")}
        </Button>
      </div>
      {isLearning ? (
        pendingGoalId ? (
          <div className="chat-graph-rail__canvas grid place-items-center px-5 text-center">
            <div>
              <CircleDot className="mx-auto size-5 text-muted-foreground" />
              <p className="mt-3 text-sm font-semibold">{translateUi("学习意向尚未生成图谱", "No graph generated for this learning intent yet")}</p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {translateUi("完成目标澄清和候选图谱审核后，Inspector 才会显示真实节点与关系。", "Nodes and relationships appear in the inspector after goal clarification and candidate graph review.")}
              </p>
            </div>
          </div>
        ) : railGraph ? (
          <BoundGraphRail
            graphId={graphId}
            railVisible={railVisible}
            selectedNodeId={selectedNodeId}
            title={title}
            workspaceId={workspaceId}
          />
        ) : (
          <div
            aria-live="polite"
            className="chat-graph-rail__canvas grid place-items-center px-4 text-center text-xs text-muted-foreground"
          >
            {!graphId || graph.isError || graph.data ? (
              <div>
                <p>
                  {!graphId
                    ? translateUi("当前路由没有绑定图谱。", "No graph is linked to this route.")
                    : translateUi("当前图谱读取失败，没有使用演示内容替代。", "The graph failed to load. No demo content was substituted.")}
                </p>
                <Button
                  disabled={!graphId}
                  className="mt-3"
                  onClick={() => void graph.refetch()}
                  size="xs"
                  variant="outline"
                >
                  {translateUi("重试", "Retry")}
                </Button>
              </div>
            ) : (
              translateUi("正在读取当前图谱…", "Loading current graph…")
            )}
          </div>
        )
      ) : (
        <CapabilityGraphRail workspaceId={workspaceId} />
      )}
    </div>
  );
}
